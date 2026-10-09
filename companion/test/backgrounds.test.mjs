// background folder shuffle in a real browser (issue #8): desktop mode takes the companion's
// default folder, paints a picture from it with the scene off, and a change crossfades to a
// different picture while only one next picture is preloaded
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { open } from './harness.mjs';

// a valid 1x1 png; every name serves the same bytes
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const IMAGES = ['a.png', 'b.png', 'c.png'];
const requests = [];

let hud;
before(async () => {
  hud = await open({
    query: '?host=desktop',
    state: { backgroundsFolder: 'C:/walls' },
    routes: {
      '/backgrounds/list': (url, res, req) => {
        requests.push({ path: url.pathname, urlToken: url.searchParams.get('token'), token: req.headers['x-hud-token'] });
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ images: IMAGES }));
      },
      '/backgrounds/image': (url, res, req) => {
        requests.push({ path: url.pathname, urlToken: url.searchParams.get('token'), token: req.headers['x-hud-token'], name: url.searchParams.get('name') });
        res.writeHead(200, { 'content-type': 'image/png' }).end(PNG);
      },
    },
  });
});
after(() => hud?.close());

/**
 * Reads the name of the picture in the front shuffle image.
 *
 * @returns {Promise<string|null>} the name, or null when none is in front
 */
const frontName = () => hud.evaluate(() => {
  const img = document.querySelector('#bg-shuffle img.front');
  return img && img.naturalWidth > 0 ? img.dataset.name || null : null;
});

test('desktop mode shows a picture from the default folder with the scene off', async () => {
  await hud.waitFor(() => { const img = document.querySelector('#bg-shuffle.on img.front'); return img && img.naturalWidth > 0; }, { timeout: 5000 });
  assert.equal(await hud.evaluate(() => HUD.props.background_folder), 'C:/walls');
  assert.ok(IMAGES.includes(await frontName()));
  assert.equal(await hud.evaluate(() => document.querySelector('#bg-canvas').classList.contains('on')), false);
  assert.equal(await hud.evaluate(() => document.body.classList.contains('themed')), false);
  assert.ok(requests.length > 0 && requests.every((r) => r.token === 'harness'), 'every request carries the token in its header');
  assert.ok(requests.every((r) => r.urlToken === null), 'no request carries the token in its url');
  assert.ok(await hud.evaluate(() => [...document.querySelectorAll('#bg-shuffle img[src]')].every((i) => i.src.startsWith('blob:') && !i.src.includes('token'))), 'pictures show through object urls');
});

test('the crossfade lasts 1.5 s', async () => {
  assert.equal(await hud.evaluate(() => getComputedStyle(document.querySelector('#bg-shuffle img')).transitionDuration), '1.5s');
});

test('a change shows a different picture, preloaded, and keeps one next picture loaded', async () => {
  const first = await frontName();
  const firstUrl = await hud.evaluate(() => document.querySelector('#bg-shuffle img.front').src);
  await hud.waitFor(() => document.querySelectorAll('#bg-shuffle img[src]').length === 2, { timeout: 3000 }); // the next one is preloaded
  const before = requests.length;
  await hud.evaluate(() => HUD.backgrounds.next());
  await hud.waitFor((f) => { const img = document.querySelector('#bg-shuffle img.front'); return img && img.dataset.name !== f; }, { timeout: 3000, args: [first] });
  assert.notEqual(await frontName(), first);
  // the new next picture is preloaded into the back image once the 1.5 s fade has finished.
  // chrome may answer a picture it showed earlier from its image cache without a request, so
  // the check is on the dom: the back image holds a different picture than the front one
  const shown = await frontName();
  /**
   * Reads the name in the back (not front) shuffle image.
   *
   * @returns {Promise<string|null>} the name, or null
   */
  const backName = () => hud.evaluate(() => {
    const img = document.querySelector('#bg-shuffle img:not(.front)');
    return img && img.getAttribute('src') ? img.dataset.name || null : null;
  });
  await new Promise((r) => setTimeout(r, 2000)); // fade (1.5 s) plus the preload
  const next = await backName();
  assert.ok(IMAGES.includes(next) && next !== shown, `a different next picture is preloaded (front ${shown}, back ${next})`);
  const fetched = requests.slice(before).filter((r) => r.path === '/backgrounds/image').map((r) => r.name);
  assert.ok(!fetched.includes(shown), 'the shown picture came from the preload, it was not fetched again');
  assert.ok(fetched.length <= 1, `at most the new next picture was fetched (${fetched})`);
  assert.equal(await hud.evaluate(() => document.querySelectorAll('#bg-shuffle img').length), 2, 'never more than two images');
  const stale = await hud.evaluate((u) => fetch(u).then(() => 'alive', () => 'revoked'), firstUrl);
  assert.equal(stale, 'revoked', 'the object url of the replaced picture is revoked');
  assert.deepEqual(hud.errors, []);
});
