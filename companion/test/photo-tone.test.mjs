// glass over photos in a real browser (issue #9): a folder picture marks the page as showing a
// photo, and a bright one also as bright, so the glass darkens and frameless text gets a shadow
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from './harness.mjs';

/**
 * Builds a one-colour svg picture.
 *
 * @param {string} fill - css colour
 * @returns {string} the svg source
 */
const svg = (fill) => `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="36"><rect width="64" height="36" fill="${fill}"/></svg>`;

/**
 * Opens the HUD in desktop mode with a background folder holding one picture of a colour.
 *
 * @param {string} fill - css colour of the picture
 * @returns {Promise<object>} the harness page, once the picture shows
 */
async function openWith(fill) {
  const hud = await open({
    query: '?host=desktop',
    state: { backgroundsFolder: 'C:/walls' },
    routes: {
      '/backgrounds/list': (url, res) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ images: ['one.svg'] })),
      '/backgrounds/image': (url, res) => res.writeHead(200, { 'content-type': 'image/svg+xml' }).end(svg(fill)),
    },
  });
  try {
    await hud.waitFor(() => document.documentElement.classList.contains('bg-photo'), { timeout: 5000 });
  } catch (e) { await hud.close(); throw e; }
  return hud;
}

test('a bright picture marks the page bg-photo and bg-bright; the dim setting can take bright away', async () => {
  const hud = await openWith('#f4f1e8');
  try {
    assert.equal(await hud.evaluate(() => document.documentElement.classList.contains('bg-bright')), true);
    await hud.evaluate(() => HUD.settings.set('background_dim', 70));
    await hud.waitFor(() => !document.documentElement.classList.contains('bg-bright'));
    assert.deepEqual(hud.errors, []);
  } finally { await hud.close(); }
});

test('a dark picture is a photo but not bright', async () => {
  const hud = await openWith('#1b2330');
  try {
    assert.equal(await hud.evaluate(() => document.documentElement.classList.contains('bg-bright')), false);
  } finally { await hud.close(); }
});
