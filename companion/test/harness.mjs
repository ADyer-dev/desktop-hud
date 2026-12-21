// headless harness for the wallpaper ui (issue #37).
//
// serves wallpaper/ over http with a generated config.js, stands in for the companion on a
// websocket (hello -> state, scripted replies to requests), and drives headless chrome over
// the devtools protocol. tests import `open()` and assert against the live dom.
//
// what it can't prove: wallpaper engine's cef differs from chrome in places (no native wheel
// scrolling in overflow boxes, no keyboard, a <select> crash). the harness mirrors the first two
// on purpose: `wheel()` reports whether the hud's own handler took the event, and keys arrive
// the way the native helper relays them (a 'key' message), not as browser keydowns.
//
// usage: const hud = await open({ state: { notifs: [...] } }); ... await hud.close();
// needs chrome or edge; set CHROME_PATH to pick one explicitly.

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import WsClient, { WebSocketServer } from 'ws';

// node 22 has a global WebSocket; node 20 does not, so the ws package's client stands in
const WebSocketClient = globalThis.WebSocket ?? WsClient;

const WALLPAPER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'wallpaper');
// install.ps1 copies these into the git-ignored wallpaper/vendor/. a fresh clone or ci has not run the
// installer, so the harness serves the same files straight from node_modules when the copy is missing
const XTERM = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'node_modules', '@xterm');
const VENDOR = {
  '/vendor/xterm.js': path.join(XTERM, 'xterm', 'lib', 'xterm.js'),
  '/vendor/xterm.css': path.join(XTERM, 'xterm', 'css', 'xterm.css'),
  '/vendor/addon-fit.js': path.join(XTERM, 'addon-fit', 'lib', 'addon-fit.js'),
  '/vendor/addon-web-links.js': path.join(XTERM, 'addon-web-links', 'lib', 'addon-web-links.js'),
};
const TOKEN = 'harness';
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.woff2': 'font/woff2' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// push() follows each message with this marker; the page hook below records its number after the
// page's own onmessage handler has run, so push() can wait for the page instead of guessing a delay
const SYNC_TYPE = 'harness.sync';
const SYNC_HOOK = `(() => {
  window.__hudSync = 0;
  const Native = window.WebSocket;
  window.WebSocket = class extends Native {
    set onmessage(fn) {
      super.onmessage = (e) => {
        fn.call(this, e);
        let m = null;
        try { m = JSON.parse(e.data); } catch { return; }
        if (m && m.t === '${SYNC_TYPE}') window.__hudSync = m.n;
      };
    }
    get onmessage() { return super.onmessage; }
  };
})();`;

// the first browser found wins; a missing one fails loudly rather than skipping tests silently
function browserPath() {
  const pf = process.env.ProgramFiles || 'C:\\Program Files', pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const found = [process.env.CHROME_PATH, path.join(pf, 'Google/Chrome/Application/chrome.exe'), path.join(pf86, 'Google/Chrome/Application/chrome.exe'),
    path.join(pf86, 'Microsoft/Edge/Application/msedge.exe'), path.join(pf, 'Microsoft/Edge/Application/msedge.exe'), '/usr/bin/google-chrome', '/usr/bin/chromium']
    .find((p) => p && fs.existsSync(p));
  if (!found) throw new Error('no chrome or edge found; set CHROME_PATH');
  return found;
}

// the snapshot the real companion sends on hello (server.js snapshot()), empty but well-formed.
// tests override any field through open({ state })
function baseState() {
  return {
    t: 'state', terms: [], todos: [], notes: [], github: {}, githubConfigured: true, llm: 'off', llmReason: '',
    notifClearedAt: 0, layout: {}, ui: {}, settings: {}, nowPlaying: null, art: null, notifs: [], events: [],
    calendarConfigured: false, desktopForeground: true,
  };
}

// minimal devtools protocol client over node's built-in websocket
async function cdpClient(url, onEvent) {
  const ws = new WebSocketClient(url);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('cdp connect failed')); });
  let seq = 0;
  const waiting = new Map();
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.method) { onEvent(m.method, m.params); return; }
    if (!waiting.has(m.id)) return;
    const { res, rej } = waiting.get(m.id);
    waiting.delete(m.id);
    m.error ? rej(new Error(`${m.error.message} ${m.error.data || ''}`)) : res(m.result);
  };
  return {
    send: (method, params = {}) => new Promise((res, rej) => { const id = ++seq; waiting.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params })); }),
    close: () => ws.close(),
  };
}

/**
 * opens the wallpaper against a fake companion.
 * @param {object} [o]
 * @param {object} [o.state] fields merged over the base snapshot sent on hello
 * @param {Record<string, (msg: object) => object|null|Promise<object|null>>} [o.handlers]
 *   replies keyed by message type; a returned object is sent back with the request's reqId.
 *   unhandled requests get no reply, as a companion that doesn't know them would
 * @param {{width:number,height:number}} [o.viewport]
 * @param {string} [o.query] query string for the page, e.g. '?host=desktop'
 * @param {Record<string, (url: URL, res: http.ServerResponse, req: http.IncomingMessage) => void>} [o.routes]
 *   companion http routes keyed by path (e.g. '/backgrounds/list'); each answers the request itself
 */
export async function open({ state = {}, handlers = {}, viewport = { width: 1920, height: 1080 }, query = '', routes = {} } = {}) {
  const sent = []; // every message the page sent to the companion, in order
  const sockets = new Set();
  let syncSeq = 0;

  // one http server: the wallpaper's files, a generated config.js, and the fake companion socket
  const server = http.createServer((req, res) => {
    let rel = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (Object.hasOwn(routes, rel)) { routes[rel](new URL(req.url, 'http://x'), res, req); return; }
    if (rel === '/') rel = '/index.html';
    if (rel === '/config.js') {
      res.writeHead(200, { 'content-type': 'text/javascript' });
      res.end(`window.HUD_CONFIG = { port: ${server.address().port}, token: '${TOKEN}' };`);
      return;
    }
    const vendored = path.resolve(WALLPAPER, '.' + rel);
    const file = Object.hasOwn(VENDOR, rel) && !fs.existsSync(vendored) ? VENDOR[rel] : vendored;
    if (file === vendored && !file.startsWith(WALLPAPER + path.sep)) { res.writeHead(404).end(); return; }
    fs.readFile(file, (err, body) => {
      if (err) { res.writeHead(404).end(); return; }
      res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' });
      res.end(body);
    });
  });
  const wss = new WebSocketServer({ server });
  wss.on('connection', (ws) => {
    ws.on('message', async (raw) => {
      const m = JSON.parse(raw);
      if (m.t === 'hello') {
        if (m.token !== TOKEN) { ws.close(4003); return; }
        sockets.add(ws);
        ws.send(JSON.stringify({ ...baseState(), ...state }));
        return;
      }
      sent.push(m);
      const fn = handlers[m.t];
      const reply = fn ? await fn(m) : null;
      if (reply && ws.readyState === 1) ws.send(JSON.stringify(m.reqId ? { ...reply, reqId: m.reqId } : reply));
    });
    ws.on('close', () => sockets.delete(ws));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  // headless chrome in a throwaway profile; the devtools port is read back from the profile
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-harness-'));
  const chrome = spawn(browserPath(), [
    '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', '--hide-scrollbars', '--mute-audio', `--window-size=${viewport.width},${viewport.height}`, 'about:blank',
  ], { stdio: 'ignore' });
  // uncaught exceptions and console.error in the page, so a test can assert there were none
  const errors = [];
  let cdp = null;
  // closes everything open() opened; a setup that fails part way calls it too, or the live
  // browser and server keep the test process from exiting
  async function teardown() {
    try { cdp?.close(); } catch { /* already gone */ }
    chrome.kill();
    for (const ws of sockets) ws.terminate();
    wss.close();
    server.close();
    await sleep(200); // chrome releases the profile folder on exit
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* a locked file is left for the os */ }
  }
  try {
    let port = null;
    for (let i = 0; i < 100 && !port; i++) {
      try { port = fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0].trim(); } catch { await sleep(100); }
    }
    if (!port) throw new Error('chrome never opened its devtools port');
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    cdp = await cdpClient(targets.find((t) => t.type === 'page').webSocketDebuggerUrl, (method, p) => {
      if (method === 'Runtime.exceptionThrown') errors.push(p.exceptionDetails.exception?.description || p.exceptionDetails.text);
      else if (method === 'Runtime.consoleAPICalled' && p.type === 'error') errors.push(p.args.map((a) => a.value ?? a.description).join(' '));
    });
    await cdp.send('Emulation.setDeviceMetricsOverride', { ...viewport, deviceScaleFactor: 1, mobile: false });
    // pin the motion preference so the os default (reduce on ci runners) never decides a test
    await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
    await cdp.send('Runtime.enable');
  } catch (e) { await teardown(); throw e; }

  // evaluates an expression (or a function source with args) in the page and returns its value
  async function evaluate(fn, ...args) {
    const expression = typeof fn === 'function' ? `(${fn})(...${JSON.stringify(args)})` : fn;
    const r = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  }
  // polls until the page-side predicate is truthy
  async function waitFor(fn, { timeout = 5000, args = [] } = {}) {
    const end = Date.now() + timeout;
    for (;;) {
      const v = await evaluate(fn, ...args);
      if (v) return v;
      if (Date.now() > end) throw new Error(`waitFor timed out: ${String(fn).slice(0, 120)}`);
      await sleep(50);
    }
  }

  try {
    await cdp.send('Page.enable');
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: SYNC_HOOK });
    await cdp.send('Page.navigate', { url: `${base}/index.html${query}` });
    // connected flips inside the handler that emits the first state, so once it reads true every
    // widget has rendered from that state. the server's send isn't enough: the page only reads
    // the socket once it has finished loading
    await waitFor(() => window.HUD && HUD.isConnected(), { timeout: 10000 });
    await sleep(50); // layout and any animation frame the first render queued
  } catch (e) { await teardown(); throw e; }

  const hud = {
    base, sent, errors, evaluate, waitFor,
    // sends a message to the page as the companion would (broadcasts, relayed keys)
    /**
     * Sends a message to the page as the companion would, then waits until the page acknowledges it.
     *
     * @param {Record<string, unknown>} msg - the message, with its `t` type
     * @returns {Promise<void>} resolves once the page's socket handler has run for this message
     * @remarks a sync marker follows the message on the same ordered socket; the page hook records
     * it only after the page's own handler returned, so every widget has rendered the message.
     */
    async push(msg) {
      const n = ++syncSeq;
      for (const ws of sockets) { ws.send(JSON.stringify(msg)); ws.send(JSON.stringify({ t: SYNC_TYPE, n })); }
      await waitFor((want) => window.__hudSync >= want, { args: [n] });
    },
    /**
     * Drops the page's companion socket the way a companion restart would; the page reconnects by itself.
     *
     * @returns {Promise<void>} resolves once the sockets are closed
     */
    drop() { for (const ws of sockets) ws.terminate(); return sleep(30); },
    // a key the way the native helper relays it while a widget has the keyboard
    key(vk, mods = {}) { return hud.push({ t: 'key', vk, ch: mods.ch || '', shift: !!mods.shift, ctrl: !!mods.ctrl, alt: !!mods.alt }); },
    async click(selector) {
      const r = await rectOf(selector);
      for (const type of ['mousePressed', 'mouseReleased']) await cdp.send('Input.dispatchMouseEvent', { type, x: r.x, y: r.y, button: 'left', clickCount: 1 });
      await sleep(30);
    },
    /**
     * Right-clicks the centre of an element, or a viewport point; chrome fires contextmenu as a user's would.
     *
     * @param {string|{x: number, y: number}} where - a selector or a point in css px
     * @returns {Promise<void>} resolves once the events were handled
     */
    async rightClick(where) {
      const r = typeof where === 'string' ? await rectOf(where) : where;
      for (const type of ['mousePressed', 'mouseReleased']) await cdp.send('Input.dispatchMouseEvent', { type, x: r.x, y: r.y, button: 'right', clickCount: 1 });
      await sleep(30);
    },
    /**
     * Presses a key through the browser (the native path), not as a relayed helper key.
     *
     * @param {string} key - the KeyboardEvent key, e.g. 'Escape', 'F10', 'ArrowDown'
     * @param {{vk?: number, shift?: boolean, ctrl?: boolean}} [o] - windows virtual key code and modifiers
     * @returns {Promise<void>} resolves once the events were handled
     */
    async press(key, o = {}) {
      const modifiers = (o.shift ? 8 : 0) | (o.ctrl ? 2 : 0);
      const base = { key, code: key, windowsVirtualKeyCode: o.vk || 0, nativeVirtualKeyCode: o.vk || 0, modifiers };
      await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
      await sleep(30);
    },
    /**
     * Turns the reduced-motion media feature on or off for the page.
     *
     * @param {boolean} on - true emulates prefers-reduced-motion: reduce
     * @returns {Promise<void>} resolves once applied
     */
    async reducedMotion(on) {
      await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: on ? 'reduce' : 'no-preference' }] });
      await sleep(30);
    },
    // a real wheel over the element's centre. returns whether the hud's own handler took it
    // (preventDefault), which is what counts inside wallpaper engine: there the browser never
    // scrolls an overflow box by itself, so an unhandled wheel does nothing
    async wheel(selector, deltaY) {
      const r = await rectOf(selector);
      await evaluate(() => { window.__wheelTaken = null; if (!window.__wheelSpy) { window.__wheelSpy = true; window.addEventListener('wheel', (e) => { window.__wheelTaken = e.defaultPrevented; }); } });
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: r.x, y: r.y, deltaX: 0, deltaY });
      await sleep(50);
      return evaluate(() => window.__wheelTaken === true);
    },
    async screenshot(file) {
      const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(file, Buffer.from(data, 'base64'));
      return file;
    },
    close: teardown,
  };
  async function rectOf(selector) {
    const r = await evaluate((s) => { const el = document.querySelector(s); if (!el) return null; const b = el.getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; }, selector);
    if (!r) throw new Error(`no element: ${selector}`);
    return r;
  }
  return hud;
}
