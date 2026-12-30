'use strict';

// "Sign in with your browser" on a server's login page opens that one page
// of the server in the system browser, where a password manager works.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { isBrowserSignInPage } = require('../src/main/ipc-policy');

const SERVER = 'https://haven.example:3000';
const ID = 'a1'.repeat(16);
const KEY = 'B'.repeat(87);

test('only the sign-in page of the server on screen goes to the browser', () => {
  assert.ok(isBrowserSignInPage(`${SERVER}/browser-sign-in#${ID}.${KEY}`, SERVER));
  assert.ok(isBrowserSignInPage(`${SERVER}/browser-sign-in#${ID}`, SERVER));
  for (const url of [
    `https://other.example/browser-sign-in#${ID}`,
    `https://haven.example/browser-sign-in#${ID}`,
    `${SERVER}/browser-sign-in`,
    `${SERVER}/browser-sign-in?next=x#${ID}`,
    `${SERVER}/browser-sign-in/x#${ID}`,
    `${SERVER}/app#${ID}`,
    `https://user:pw@haven.example:3000/browser-sign-in#${ID}`,
    `${SERVER}/browser-sign-in#${ID}.${KEY}&calc`,
    `file:///browser-sign-in#${ID}`,
    'nonsense',
  ]) assert.equal(isBrowserSignInPage(url, SERVER), false, url);
});

test('the window handler sends it there for the active server, and the page is told it can', () => {
  const read = (f) => fs.readFileSync(path.join(__dirname, '../src/main', f), 'utf8');
  assert.match(read('main.js'), /if \(activeServerUrl !== url\) return \{ action: 'deny' \};\s+if \(isBrowserSignInPage\(openUrl, url\)\) \{\s+openWebLink\(openUrl\);\s+return \{ action: 'deny' \};/);
  assert.match(read('app-preload.js'), /opensBrowserSignIn: true/);
});
