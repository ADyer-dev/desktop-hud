// glass over photos in a real browser (issues #9, #18): a folder picture marks the page as
// showing a photo, and each widget over a bright part of it as bright, so that widget's glass
// darkens and its frameless text gets a shadow. The brightness is measured in the region behind
// each widget, not over the whole picture.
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
 * Builds a 16:9 svg picture whose left half is white and right half black.
 *
 * @returns {string} the svg source
 */
const halves = () => '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="36"><rect width="32" height="36" fill="#fff"/><rect x="32" width="32" height="36" fill="#000"/></svg>';

/**
 * Opens the HUD in desktop mode with a background folder holding one picture.
 *
 * @param {string} source - the svg source of the picture
 * @returns {Promise<object>} the harness page, once the picture shows
 */
async function openWith(source) {
  const hud = await open({
    query: '?host=desktop',
    state: { backgroundsFolder: 'C:/walls' },
    routes: {
      '/backgrounds/list': (url, res) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ images: ['one.svg'] })),
      '/backgrounds/image': (url, res) => res.writeHead(200, { 'content-type': 'image/svg+xml' }).end(source),
    },
  });
  try {
    await hud.waitFor(() => document.documentElement.classList.contains('bg-photo'), { timeout: 5000 });
  } catch (e) { await hud.close(); throw e; }
  return hud;
}

/**
 * Tells whether a widget is marked as over a bright region.
 *
 * @param {object} hud - the harness page
 * @param {string} id - the window's element id
 * @returns {Promise<boolean>} true when it has bg-bright
 */
const bright = (hud, id) => hud.evaluate((i) => document.getElementById(i).classList.contains('bg-bright'), id);

test('a bright picture marks every widget bright; the dim setting can take bright away', async () => {
  const hud = await openWith(svg('#f4f1e8'));
  try {
    await hud.waitFor(() => document.querySelector('#w-terminal').classList.contains('bg-bright'));
    assert.equal(await bright(hud, 'w-todo'), true);
    assert.equal(await hud.evaluate(() => document.documentElement.classList.contains('bg-bright')), false, 'no page-wide mark');
    await hud.evaluate(() => HUD.settings.set('background_dim', 70));
    await hud.waitFor(() => !document.querySelector('#w-terminal').classList.contains('bg-bright'));
    assert.deepEqual(hud.errors, []);
  } finally { await hud.close(); }
});

test('a dark picture is a photo but no widget is bright', async () => {
  const hud = await openWith(svg('#1b2330'));
  try {
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(await hud.evaluate(() => document.querySelectorAll('.win.bg-bright').length), 0);
  } finally { await hud.close(); }
});

test('each widget measures its own region: white on the left, black on the right; a moved widget is measured again', async () => {
  const hud = await openWith(halves());
  try {
    await hud.waitFor(() => document.querySelector('#w-terminal').classList.contains('bg-bright'));
    assert.equal(await bright(hud, 'w-calendar'), true, 'left column over white');
    assert.equal(await bright(hud, 'w-todo'), false, 'right column over black');
    assert.equal(await bright(hud, 'w-notifications'), false);
    await hud.evaluate(() => { document.querySelector('#w-todo').style.left = '40px'; });
    await hud.waitFor(() => document.querySelector('#w-todo').classList.contains('bg-bright'), { timeout: 3000 });
    assert.deepEqual(hud.errors, []);
  } finally { await hud.close(); }
});
