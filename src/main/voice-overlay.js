'use strict';

// The voice overlay window (see voice-overlay-state.js for what it shows).
// It is see-through, lets clicks pass to the game under it, never takes
// focus, and stays above other windows.
//
// Moving it: "Move overlay" swaps it for an ordinary frameless window at the
// same spot that the window manager drags itself, like a title bar, and Done
// swaps back. The window manager moves the window with the cursor, so it
// never trails behind or keeps going after the button comes up. Moving the
// window from here instead (setPosition on every pointer move) lagged behind
// the cursor on Linux, where every move goes through XWayland and the
// compositor, and kept the main process so busy that the release reached the
// overlay late. The swap is needed because the overlay's usual window, a
// notification window on Linux so it stays above full screen games, is one
// the window manager will not let the user move.
//
// The file has two parts. createOverlayWindowHost owns the window: opening,
// swapping, snapping, click-through, and the screen it is on.
// createVoiceOverlay owns everything else: the settings, the tray menu and
// what the overlay shows. They talk through a small set of calls, so the
// window can also live in a helper process of its own (voice-overlay-x11.js),
// which is how the overlay stays on top when the app runs on native Wayland.

const path = require('path');
const {
  DEFAULT_OVERLAY_SETTINGS, MESSAGE_SECONDS, normalizeOverlaySettings,
  overlayAlignment, cornerPosition,
} = require('./voice-overlay-state');

const SIZE = Object.freeze({ width: 340, height: 620 });
const SAVE_MOVE_MS = 300;
const CLICK_THROUGH_SETTLE_MS = 200;
const CORNERS = Object.freeze(['top-left', 'top-right', 'bottom-left', 'bottom-right']);

/**
 * The overlay window itself.
 *
 * electron: { BrowserWindow, ipcMain, screen }
 * onPosition({ x, y }): the window was moved or snapped, to be saved
 * onDone(): the user pressed Done while moving it
 *
 * Returns { show({ x, y, view, state }), hide(), setEditing(on), snapTo(corner),
 * setView(view), setState(state) }. `view` is what createVoiceOverlay sends
 * the page; the host adds whether the window is being moved and which edge
 * its rows line up with, since only it knows where the window is.
 */
function createOverlayWindowHost({ BrowserWindow, ipcMain, screen }, { onPosition, onDone } = {}) {
  let win = null;
  let editing = false;
  let saveMoveTimer = null;
  let saved = { x: null, y: null };
  let baseView = null;
  let lastState = null;

  function contents() {
    return win && !win.isDestroyed() ? win.webContents : null;
  }

  function send(channel, payload) {
    const wc = contents();
    if (wc && !wc.isLoading()) wc.send(channel, payload);
  }

  function view() {
    let align = 'left';
    if (win && !win.isDestroyed()) {
      const bounds = win.getBounds();
      align = overlayAlignment(bounds, screen.getDisplayMatching(bounds).workArea);
    }
    return { ...(baseView || {}), editing, align };
  }

  function initialPosition() {
    if (saved.x != null && saved.y != null) {
      // Keep it on a screen that is still there.
      const point = { x: saved.x + 10, y: saved.y + 10 };
      const onScreen = screen.getAllDisplays().some(d => {
        const b = d.workArea;
        return point.x >= b.x && point.y >= b.y && point.x < b.x + b.width && point.y < b.y + b.height;
      });
      if (onScreen) return { x: saved.x, y: saved.y };
    }
    return cornerPosition('top-left', screen.getPrimaryDisplay().workArea, SIZE);
  }

  function open(at) {
    if (win && !win.isDestroyed()) return;
    const { x, y } = at || initialPosition();
    const moving = editing;
    const w = new BrowserWindow({
      x, y, ...SIZE,
      transparent: true,
      backgroundColor: '#00000000',
      frame: false,
      resizable: false,
      skipTaskbar: true,
      hasShadow: false,
      alwaysOnTop: true,
      show: false,
      // While moving it takes the mouse and focus, so its first click starts
      // a drag. Otherwise, on Linux, a notification window: window managers
      // keep those above full screen (borderless) games.
      focusable: moving,
      ...(!moving && process.platform === 'linux' ? { type: 'notification' } : {}),
      webPreferences: {
        preload: path.join(__dirname, 'voice-overlay-preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
      },
    });
    win = w;
    w.setAlwaysOnTop(true, 'screen-saver');
    w.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    // On X11 this does not last: a call before the page has loaded is lost, and
    // moving the window (snap to corner) gives it back its whole input area a
    // moment after the move event, so it is set again once the move has
    // settled. Otherwise the window would go on taking the game's clicks.
    const setClickThrough = () => {
      if (!w.isDestroyed()) w.setIgnoreMouseEvents(!moving);
    };
    let settleTimer = null;
    const setClickThroughSoon = () => {
      clearTimeout(settleTimer);
      settleTimer = setTimeout(setClickThrough, CLICK_THROUGH_SETTLE_MS);
    };
    w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    w.webContents.on('will-navigate', (e) => e.preventDefault());
    w.webContents.on('did-finish-load', () => {
      // Straight to this window, not through send(): webContents.isLoading()
      // is still true while did-finish-load runs, so send() would drop both,
      // and a new overlay (opened, or swapped after a move) stayed empty
      // until the call next changed.
      if (w.isDestroyed()) return;
      w.webContents.send('voice-overlay:view', view());
      w.webContents.send('voice-overlay:state', lastState);
      setClickThrough();
      if (moving) w.show();
      else w.showInactive();
    });
    if (moving) {
      w.on('move', savePositionSoon);
    } else {
      w.on('move', setClickThroughSoon);
      w.on('resize', setClickThroughSoon);
    }
    w.on('closed', () => {
      clearTimeout(settleTimer);
      if (win !== w) return; // swapped for the other kind of window
      win = null;
      editing = false;
    });
    w.loadFile(path.join(__dirname, '..', 'renderer', 'voice-overlay.html'));
  }

  function close() {
    clearTimeout(saveMoveTimer);
    const w = win;
    win = null;
    editing = false;
    if (w && !w.isDestroyed()) w.destroy();
  }

  function savePosition() {
    clearTimeout(saveMoveTimer);
    if (!win || win.isDestroyed()) return;
    const [x, y] = win.getPosition();
    saved = { x, y };
    onPosition?.({ x, y });
    send('voice-overlay:view', view()); // which edge rows line up with may have changed
  }

  function savePositionSoon() {
    clearTimeout(saveMoveTimer);
    saveMoveTimer = setTimeout(savePosition, SAVE_MOVE_MS);
  }

  function setEditing(on) {
    if (!win || win.isDestroyed() || editing === !!on) return;
    savePosition();
    const [x, y] = win.getPosition();
    const old = win;
    win = null;
    editing = !!on;
    old.destroy();
    open({ x, y });
  }

  function snapTo(corner) {
    if (!win || win.isDestroyed() || !CORNERS.includes(corner)) return;
    const workArea = screen.getDisplayMatching(win.getBounds()).workArea;
    const { x, y } = cornerPosition(corner, workArea, SIZE);
    win.setPosition(x, y);
    saved = { x, y };
    onPosition?.({ x, y });
    send('voice-overlay:view', view());
  }

  function fromOverlay(e) {
    const wc = contents();
    return !!wc && e.sender === wc && e.senderFrame === wc.mainFrame;
  }

  ipcMain.on('voice-overlay:done', (e) => {
    if (fromOverlay(e)) onDone?.();
  });

  return {
    show({ x = null, y = null, view: v = null, state = null } = {}) {
      saved = { x, y };
      baseView = v;
      lastState = state;
      open();
    },
    hide: close,
    setEditing,
    snapTo,
    setView(v) {
      baseView = v;
      send('voice-overlay:view', view());
    },
    setState(state) {
      lastState = state;
      send('voice-overlay:state', state);
    },
  };
}

/**
 * electron: { BrowserWindow, ipcMain, screen }
 * store: the app's electron-store (key `voiceOverlay`)
 * t: the app's translator
 * onChange(settings): called after the user changes a setting, so main can
 *   rebuild its menus and tell server pages whether to report.
 * createHost(callbacks): optional, makes the window host (see
 *   createOverlayWindowHost) from { onPosition, onDone }. Without it the
 *   window opens in this process.
 */
function createVoiceOverlay({ electron, store, t, onChange, createHost }) {
  let settings = normalizeOverlaySettings(store.get('voiceOverlay') || DEFAULT_OVERLAY_SETTINGS);
  let shown = false;
  let editing = false;
  let lastState = null;
  // The overlay belongs to the app window: while it is closed (the welcome
  // screen, or quitting) there is no call to show, and an open overlay
  // would keep the app running after its last real window closed.
  let appOpen = false;

  const callbacks = {
    onPosition({ x, y }) {
      settings = normalizeOverlaySettings({ ...settings, x, y });
      save();
    },
    onDone() {
      setEditing(false);
    },
  };
  const host = createHost ? createHost(callbacks) : createOverlayWindowHost(electron, callbacks);

  function save() {
    store.set('voiceOverlay', settings);
  }

  function view() {
    return {
      onlySpeaking: settings.onlySpeaking,
      showMessages: settings.showMessages,
      scale: settings.scale,
      opacity: settings.opacity,
      messageSeconds: MESSAGE_SECONDS,
      labels: {
        move: t('voiceOverlay.dragHint'),
        done: t('voiceOverlay.done'),
        idle: t('voiceOverlay.idle'),
      },
    };
  }

  function sync() {
    const want = settings.enabled && appOpen;
    if (want === shown) return;
    shown = want;
    editing = false;
    if (want) host.show({ x: settings.x, y: settings.y, view: view(), state: lastState });
    else host.hide();
  }

  function setAppOpen(on) {
    appOpen = !!on;
    if (!appOpen) lastState = null;
    sync();
  }

  function set(key, value) {
    settings = normalizeOverlaySettings({ ...settings, [key]: value });
    save();
    if (key === 'enabled') sync();
    if (shown) host.setView(view());
    onChange?.(settings);
  }

  function setEditing(on) {
    if (!shown || editing === !!on) return;
    editing = !!on;
    host.setEditing(editing);
    onChange?.(settings);
  }

  function snapTo(corner) {
    if (shown) host.snapTo(corner);
  }

  /** What the server pages report, already sanitized and chosen (or null). */
  function update(state) {
    lastState = state;
    if (shown) host.setState(state);
  }

  /** The tray's "Voice overlay" submenu. */
  function menu({ waylandNote = false } = {}) {
    const radio = (label, key, value) => ({
      label, type: 'radio', checked: settings[key] === value, click: () => set(key, value),
    });
    return [
      { label: t('voiceOverlay.show'), type: 'checkbox', checked: settings.enabled, click: (i) => set('enabled', i.checked) },
      ...(waylandNote ? [{ label: t('voiceOverlay.waylandNote'), enabled: false }] : []),
      { type: 'separator' },
      { label: t('voiceOverlay.move'), type: 'checkbox', checked: editing, enabled: settings.enabled, click: (i) => setEditing(i.checked) },
      {
        label: t('voiceOverlay.corner'),
        enabled: settings.enabled,
        submenu: [
          { label: t('voiceOverlay.corner.topLeft'), click: () => snapTo('top-left') },
          { label: t('voiceOverlay.corner.topRight'), click: () => snapTo('top-right') },
          { label: t('voiceOverlay.corner.bottomLeft'), click: () => snapTo('bottom-left') },
          { label: t('voiceOverlay.corner.bottomRight'), click: () => snapTo('bottom-right') },
        ],
      },
      { type: 'separator' },
      { label: t('voiceOverlay.onlySpeaking'), type: 'checkbox', checked: settings.onlySpeaking, click: (i) => set('onlySpeaking', i.checked) },
      { label: t('voiceOverlay.showMessages'), type: 'checkbox', checked: settings.showMessages, click: (i) => set('showMessages', i.checked) },
      {
        label: t('voiceOverlay.size'),
        submenu: [
          radio(t('voiceOverlay.size.small'), 'scale', 0.85),
          radio(t('voiceOverlay.size.normal'), 'scale', 1),
          radio(t('voiceOverlay.size.large'), 'scale', 1.2),
          radio(t('voiceOverlay.size.extraLarge'), 'scale', 1.4),
        ],
      },
      {
        label: t('voiceOverlay.opacity'),
        submenu: [1, 0.85, 0.7, 0.5].map(v => radio(`${Math.round(v * 100)}%`, 'opacity', v)),
      },
    ];
  }

  /** Labels follow the app language. */
  function languageChanged() {
    if (shown) host.setView(view());
  }

  function destroy() {
    shown = false;
    editing = false;
    host.hide();
    host.destroy?.();
  }

  return {
    get enabled() { return settings.enabled; },
    setAppOpen,
    update,
    menu,
    languageChanged,
    destroy,
  };
}

module.exports = { createVoiceOverlay, createOverlayWindowHost, CORNERS };
