'use strict';

// The voice overlay on native Wayland (Linux).
//
// A native Wayland window cannot ask to stay above other windows or say
// where it opens: Wayland leaves both to the compositor, so the overlay sank
// under the game and opened wherever the compositor put it. Through X11
// (XWayland) it can do both, and lets clicks through, which is why X11 mode
// worked. But X11 mode moves the whole app off Wayland.
//
// Instead, when the app runs on native Wayland, the overlay window lives in a
// small helper: a second copy of the app started with --ozone-platform=x11
// and --voice-overlay-x11, which opens nothing but the overlay window
// (createOverlayWindowHost, the same code the app uses in X11 mode and on
// other systems). The app stays on Wayland.
//
// The two talk over a private pipe (file descriptor 3), one JSON message per
// line. Nothing else can write to it, and each side checks what it reads.
//   app → helper: show {x, y, view, state}, hide, editing {on}, snap {corner},
//                 view {view}, state {state}
//   helper → app: position {x, y}, done
// The helper only runs while the overlay is shown, and quits when the pipe
// closes, so it cannot outlive the app.

const HELPER_FLAG = '--voice-overlay-x11';
const X11_FLAG = '--ozone-platform=x11';
const MAX_LINE = 256 * 1024;
const RESTART_WINDOW_MS = 60 * 1000;
const MAX_RESTARTS = 3;

// Splits a byte stream into JSON messages. A line that is too long, or not a
// JSON object, is dropped.
function createLineReader(onMessage) {
  let buffer = '';
  return (chunk) => {
    buffer += chunk.toString('utf8');
    let at;
    while ((at = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, at);
      buffer = buffer.slice(at + 1);
      if (!line || line.length > MAX_LINE) continue;
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      if (message && typeof message === 'object' && typeof message.type === 'string') onMessage(message);
    }
    if (buffer.length > MAX_LINE) buffer = '';
  };
}

function encode(message) {
  return `${JSON.stringify(message)}\n`;
}

const isCoordinate = (v) => Number.isSafeInteger(v) && Math.abs(v) < 1e6;
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// Whether the overlay should open in the X11 helper: Linux on native Wayland,
// unless the app itself already runs through X11.
function overlayWantsX11Helper({ platform, waylandSession, argv }) {
  if (platform !== 'linux' || !waylandSession) return false;
  return !(argv || []).some(a => typeof a === 'string' && a.startsWith('--ozone-platform=x11'));
}

// How to start the helper. The mounted copy of an AppImage (execPath) is
// there for as long as the app runs, which is as long as the helper may.
// Run from source, Electron also needs the app's folder. An AppImage is often
// started with --no-sandbox, because the system offers it no sandbox to use;
// without the same switch the helper would crash at once there.
function helperCommand({ execPath, isPackaged, appPath, argv = [] }) {
  return {
    command: execPath,
    args: [
      ...(isPackaged ? [] : [appPath]),
      HELPER_FLAG,
      X11_FLAG,
      ...(argv.includes('--no-sandbox') ? ['--no-sandbox'] : []),
    ],
  };
}

/**
 * Main's side: a window host (see createOverlayWindowHost) whose window is in
 * the helper.
 *
 * spawn: child_process.spawn
 * command, args, env: how to start the helper (helperCommand)
 * onPosition, onDone: as for createOverlayWindowHost
 * createFallback(): makes the window host to use instead when the helper
 *   cannot be started or kept running (the overlay then opens in the app's
 *   own process, as before)
 * onUnavailable(): called once that happens, so main can say so in its menu
 */
function createX11OverlayHost({
  spawn, command, args, env, onPosition, onDone, createFallback, onUnavailable, log = console,
}) {
  let local = null;      // the fallback host, once the helper gave up
  let child = null;
  let pipe = null;
  let wanted = null;     // the last show, kept up to date, to replay on a restart
  let editing = false;
  let restarts = [];
  let gaveUp = false;

  function write(message) {
    if (pipe && !pipe.destroyed) pipe.write(encode(message));
  }

  function giveUp(reason) {
    if (gaveUp) return;
    gaveUp = true;
    log.warn(`[VoiceOverlay] X11 helper unavailable (${reason}); the overlay opens in the app window's display mode.`);
    const replay = wanted;
    stop();
    local = createFallback ? createFallback() : null;
    if (local && replay) local.show(replay);
    onUnavailable?.();
  }

  function onMessage(message) {
    if (message.type === 'position' && isCoordinate(message.x) && isCoordinate(message.y)) {
      if (wanted) wanted = { ...wanted, x: message.x, y: message.y };
      onPosition?.({ x: message.x, y: message.y });
    } else if (message.type === 'done') {
      onDone?.();
    }
  }

  function start() {
    let proc;
    try {
      proc = spawn(command, args, { env, stdio: ['ignore', 'inherit', 'inherit', 'pipe'] });
    } catch (err) {
      giveUp(err.message);
      return;
    }
    child = proc;
    pipe = proc.stdio && proc.stdio[3];
    if (!pipe) {
      giveUp('no pipe');
      return;
    }
    pipe.on('data', createLineReader(onMessage));
    pipe.on('error', () => {}); // the helper is going away: its exit is handled below
    proc.on('error', (err) => {
      if (child === proc) giveUp(err.message);
    });
    proc.on('exit', (code, signal) => {
      if (child !== proc) return; // stopped on purpose
      child = null;
      pipe = null;
      if (!wanted) return;
      // It went away while the overlay should be up: start it again, unless
      // it keeps doing that.
      const now = Date.now();
      restarts = restarts.filter(at => now - at < RESTART_WINDOW_MS).concat(now);
      if (restarts.length > MAX_RESTARTS) {
        giveUp(`exited ${restarts.length} times (last: ${signal || code})`);
        return;
      }
      const wasEditing = editing;
      editing = false;
      start();
      write({ type: 'show', ...wanted });
      if (wasEditing) onDone?.();
    });
  }

  function stop() {
    const proc = child;
    child = null;
    if (pipe && !pipe.destroyed) pipe.end();
    pipe = null;
    if (proc) {
      try { proc.kill(); } catch { /* already gone */ }
    }
  }

  const remote = {
    show({ x = null, y = null, view = null, state = null } = {}) {
      wanted = { x, y, view, state };
      editing = false;
      if (!child) start();
      write({ type: 'show', ...wanted });
    },
    hide() {
      wanted = null;
      editing = false;
      stop();
    },
    setEditing(on) {
      editing = !!on;
      write({ type: 'editing', on: editing });
    },
    snapTo(corner) {
      write({ type: 'snap', corner });
    },
    setView(view) {
      if (wanted) wanted = { ...wanted, view };
      write({ type: 'view', view });
    },
    setState(state) {
      if (wanted) wanted = { ...wanted, state };
      write({ type: 'state', state });
    },
    destroy() {
      wanted = null;
      stop();
    },
  };

  // Once the helper gave up, every call goes to the fallback host.
  const host = {};
  for (const name of Object.keys(remote)) {
    host[name] = (...a) => {
      if (gaveUp) return local?.[name]?.(...a);
      return remote[name](...a);
    };
  }
  return host;
}

/**
 * The helper's side: applies main's messages to a window host, and reports
 * back. `host` comes from createOverlayWindowHost; `send(message)` writes to
 * main. Returns the function to feed each message to.
 */
function createHelperDispatch(host, corners) {
  return (message) => {
    switch (message.type) {
      case 'show':
        host.show({
          x: isCoordinate(message.x) ? message.x : null,
          y: isCoordinate(message.y) ? message.y : null,
          view: isPlainObject(message.view) ? message.view : null,
          state: isPlainObject(message.state) ? message.state : null,
        });
        break;
      case 'hide': host.hide(); break;
      case 'editing': host.setEditing(message.on === true); break;
      case 'snap': if (corners.includes(message.corner)) host.snapTo(message.corner); break;
      case 'view': if (isPlainObject(message.view)) host.setView(message.view); break;
      case 'state': host.setState(isPlainObject(message.state) ? message.state : null); break;
      default: break;
    }
  };
}

// Runs in the helper process (started with HELPER_FLAG), in place of main.js.
function runOverlayHelper() {
  const path = require('path');
  const net = require('net');
  const { app, BrowserWindow, ipcMain, screen } = require('electron');
  const { createOverlayWindowHost, CORNERS } = require('./voice-overlay');

  // Its own profile folder: Chromium locks the one the app uses.
  app.setPath('userData', path.join(app.getPath('userData'), 'voice-overlay-x11'));
  // The overlay closes and opens again when it is moved; that is no reason to quit.
  app.on('window-all-closed', () => {});

  let pipe;
  try {
    pipe = new net.Socket({ fd: 3, readable: true, writable: true });
  } catch (err) {
    console.error('[VoiceOverlay] helper started without its pipe:', err.message);
    app.exit(1);
    return;
  }
  const quit = () => app.exit(0);
  pipe.on('end', quit);
  pipe.on('close', quit);
  pipe.on('error', quit);

  const send = (message) => { if (!pipe.destroyed) pipe.write(encode(message)); };
  const queue = [];
  let dispatch = null;
  pipe.on('data', createLineReader((message) => {
    if (dispatch) dispatch(message);
    else queue.push(message);
  }));

  app.whenReady().then(() => {
    const host = createOverlayWindowHost({ BrowserWindow, ipcMain, screen }, {
      onPosition: ({ x, y }) => send({ type: 'position', x, y }),
      onDone: () => send({ type: 'done' }),
    });
    dispatch = createHelperDispatch(host, CORNERS);
    for (const message of queue.splice(0)) dispatch(message);
  });
}

module.exports = {
  HELPER_FLAG,
  X11_FLAG,
  createLineReader,
  createHelperDispatch,
  createX11OverlayHost,
  helperCommand,
  overlayWantsX11Helper,
  runOverlayHelper,
};
