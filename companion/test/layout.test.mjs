// widget layout in a real browser (issue #9): at 1920x1080, 2560x1440 and 1920x1080 at 150 %
// windows scaling (1280x720 css px) no two windows overlap, the calendar's month grid is never
// cut off, and a layout saved before v4 is reset once to the new defaults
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

for (const [width, height] of [[1920, 1080], [1280, 720], [2560, 1440]]) {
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

test('a layout saved before v4 is reset once to the new defaults and saved back', async () => {
  const old = { _v: 3, _mediaStyle: 'overlay', calendar: { x: 0.01, y: 0.72, w: 0.15, h: 0.255 }, terminal: { x: 0.01, y: 0.02, w: 0.33, h: 0.68 } };
  const hud = await open({ viewport: { width: 1280, height: 720 }, state: { layout: old } });
  try {
    const saved = hud.sent.filter((m) => m.t === 'store.set' && m.key === 'layout').pop();
    assert.ok(saved, 'the upgraded layout was saved');
    assert.equal(saved.value._v, 4);
    assert.equal(saved.value.calendar, undefined);
    assert.deepEqual(overlapping(await windowRects(hud)), []);
  } finally { await hud.close(); }
});
