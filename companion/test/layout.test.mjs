// widget layout in a real browser (issue #9): at 1920x1080, 2560x1440, 1920x1080 at 150 %
// windows scaling (1280x720 css px) and a portrait 1080x1920 no two windows overlap, the
// calendar's month grid is never cut off, and a saved layout keeps the user's spots
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from './harness.mjs';

/**
 * Reads every drawn window's rect (hidden and idle ones have no size and are left out).
 *
 * @param {object} hud - an open harness page
 * @returns {Promise<Array<{id: string, x: number, y: number, w: number, h: number}>>} the rects
 */
const windowRects = (hud) => hud.evaluate(() => [...document.querySelectorAll('.win[data-win]')]
  .map((el) => { const b = el.getBoundingClientRect(); return { id: el.dataset.win, x: b.left, y: b.top, w: b.width, h: b.height }; })
  .filter((r) => r.w > 0 && r.h > 0));

/**
 * Lists the pairs of rects that share area (touching edges do not count).
 *
 * @param {Array<{id: string, x: number, y: number, w: number, h: number}>} rects - window rects
 * @returns {string[]} "a/b" for each overlapping pair
 */
function overlapping(rects) {
  const out = [];
  for (let i = 0; i < rects.length; i++) {
    for (let j = i + 1; j < rects.length; j++) {
      const a = rects[i], b = rects[j];
      if (a.x < b.x + b.w - 0.5 && b.x < a.x + a.w - 0.5 && a.y < b.y + b.h - 0.5 && b.y < a.y + a.h - 0.5) out.push(`${a.id}/${b.id}`);
    }
  }
  return out;
}

for (const [width, height] of [[1920, 1080], [1280, 720], [2560, 1440], [1080, 1920]]) {
  test(`${width}x${height}: no two default windows overlap and the calendar grid is whole`, async () => {
    const hud = await open({ viewport: { width, height }, state: { nowPlaying: { active: true, title: 'Song', artist: 'Artist', app: 'Spotify' } } });
    try {
      const rects = await windowRects(hud);
      assert.ok(rects.length >= 6, JSON.stringify(rects));
      assert.deepEqual(overlapping(rects), [], JSON.stringify(rects));
      const cut = await hud.evaluate(() => {
        const win = document.querySelector('#w-calendar').getBoundingClientRect();
        const grid = document.querySelector('#cal-grid').getBoundingClientRect();
        return grid.bottom - win.bottom;
      });
      assert.ok(cut <= -8, `the month grid ends ${cut}px past the calendar's bottom edge`);
      assert.deepEqual(hud.errors, []);
    } finally { await hud.close(); }
  });
}

test('a layout saved by the upstream hud keeps the user spots and is not reset', async () => {
  const old = { _v: 3, _mediaStyle: 'overlay', calendar: { x: 0.6, y: 0.5, w: 0.15, h: 0.3 }, terminal: { x: 0.3, y: 0.3, w: 0.3, h: 0.4 } };
  const hud = await open({ viewport: { width: 1920, height: 1080 }, state: { layout: old } });
  try {
    const rects = Object.fromEntries((await windowRects(hud)).map((r) => [r.id, r]));
    for (const id of ['calendar', 'terminal']) {
      assert.equal(Math.round(rects[id].x), Math.round(old[id].x * 1920), `${id} x`);
      assert.equal(Math.round(rects[id].y), Math.round(old[id].y * 1080), `${id} y`);
    }
    const resets = hud.sent.filter((m) => m.t === 'store.set' && m.key === 'layout' && !m.value.calendar);
    assert.deepEqual(resets, [], 'no layout without the saved calendar was written back');
    assert.deepEqual(hud.errors, []);
  } finally { await hud.close(); }
});
