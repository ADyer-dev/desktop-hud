// values the page does not control: socket message types and background paths from the
// wallpaper properties must not reach built-in object members or non-file urls
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { open } from './harness.mjs';

let hud;
before(async () => { hud = await open({}); });
after(() => hud?.close());

test('a message type named after an object built-in is ignored, and listeners still work', async () => {
  await hud.evaluate(() => { window.__seen = 0; HUD.on('probe', () => { window.__seen++; }); });
  for (const t of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) await hud.push({ t });
  await hud.push({ t: 'probe' });
  assert.deepEqual(hud.errors, []);
  assert.equal(await hud.evaluate(() => window.__seen), 1);
});

/**
 * sets the background properties the way wallpaper engine does and reads the image and video sources
 *
 * @param {string} image - background_image value
 * @param {string} video - background_video value
 * @returns {Promise<{img: string | null, vid: string | null}>} the src attributes after applying
 */
const applyBackground = (image, video = '') => hud.evaluate(([i, v]) => {
  window.wallpaperPropertyListener.applyUserProperties({
    use_theme: { value: false }, background_folder: { value: '' },
    background_image: { value: i }, background_video: { value: v },
  });
  return { img: document.querySelector('#bg-image').getAttribute('src'), vid: document.querySelector('#bg-video').getAttribute('src') };
}, [image, video]);

test('background paths: drive paths become file urls, http and file urls pass', async () => {
  assert.equal((await applyBackground('C:/walls/a.jpg')).img, 'file:///C:/walls/a.jpg');
  assert.equal((await applyBackground('file:///D:/walls/b.png')).img, 'file:///D:/walls/b.png');
  assert.equal((await applyBackground('https://example.com/c.jpg')).img, 'https://example.com/c.jpg');
  assert.equal((await applyBackground('', 'C:/walls/v.mp4')).vid, 'file:///C:/walls/v.mp4');
});

test('background paths: script and other schemes are refused', async () => {
  for (const bad of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'vbscript:x', 'chrome://settings']) {
    await applyBackground('C:/walls/a.jpg');
    const r = await applyBackground(bad, bad);
    assert.notEqual(r.img, bad, `image ${bad}`);
    assert.equal(r.vid, null, `video ${bad}`);
    assert.equal(await hud.evaluate(() => document.querySelector('#bg-image').classList.contains('on')), false, `image ${bad} not shown`);
  }
});
