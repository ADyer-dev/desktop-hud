// unit tests for the host kind in wallpaper/js/core.js: HUD.host and the hello message. core.js
// runs in a vm context after host-detect.js, with a stub WebSocket that records what is sent.
//   node --test companion/tools/core-host.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const JS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'wallpaper', 'js');

/**
 * Loads host-detect.js and core.js in a vm context with a stub WebSocket.
 *
 * @param {string} search - location.search
 * @param {object} [extra] - more globals, e.g. the Wallpaper Engine API
 * @returns {{HUD: object, sent: object[], sockets: object[]}} the HUD namespace, the parsed sent messages, the created sockets
 */
function loadCore(search, extra = {}) {
  const sent = [];
  const sockets = [];
  /** Records the socket and every message sent on it. */
  class FakeSocket {
    /**
     * @param {string} url - the companion url
     */
    constructor(url) { this.url = url; sockets.push(this); }

    /**
     * @param {string} s - a JSON message
     * @returns {void}
     */
    send(s) { sent.push(JSON.parse(s)); }
  }
  const ctx = vm.createContext({ location: { search }, URLSearchParams, WebSocket: FakeSocket, setTimeout, console, ...extra });
  ctx.window = ctx;
  for (const f of ['host-detect.js', 'core.js']) vm.runInContext(fs.readFileSync(path.join(JS, f), 'utf8'), ctx, { filename: f });
  return { HUD: ctx.HUD, sent, sockets };
}

test('?host=desktop makes HUD.host desktop and the hello carries it', () => {
  const { HUD, sent, sockets } = loadCore('?host=desktop&token=t');
  assert.equal(HUD.host, 'desktop');
  HUD.connect();
  sockets[0].onopen();
  assert.equal(sent[0].t, 'hello');
  assert.equal(sent[0].token, 't');
  assert.equal(sent[0].host, 'desktop');
});

test('the Wallpaper Engine API makes HUD.host we', () => {
  const { HUD } = loadCore('?token=t', { wallpaperRegisterMediaPropertiesListener: () => {} });
  assert.equal(HUD.host, 'we');
});

test('neither makes HUD.host browser', () => {
  const { HUD, sent, sockets } = loadCore('?token=t');
  assert.equal(HUD.host, 'browser');
  HUD.connect();
  sockets[0].onopen();
  assert.equal(sent[0].host, 'browser');
});
