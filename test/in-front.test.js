'use strict';

// Which server page is told it is in front, and which gets the keyboard.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const MAIN = fs.readFileSync(path.join(__dirname, '../src/main/main.js'), 'utf8').replace(/\r\n/g, '\n');
const PRELOAD = fs.readFileSync(path.join(__dirname, '../src/main/app-preload.js'), 'utf8').replace(/\r\n/g, '\n');
const fn = (name) => MAIN.slice(MAIN.indexOf(`function ${name}(`), MAIN.indexOf('\n}', MAIN.indexOf(`function ${name}(`)) + 2);

function app({ focused, active }) {
  const log = { told: {}, focus: [] };
  const view = (url) => ({ webContents: { url, isDestroyed: () => false, focus: () => log.focus.push(url) } });
  const ctx = {
    mainWindow: { isDestroyed: () => false, isFocused: () => focused },
    activeServerUrl: active,
    serverViews: new Map([['a', view('a')], ['b', view('b')]]),
    safeSend: (wc, channel, value) => { assert.equal(channel, 'window:in-front'); log.told[wc.url] = value; },
  };
  vm.runInNewContext(`${fn('focusActivePage')}\n${fn('sendInFront')}\nfocusActivePage(); sendInFront();`, ctx);
  return log;
}

test('only the page on screen in a focused window is in front, and it gets the keyboard', () => {
  assert.deepEqual(app({ focused: true, active: 'b' }), { told: { a: false, b: true }, focus: ['b'] });
  assert.deepEqual(app({ focused: false, active: 'b' }), { told: { a: false, b: false }, focus: [] }, 'never pulled forward');
  assert.deepEqual(app({ focused: true, active: null }), { told: { a: false, b: false }, focus: [] });
});

test('pages hear about it on focus, blur, a server switch and every load', () => {
  assert.match(MAIN, /mainWindow\.on\('blur', sendInFront\)/);
  assert.match(MAIN, /focusActivePage\(\);\n\s+sendInFront\(\);\n\s+\}\);/);
  assert.match(fn('switchToServer'), /focusActivePage\(\);\n\s+sendInFront\(\);/);
  assert.match(MAIN, /webContents\.on\('dom-ready', sendInFront\)/);
  assert.match(PRELOAD, /inFront: \(\) => inFront/);
});
