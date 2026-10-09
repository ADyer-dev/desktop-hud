// unit tests for the desktop-mode page code (wallpaper/js/host-detect.js, wallpaper/js/desktop-host.js).
// The page files are plain scripts, so they run in a vm context with stubs. This file lives
// outside wallpaper/ so the Wallpaper Engine sync never copies it.
//   node --test companion/tools/desktop-host.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const WALLPAPER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'wallpaper');
const JS = path.join(WALLPAPER, 'js');

/**
 * Runs page scripts in a fresh vm context.
 *
 * @param {string[]} files - file names under wallpaper/js, run in order
 * @param {object} globals - the context's globals
 * @returns {object} the context after the scripts ran (top-level functions are its properties)
 */
function load(files, globals) {
  const ctx = vm.createContext({ URLSearchParams, ...globals });
  for (const f of files) vm.runInContext(fs.readFileSync(path.join(JS, f), 'utf8'), ctx, { filename: f });
  return ctx;
}

test('hudHostKind: ?host=desktop is the desktop host', () => {
  const { hudHostKind } = load(['host-detect.js'], {});
  assert.equal(hudHostKind('?host=desktop', false), 'desktop');
  assert.equal(hudHostKind('?token=x&host=desktop', true), 'desktop');
});

test('hudHostKind: the Wallpaper Engine API means we', () => {
  const { hudHostKind } = load(['host-detect.js'], {});
  assert.equal(hudHostKind('', true), 'we');
  assert.equal(hudHostKind('?host=other', true), 'we');
});

test('hudHostKind: neither means a plain browser', () => {
  const { hudHostKind } = load(['host-detect.js'], {});
  assert.equal(hudHostKind('', false), 'browser');
  assert.equal(hudHostKind(undefined, false), 'browser');
});

test('index.html loads host-detect.js after config.js and right before core.js', () => {
  const html = fs.readFileSync(path.join(WALLPAPER, 'index.html'), 'utf8');
  const detect = html.indexOf('<script src="js/host-detect.js"></script>');
  assert.ok(detect > html.indexOf('<script src="config.js"></script>'), 'after config.js');
  assert.ok(detect >= 0 && detect < html.indexOf('<script src="js/core.js"></script>'), 'before core.js');
});

/**
 * Builds a stub event target whose closest() matches when a selector in the list is one it is inside.
 *
 * @param {string[]} inside - selectors this element is inside of, e.g. ['.win']
 * @returns {{closest: (selector: string) => object|null}} the stub
 */
function target(inside) {
  return { closest: (selector) => (selector.split(',').some((s) => inside.includes(s.trim())) ? {} : null) };
}

/**
 * Loads desktop-host.js against a stub HUD, document and WebView2 bridge.
 *
 * @param {string} host - HUD.host
 * @returns {{ctx: object, posted: object[], listeners: object, classes: Set<string>}} the context and what the script did
 */
function desktopPage(host) {
  const posted = [];
  const listeners = {};
  const classes = new Set();
  const document = {
    documentElement: { classList: { add: (c) => classes.add(c) } },
    addEventListener: (type, fn) => { listeners[type] = fn; },
  };
  const window = { chrome: { webview: { postMessage: (m) => posted.push(m) } } };
  const ctx = load(['desktop-host.js'], { HUD: { host }, document, window });
  return { ctx, posted, listeners, classes };
}

/**
 * Builds a contextmenu event stub.
 *
 * @param {object} t - the event target
 * @returns {{target: object, clientX: number, clientY: number, prevented: boolean, preventDefault: () => void}} the event
 */
function rightClick(t) {
  return { target: t, clientX: 12, clientY: 34, prevented: false, preventDefault() { this.prevented = true; } };
}

test('isEmptySpace: widgets, the dock, the status line and the settings panel are not empty space', () => {
  const { isEmptySpace } = desktopPage('desktop').ctx.HUD.desktopHost;
  for (const s of ['.win', '#dock', '#status', '#settings']) assert.equal(isEmptySpace(target([s])), false, s);
});

test('isEmptySpace: hud layers (widget menu, settings sheet, toasts) are not empty space', () => {
  const { isEmptySpace } = desktopPage('desktop').ctx.HUD.desktopHost;
  assert.equal(isEmptySpace(target(['.hud-layer'])), false);
});

test('isEmptySpace: anything outside them is empty space; a target without closest() is not', () => {
  const { isEmptySpace } = desktopPage('desktop').ctx.HUD.desktopHost;
  assert.equal(isEmptySpace(target([])), true);
  assert.equal(isEmptySpace(null), false);
  assert.equal(isEmptySpace({}), false);
});

test('start in desktop mode marks <html> and listens for contextmenu', () => {
  const page = desktopPage('desktop');
  page.ctx.HUD.desktopHost.start();
  assert.ok(page.classes.has('host-desktop'));
  assert.equal(typeof page.listeners.contextmenu, 'function');
});

test('a right-click on empty space asks the host for the desktop menu at the css point', () => {
  const page = desktopPage('desktop');
  page.ctx.HUD.desktopHost.start();
  const e = rightClick(target([]));
  page.listeners.contextmenu(e);
  assert.equal(e.prevented, true);
  assert.equal(page.posted.length, 1);
  assert.equal(page.posted[0].t, 'desktopMenu');
  assert.equal(page.posted[0].x, 12);
  assert.equal(page.posted[0].y, 34);
});

test('a right-click on a widget shows no menu at all', () => {
  const page = desktopPage('desktop');
  page.ctx.HUD.desktopHost.start();
  const e = rightClick(target(['.win']));
  page.listeners.contextmenu(e);
  assert.equal(e.prevented, true);
  assert.equal(page.posted.length, 0);
});

test('outside desktop mode start changes nothing', () => {
  for (const host of ['we', 'browser']) {
    const page = desktopPage(host);
    page.ctx.HUD.desktopHost.start();
    assert.equal(page.classes.size, 0, host);
    assert.equal(page.listeners.contextmenu, undefined, host);
  }
});

test('index.html loads desktop-host.js after core.js and before main.js; main.js starts it', () => {
  const html = fs.readFileSync(path.join(WALLPAPER, 'index.html'), 'utf8');
  const tag = html.indexOf('<script src="js/desktop-host.js"></script>');
  assert.ok(tag > html.indexOf('<script src="js/core.js"></script>'), 'after core.js');
  assert.ok(tag >= 0 && tag < html.indexOf('<script src="js/main.js"></script>'), 'before main.js');
  assert.match(fs.readFileSync(path.join(JS, 'main.js'), 'utf8'), /HUD\.desktopHost\.start\(\);/);
});

test('hud.css makes the default backdrops transparent in desktop mode', () => {
  const css = fs.readFileSync(path.join(WALLPAPER, 'css', 'hud.css'), 'utf8');
  assert.ok(css.includes('html.host-desktop, html.host-desktop body, html.host-desktop #bg, html.host-desktop #bg-layers { background: transparent; }'));
});
