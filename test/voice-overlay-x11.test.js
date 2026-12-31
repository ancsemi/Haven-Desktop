'use strict';

// The voice overlay's X11 helper on native Wayland: when it is used, how it
// starts, what goes over its pipe, and what happens when it goes away.

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const {
  HELPER_FLAG, X11_FLAG, createLineReader, createHelperDispatch, createX11OverlayHost,
  helperCommand, overlayWantsX11Helper,
} = require('../src/main/voice-overlay-x11');
const { createVoiceOverlay, CORNERS } = require('../src/main/voice-overlay');

const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

test('only native Wayland on Linux uses the helper', () => {
  assert.equal(overlayWantsX11Helper({ platform: 'linux', waylandSession: true, argv: ['haven'] }), true);
  assert.equal(overlayWantsX11Helper({ platform: 'linux', waylandSession: true, argv: ['haven', X11_FLAG] }), false,
    'X11 mode: the app window already runs through X11');
  assert.equal(overlayWantsX11Helper({ platform: 'linux', waylandSession: false, argv: ['haven'] }), false);
  assert.equal(overlayWantsX11Helper({ platform: 'win32', waylandSession: true, argv: ['haven'] }), false);
});

test('the helper is the app again, through X11, with the helper flag', () => {
  assert.deepEqual(helperCommand({ execPath: '/tmp/.mount_x/haven-desktop', isPackaged: true, appPath: '/ignored' }),
    { command: '/tmp/.mount_x/haven-desktop', args: [HELPER_FLAG, X11_FLAG] });
  assert.deepEqual(helperCommand({ execPath: '/repo/electron', isPackaged: false, appPath: '/repo' }),
    { command: '/repo/electron', args: ['/repo', HELPER_FLAG, X11_FLAG] });
  // An AppImage started without a sandbox: the helper would crash with one.
  const { args } = helperCommand({ execPath: '/x', isPackaged: true, appPath: '/x', argv: ['/x', '--no-sandbox', '--other'] });
  assert.deepEqual(args, [HELPER_FLAG, X11_FLAG, '--no-sandbox']);
  assert.match(read('src/main/main.js'), /helperCommand\(\{[^}]*argv: process\.argv/);
});

test('the entry point runs only the overlay in the helper', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.main, 'src/main/index.js');
  const entry = read('src/main/index.js');
  assert.match(entry, /process\.argv\.includes\(HELPER_FLAG\)/);
  assert.match(entry, /runOverlayHelper\(\)/);
  assert.match(entry, /require\('\.\/main'\)/);
  const helper = read('src/main/voice-overlay-x11.js');
  assert.match(helper, /app\.setPath\('userData'/, 'its own profile folder, not the app\'s locked one');
  assert.match(helper, /pipe\.on\('end', quit\)/, 'it quits with the app');
  assert.doesNotMatch(helper, /requestSingleInstanceLock/, 'it never stands in for the app');
});

test('lines are read as JSON messages, and junk is dropped', () => {
  const got = [];
  const feed = createLineReader(m => got.push(m));
  feed(Buffer.from('{"type":"a"}\n{"ty'));
  feed(Buffer.from('pe":"b","x":1}\nnot json\n[1]\n{"x":1}\n\n'));
  feed(Buffer.from(`{"type":"${'z'.repeat(300 * 1024)}"}\n{"type":"c"}\n`));
  assert.deepEqual(got, [{ type: 'a' }, { type: 'b', x: 1 }, { type: 'c' }]);
});

test('the helper checks what it is told before it touches the window', () => {
  const calls = [];
  const host = new Proxy({}, { get: (_t, name) => (...a) => calls.push([name, ...a]) });
  const dispatch = createHelperDispatch(host, CORNERS);
  dispatch({ type: 'show', x: 10, y: 'up', view: [1], state: { users: [] } });
  dispatch({ type: 'snap', corner: 'middle' });
  dispatch({ type: 'snap', corner: 'top-right' });
  dispatch({ type: 'editing', on: 'yes' });
  dispatch({ type: 'view', view: 'big' });
  dispatch({ type: 'eval', code: '1' });
  assert.deepEqual(calls, [
    ['show', { x: 10, y: null, view: null, state: { users: [] } }],
    ['snapTo', 'top-right'],
    ['setEditing', false],
  ]);
});

function fakeSpawn() {
  const children = [];
  const spawn = (command, args, options) => {
    const child = new EventEmitter();
    const pipe = new EventEmitter();
    pipe.written = [];
    pipe.destroyed = false;
    pipe.write = (line) => pipe.written.push(JSON.parse(line));
    pipe.end = () => { pipe.destroyed = true; };
    child.stdio = [null, null, null, pipe];
    child.killed = false;
    child.kill = () => { child.killed = true; };
    child.command = command;
    child.args = args;
    child.options = options;
    child.pipe = pipe;
    child.say = (message) => pipe.emit('data', Buffer.from(`${JSON.stringify(message)}\n`));
    children.push(child);
    return child;
  };
  return { spawn, children };
}

function makeHost(extra = {}) {
  const { spawn, children } = fakeSpawn();
  const events = [];
  const host = createX11OverlayHost({
    spawn,
    command: '/app',
    args: [HELPER_FLAG, X11_FLAG],
    env: { A: '1' },
    onPosition: (p) => events.push(['position', p]),
    onDone: () => events.push(['done']),
    log: { warn() {} },
    ...extra,
  });
  return { host, children, events };
}

test('showing starts the helper on a private pipe, and hiding stops it', () => {
  const { host, children } = makeHost();
  host.show({ x: 5, y: 6, view: { scale: 1 }, state: null });
  assert.equal(children.length, 1);
  assert.deepEqual(children[0].options.stdio, ['ignore', 'inherit', 'inherit', 'pipe']);
  assert.deepEqual(children[0].args, [HELPER_FLAG, X11_FLAG]);
  host.setState({ users: [] });
  host.snapTo('top-right');
  host.setEditing(true);
  assert.deepEqual(children[0].pipe.written, [
    { type: 'show', x: 5, y: 6, view: { scale: 1 }, state: null },
    { type: 'state', state: { users: [] } },
    { type: 'snap', corner: 'top-right' },
    { type: 'editing', on: true },
  ]);
  host.hide();
  assert.equal(children[0].killed, true);
  assert.equal(children[0].pipe.destroyed, true);
  children[0].emit('exit', null, 'SIGTERM');
  assert.equal(children.length, 1, 'a helper stopped on purpose is not started again');
});

test('the helper reports moves and Done; bad positions are ignored', () => {
  const { host, children, events } = makeHost();
  host.show({});
  children[0].say({ type: 'position', x: 100, y: -20 });
  children[0].say({ type: 'position', x: 1.5, y: 2 });
  children[0].say({ type: 'position', x: '1', y: 2 });
  children[0].say({ type: 'done' });
  assert.deepEqual(events, [['position', { x: 100, y: -20 }], ['done']]);
});

test('a helper that goes away comes back where the overlay was', () => {
  const { host, children, events } = makeHost();
  host.show({ x: 1, y: 2, view: { scale: 1 }, state: null });
  children[0].say({ type: 'position', x: 300, y: 40 });
  host.setState({ users: ['a'] });
  host.setEditing(true);
  children[0].emit('exit', 1, null);
  assert.equal(children.length, 2);
  assert.deepEqual(children[1].pipe.written, [
    { type: 'show', x: 300, y: 40, view: { scale: 1 }, state: { users: ['a'] } },
  ]);
  assert.deepEqual(events.at(-1), ['done'], 'it comes back not moving, and the menu is told');
});

test('a helper that keeps failing gives way to the overlay in the app', () => {
  const fallbackCalls = [];
  let unavailable = 0;
  const { host, children } = makeHost({
    createFallback: () => new Proxy({}, { get: (_t, name) => (...a) => fallbackCalls.push([name, ...a]) }),
    onUnavailable: () => { unavailable += 1; },
  });
  host.show({ x: 1, y: 2, view: null, state: null });
  for (let i = 0; i < 4; i++) children.at(-1).emit('exit', 1, null);
  assert.equal(children.length, 4, 'three restarts, then no more');
  assert.equal(unavailable, 1);
  assert.deepEqual(fallbackCalls, [['show', { x: 1, y: 2, view: null, state: null }]]);
  host.snapTo('bottom-left');
  assert.deepEqual(fallbackCalls.at(-1), ['snapTo', 'bottom-left']);
});

test('a helper that cannot start gives way at once', () => {
  const fallbackCalls = [];
  const host = createX11OverlayHost({
    spawn: () => { throw new Error('ENOENT'); },
    command: '/missing', args: [], env: {},
    createFallback: () => ({ show: (v) => fallbackCalls.push(v) }),
    log: { warn() {} },
  });
  host.show({ x: 3, y: 4, view: null, state: null });
  assert.deepEqual(fallbackCalls, [{ x: 3, y: 4, view: null, state: null }]);
});

test('the overlay settings drive whichever host holds the window', () => {
  const calls = [];
  let callbacks;
  const stored = {};
  const overlay = createVoiceOverlay({
    store: { get: () => ({ enabled: true, x: 7, y: 8 }), set: (k, v) => { stored[k] = v; } },
    t: (key) => key,
    createHost: (cb) => {
      callbacks = cb;
      return new Proxy({}, { get: (_t, name) => (...a) => calls.push([name, ...a]) });
    },
  });
  overlay.update({ users: [] });
  assert.deepEqual(calls, [], 'nothing opens before the app window does');
  overlay.setAppOpen(true);
  assert.equal(calls[0][0], 'show');
  assert.equal(calls[0][1].x, 7);
  assert.deepEqual(calls[0][1].state, { users: [] });
  callbacks.onPosition({ x: 50, y: 60 });
  assert.equal(stored.voiceOverlay.x, 50);
  const move = overlay.menu().find(item => item.label === 'voiceOverlay.move');
  move.click({ checked: true });
  assert.deepEqual(calls.at(-1), ['setEditing', true]);
  callbacks.onDone();
  assert.deepEqual(calls.at(-1), ['setEditing', false]);
  overlay.setAppOpen(false);
  assert.deepEqual(calls.at(-1), ['hide']);
});
