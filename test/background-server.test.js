'use strict';

// Servers in the user's list stay open in the background for their unread
// counts. A page in the background may not move the app, open windows or
// change what belongs to other servers.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const main = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'main.js'), 'utf8').replace(/\r\n/g, '\n');

function body(start) {
  const at = main.indexOf(start);
  assert.ok(at !== -1, `found ${start}`);
  return main.slice(at, at + 700);
}

function mayMoveApp({ local, active }) {
  const source = /function mayMoveApp\(e\) \{\n([\s\S]*?)\n\}/.exec(main)[1];
  return new Function('e', 'serverListSender', 'fromActiveServer', source)({}, () => (local === null ? null : { local }), () => active);
}

test('only the app itself and the server on screen may move the app', () => {
  assert.equal(mayMoveApp({ local: true, active: false }), true);
  assert.equal(mayMoveApp({ local: false, active: true }), true);
  assert.equal(mayMoveApp({ local: false, active: false }), false);
  assert.equal(mayMoveApp({ local: null, active: false }), false);
});

test('switching server and changing the main server check it before anything else', () => {
  for (const channel of ['nav:switch-server', 'nav:change-primary-server']) {
    const code = body(`ipcMain.on('${channel}'`);
    assert.match(code.split('\n')[1], /if \(!mayMoveApp\(e\)\) \{ refused\('nav:[a-z-]+'\); return; \}/);
  }
});

test('a page in the background opens no windows', () => {
  const code = body('view.webContents.setWindowOpenHandler(');
  const guard = code.indexOf("if (activeServerUrl !== url) return { action: 'deny' };");
  assert.ok(guard !== -1 && guard < code.indexOf('new URL(openUrl)'));
});

test('a page in the background changes no order, and no mute but its own', () => {
  assert.match(body("ipcMain.handle('server-list:set-order'"), /if \(!mayMoveApp\(e\)\) return false;/);
  assert.match(body("ipcMain.handle('server-mute:set'"), /if \(!mayMoveApp\(e\) && muteKey\(sender\.url\) !== key\) return false;/);
});
