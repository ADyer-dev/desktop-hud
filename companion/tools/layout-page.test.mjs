// unit tests for the widget layout (wallpaper/js/windows.js, issue #9): the default rects never
// overlap at the landscape and portrait screens the HUD runs on, a widget that grows past its saved
// height does not cover the widget above or below it, and a saved layout keeps its rects.
// windows.js is a plain script, so it runs in a vm context against a stub HUD. This file lives
// outside wallpaper/ so the Wallpaper Engine sync never copies it.
//   node --test companion/tools/layout-page.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const WALLPAPER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'wallpaper');
const HUD = { $: () => null, $$: () => [] };
// windows.js binds its wheel handler at load; nothing else touches the page until start()
const document = { addEventListener() {} };
vm.runInNewContext(fs.readFileSync(path.join(WALLPAPER, 'js', 'windows.js'), 'utf8'), { HUD, document }, { filename: 'windows.js' });
const W = HUD.windows;

// min sizes (px at 100 % ui scale) straight from the markup, so a changed data-minh is tested too
const MINS = {};
for (const m of fs.readFileSync(path.join(WALLPAPER, 'index.html'), 'utf8').matchAll(/<section[^>]*data-win="(\w+)"[^>]*>/g)) {
  const w = /data-minw="(\d+)"/.exec(m[0]), h = /data-minh="(\d+)"/.exec(m[0]);
  MINS[m[1]] = { w: w ? Number(w[1]) : 180, h: h ? Number(h[1]) : 80 };
}

// css viewports: 1920x1080 and 2560x1440 at 100 %, 125 % and 150 % windows scaling
const SCREENS = [[1920, 1080], [1536, 864], [1280, 720], [2560, 1440], [2048, 1152], [1707, 960]];
// portrait css viewports: 1080x1920 and 1440x2560 at 100 %, and 1080x1920 at 150 %
const PORTRAIT = [[1080, 1920], [1440, 2560], [720, 1280]];

/**
 * Builds layout items for every widget from the defaults for a screen, in page order.
 *
 * @param {'overlay'|'panel'} mediaStyle - which media default to use
 * @param {{w: number, h: number}} [screen] - the screen the defaults are for (landscape when left out)
 * @returns {Array<{id: string, frac: {x: number, y: number, w: number, h: number}, minW: number, minH: number}>} the items
 */
function defaultItems(mediaStyle, screen = { w: 1920, h: 1080 }) {
  const defs = W.defaultsFor(screen, mediaStyle);
  return Object.keys(MINS).map((id) => ({ id, frac: defs[id], minW: MINS[id].w, minH: MINS[id].h }));
}

/**
 * Tells whether two rects share any area (touching edges do not count).
 *
 * @param {{x: number, y: number, w: number, h: number}} a - first rect
 * @param {{x: number, y: number, w: number, h: number}} b - second rect
 * @returns {boolean} true when they overlap
 */
const overlaps = (a, b) => a.x < b.x + b.w - 0.5 && b.x < a.x + a.w - 0.5 && a.y < b.y + b.h - 0.5 && b.y < a.y + a.h - 0.5;

/**
 * Converts a fraction rect to px on a screen.
 *
 * @param {{x: number, y: number, w: number, h: number}} f - fractions of the screen
 * @param {number} sw - screen width
 * @param {number} sh - screen height
 * @returns {{x: number, y: number, w: number, h: number}} px rect
 */
const px = (f, sw, sh) => ({ x: f.x * sw, y: f.y * sh, w: f.w * sw, h: f.h * sh });

test('every widget in the markup has a default rect, landscape and portrait', () => {
  for (const screen of [{ w: 1920, h: 1080 }, { w: 1080, h: 1920 }]) {
    for (const style of ['overlay', 'panel']) {
      const defs = W.defaultsFor(screen, style);
      for (const id of Object.keys(MINS)) assert.ok(defs[id], `${screen.w}x${screen.h} ${style}: ${id}`);
    }
  }
});

test('a portrait screen gets the portrait defaults, a landscape or square one the landscape defaults', () => {
  assert.notDeepEqual(W.defaultsFor({ w: 1080, h: 1920 }, 'overlay').terminal, W.defaultsFor({ w: 1920, h: 1080 }, 'overlay').terminal);
  assert.deepEqual(W.defaultsFor({ w: 1200, h: 1200 }, 'overlay').terminal, W.defaultsFor({ w: 1920, h: 1080 }, 'overlay').terminal);
  assert.deepEqual(W.defaultsFor({ w: 1920, h: 1080 }, 'panel').media, W.MEDIA_DEFAULTS.panel);
});

test('default rects never overlap and stay on screen at landscape and portrait screens, 125/150 % scaling', () => {
  for (const [sw, sh] of [...SCREENS, ...PORTRAIT]) {
    for (const style of ['overlay', 'panel']) {
      const rects = W.layoutRects(defaultItems(style, { w: sw, h: sh }), { w: sw, h: sh });
      const ids = Object.keys(rects);
      for (const id of ids) {
        const r = rects[id];
        assert.ok(r.x >= W.MARGIN - 0.5 && r.y >= W.MARGIN - 0.5 && r.x + r.w <= sw - W.MARGIN + 0.5 && r.y + r.h <= sh - W.MARGIN + 0.5, `${sw}x${sh} ${style}: ${id} off screen ${JSON.stringify(r)}`);
        assert.ok(r.w >= MINS[id].w - 0.5 && r.h >= MINS[id].h - 0.5, `${sw}x${sh} ${style}: ${id} below its min size`);
      }
      for (let i = 0; i < ids.length; i++) {
        for (let j = i + 1; j < ids.length; j++) {
          assert.ok(!overlaps(rects[ids[i]], rects[ids[j]]), `${sw}x${sh} ${style}: ${ids[i]} ${JSON.stringify(rects[ids[i]])} overlaps ${ids[j]} ${JSON.stringify(rects[ids[j]])}`);
        }
      }
    }
  }
});

test('the left column keeps the old overlap away: the calendar sits below the terminal at 150 % scaling', () => {
  const rects = W.layoutRects(defaultItems('overlay'), { w: 1280, h: 720 });
  assert.ok(rects.calendar.y >= rects.terminal.y + rects.terminal.h, JSON.stringify(rects));
});

const SCREEN = { w: 1920, h: 1080 };
const TERMINAL = { x: 0.01, y: 0.02, w: 0.33, h: 0.68 }; // bottom at 756 px

test('a widget that grows past its saved height stops at the widget above it', () => {
  const rects = W.layoutRects([
    { id: 'terminal', frac: TERMINAL, minW: 420, minH: 220 },
    { id: 'calendar', frac: { x: 0.01, y: 0.72, w: 0.15, h: 0.255 }, minW: 260, minH: 240, autoH: 300 },
  ], SCREEN);
  const tBottom = rects.terminal.y + rects.terminal.h;
  assert.ok(rects.calendar.y >= tBottom + W.GAP - 0.5, `calendar top ${rects.calendar.y} under terminal bottom ${tBottom}`);
  assert.equal(Math.round(rects.calendar.h), 300);
  assert.ok(rects.calendar.y + rects.calendar.h <= SCREEN.h - W.MARGIN + 0.5);
});

test('with less room than it wants, a growing widget fills the room between its neighbours and scrolls', () => {
  const rects = W.layoutRects([
    { id: 'terminal', frac: TERMINAL, minW: 420, minH: 220 },
    { id: 'calendar', frac: { x: 0.01, y: 0.72, w: 0.15, h: 0.255 }, minW: 260, minH: 240, autoH: 400 },
  ], SCREEN);
  const top = rects.terminal.y + rects.terminal.h + W.GAP;
  assert.ok(Math.abs(rects.calendar.y - top) < 0.5, `${rects.calendar.y} vs ${top}`);
  assert.ok(Math.abs(rects.calendar.y + rects.calendar.h - (SCREEN.h - W.MARGIN)) < 0.5);
});

test('a widget that grows does not run down into the widget below it', () => {
  const items = [
    { id: 'notifications', frac: { x: 0.77, y: 0.02, w: 0.22, h: 0.28 }, minW: 260, minH: 160 },
    { id: 'todo', frac: { x: 0.77, y: 0.315, w: 0.22, h: 0.3 }, minW: 260, minH: 180, autoH: 700 },
    { id: 'below', frac: { x: 0.77, y: 0.63, w: 0.22, h: 0.285 }, minW: 240, minH: 200 },
  ];
  const rects = W.layoutRects(items, SCREEN);
  for (const [a, b] of [['notifications', 'todo'], ['todo', 'below']]) assert.ok(!overlaps(rects[a], rects[b]), `${a} / ${b}: ${JSON.stringify(rects)}`);
  assert.ok(rects.todo.h > 0.3 * SCREEN.h, 'todo still grew into the free room');
});

test('a neighbour the widget already overlaps at its saved spot is left alone (a deliberate overlap)', () => {
  const calendar = { x: 0.05, y: 0.5, w: 0.15, h: 0.3 };
  const rects = W.layoutRects([
    { id: 'terminal', frac: TERMINAL, minW: 420, minH: 220 },
    { id: 'calendar', frac: calendar, minW: 260, minH: 240 },
  ], SCREEN);
  const want = px(calendar, SCREEN.w, SCREEN.h);
  assert.deepEqual(Object.values(rects.calendar).map(Math.round), [want.x, want.y, want.w, want.h].map(Math.round));
});

test('without room for even its min height, a widget falls back to the plain screen clamp', () => {
  const rects = W.layoutRects([
    { id: 'terminal', frac: { x: 0.01, y: 0.02, w: 0.33, h: 0.9 }, minW: 420, minH: 220 },
    { id: 'calendar', frac: { x: 0.01, y: 0.93, w: 0.15, h: 0.05 }, minW: 260, minH: 240 },
  ], SCREEN);
  assert.equal(Math.round(rects.calendar.y), SCREEN.h - W.MARGIN - 240);
  assert.equal(Math.round(rects.calendar.h), 240);
});

test('a hidden widget is not an obstacle: a neighbour may grow over its spot', () => {
  const items = [
    { id: 'terminal', frac: TERMINAL, minW: 420, minH: 220, obstacle: false },
    { id: 'calendar', frac: { x: 0.01, y: 0.72, w: 0.15, h: 0.255 }, minW: 260, minH: 240, autoH: 400 },
  ];
  const rects = W.layoutRects(items, SCREEN);
  assert.equal(Math.round(rects.calendar.h), 400);
  assert.equal(Math.round(rects.calendar.y), SCREEN.h - W.MARGIN - 400);
});

test('min sizes scale with the ui scale', () => {
  const rects = W.layoutRects([{ id: 'calendar', frac: { x: 0.01, y: 0.5, w: 0.1, h: 0.1 }, minW: 260, minH: 240 }], SCREEN, 1.5);
  assert.equal(Math.round(rects.calendar.w), 390);
  assert.equal(Math.round(rects.calendar.h), 360);
});

test('a layout saved by the upstream hud (v3) keeps every rect the user placed', () => {
  const calendar = { x: 0.01, y: 0.72, w: 0.15, h: 0.255 }, todo = { x: 0.17, y: 0.715, w: 0.2, h: 0.26 };
  const old = { _v: 3, _mediaStyle: 'overlay', calendar, terminal: TERMINAL, todo, media: { x: 0.4, y: 0.8, w: 0.2, h: 0.12 } };
  const { layout } = W.upgradeLayout(old);
  for (const [id, r] of Object.entries({ calendar, terminal: TERMINAL, todo, media: old.media })) assert.deepEqual(layout[id], r, id);
  assert.equal(layout._mediaStyle, 'overlay', 'the media style marker survives');
});

test('an older layout drops only the media rect; the other widgets keep their spots', () => {
  const { layout, dirty } = W.upgradeLayout({ _v: 2, calendar: { x: 0.2, y: 0.2, w: 0.2, h: 0.3 }, media: { x: 0.7, y: 0.7, w: 0.2, h: 0.2 } });
  assert.equal(dirty, true);
  assert.equal(layout._v, W.LAYOUT_VERSION);
  assert.equal(layout.media, undefined);
  assert.deepEqual(layout.calendar, { x: 0.2, y: 0.2, w: 0.2, h: 0.3 });
});

test('a current layout is kept as it is', () => {
  const saved = { _v: W.LAYOUT_VERSION, calendar: { x: 0.2, y: 0.2, w: 0.2, h: 0.3 } };
  const { layout, dirty } = W.upgradeLayout(saved);
  assert.equal(dirty, false);
  assert.deepEqual(layout.calendar, saved.calendar);
});
