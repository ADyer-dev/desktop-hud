// the wallpaper controller widget in a real browser (issue #12): it names the picture on screen,
// steps back and forward, holds the shuffle, marks favourites and hides pictures from the rotation
// (saved in the companion store by file name), answers Ctrl+Alt+Right from anywhere on the desktop,
// and owns a settings sheet with the folder and the interval. Also the desktop-mode settings
// wording, the greyed theme rows and the folder error (issue #20).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { open } from './harness.mjs';

// a valid 1x1 png; every name serves the same bytes
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const IMAGES = ['a.png', 'b.png', 'c.png', 'd.png'];

/**
 * Builds the companion's background routes over a list of pictures.
 *
 * @param {string[]} images - the folder's file names
 * @returns {Record<string, (url: URL, res: import('node:http').ServerResponse) => void>} the routes
 */
const routes = (images) => ({
  '/backgrounds/list': (url, res) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ images })),
  '/backgrounds/image': (url, res) => res.writeHead(200, { 'content-type': 'image/png' }).end(PNG),
});

let hud;
before(async () => {
  hud = await open({ query: '?host=desktop', state: { backgroundsFolder: 'C:/walls', wallpaper: {} }, routes: routes(IMAGES) });
  await hud.waitFor(() => !!HUD.backgrounds.current(), { timeout: 5000 });
});
after(() => hud?.close());
beforeEach(() => hud.evaluate(() => { HUD.widgets.closeSheet(); HUD.settingsPanel.close(); HUD.toast.clear(); HUD.input.blur(); }));

/**
 * Reads the file name the widget shows.
 *
 * @returns {Promise<string>} the text of #wp-name
 */
const shownName = () => hud.evaluate(() => document.querySelector('#wp-name').textContent);

/**
 * Waits until the picture on screen is no longer a given one.
 *
 * @param {string} name - the name it must leave
 * @returns {Promise<string>} the new name
 */
const changedFrom = (name) => hud.waitFor((n) => { const c = HUD.backgrounds.current(); return c && c !== n ? c : null; }, { timeout: 4000, args: [name] });

/**
 * Returns the newest wallpaper record the page saved to the companion store.
 *
 * @returns {Record<string, unknown>|undefined} the saved value
 */
const saved = () => hud.sent.filter((m) => m.t === 'store.set' && m.key === 'wallpaper').at(-1)?.value;

test('the widget is registered, minimizable, and shows the picture on screen by file name and the count', async () => {
  const d = await hud.evaluate(() => { const w = HUD.widgets.get('wallpaper'); return w && { title: w.title, icon: !!w.icon }; });
  assert.deepEqual(d, { title: 'Wallpaper', icon: true });
  const cur = await hud.evaluate(() => HUD.backgrounds.current());
  assert.ok(IMAGES.includes(cur));
  await hud.waitFor((c) => document.querySelector('#wp-name').textContent === c, { args: [cur] });
  assert.equal(await hud.evaluate(() => document.querySelector('#wp-count').textContent), '4');
  assert.equal(await hud.evaluate(() => !!document.querySelector('#w-wallpaper .win-min')), true, 'a minimize button in its bar');
  assert.equal(await hud.evaluate(() => getComputedStyle(document.querySelector('#w-wallpaper')).display), 'flex');
});

test('next shows another picture; previous goes back to the one before', async () => {
  const first = await hud.evaluate(() => HUD.backgrounds.current());
  await hud.click('#w-wallpaper [data-wp=next]');
  const second = await changedFrom(first);
  await hud.waitFor((n) => document.querySelector('#wp-name').textContent === n, { args: [second] });
  await hud.click('#w-wallpaper [data-wp=prev]');
  assert.equal(await changedFrom(second), first);
});

test('pause holds the shuffle and is saved; a second click resumes it', async () => {
  await hud.click('#w-wallpaper [data-wp=pause]');
  assert.equal(await hud.evaluate(() => HUD.backgrounds.isHeld()), true);
  assert.equal(await hud.evaluate(() => document.querySelector('#w-wallpaper [data-wp=pause]').getAttribute('aria-pressed')), 'true');
  assert.match(await hud.evaluate(() => document.querySelector('#w-wallpaper [data-wp=pause]').title), /Resume/);
  assert.equal(saved().paused, true);
  await hud.click('#w-wallpaper [data-wp=pause]');
  assert.equal(await hud.evaluate(() => HUD.backgrounds.isHeld()), false);
  assert.equal(saved().paused, false);
});

test('favourite marks the picture on screen and saves it by file name; a second click unmarks it', async () => {
  const cur = await hud.evaluate(() => HUD.backgrounds.current());
  await hud.click('#w-wallpaper [data-wp=fav]');
  assert.equal(saved().favorites[cur], true);
  assert.equal(await hud.evaluate(() => document.querySelector('#w-wallpaper [data-wp=fav]').getAttribute('aria-pressed')), 'true');
  await hud.click('#w-wallpaper [data-wp=fav]');
  assert.equal(cur in saved().favorites, false);
});

test('hide takes the picture out of the rotation, moves on, and Undo brings it back', async () => {
  const cur = await hud.evaluate(() => HUD.backgrounds.current());
  await hud.click('#w-wallpaper [data-wp=hide]');
  assert.equal(saved().hidden[cur], true);
  const next = await changedFrom(cur);
  assert.notEqual(next, cur);
  assert.match(await hud.evaluate(() => document.querySelector('#toasts .toast-text').textContent), new RegExp(`${cur.replace('.', '\\.')} hidden`));
  assert.equal(await hud.evaluate(() => document.querySelector('#wp-count').textContent), '3');
  await hud.click('#toasts .toast-undo');
  assert.equal(cur in saved().hidden, false);
  assert.equal(await changedFrom(next), cur, 'Undo shows it again');
});

test('Ctrl+Alt+Right changes the picture: as a hot key the helper relays, and as a browser key', async () => {
  const a = await hud.evaluate(() => HUD.backgrounds.current());
  await hud.push({ t: 'key', vk: 39, ch: '', shift: false, ctrl: true, alt: true, hot: true });
  const b = await changedFrom(a);
  await hud.evaluate(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', ctrlKey: true, altKey: true, bubbles: true, cancelable: true })));
  await changedFrom(b);
});

test('a relayed Ctrl+Alt+Right goes to the widget that has the keyboard (the terminal tab switch)', async () => {
  const got = await hud.evaluate(() => {
    window.__keys = [];
    const el = document.createElement('div');
    document.body.append(el);
    const t = HUD.input.register({ el, onKey: (k) => window.__keys.push(k.vk) });
    HUD.input.focus(t);
    return HUD.backgrounds.current();
  });
  await hud.push({ t: 'key', vk: 39, ch: '', shift: false, ctrl: true, alt: true });
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(await hud.evaluate(() => window.__keys), [39]);
  assert.equal(await hud.evaluate(() => HUD.backgrounds.current()), got);
});

test('its sheet holds the folder and the interval; the global panel keeps them too, greys the theme rows and names no Wallpaper Engine', async () => {
  await hud.rightClick('#w-wallpaper .win-body');
  await hud.click('#widget-menu [data-action=settings]');
  const sheet = await hud.evaluate(() => ({
    rows: [...document.querySelectorAll('#widget-sheet .settings-row')].map((r) => r.dataset.key),
    state: document.querySelector('#widget-sheet .sheet-status').dataset.state,
    text: document.querySelector('#widget-sheet .sheet-status-text').textContent,
  }));
  assert.deepEqual(sheet.rows, ['background_folder', 'background_shuffle_minutes']);
  assert.equal(sheet.state, 'ok');
  assert.match(sheet.text, /3 pictures|4 pictures/);
  await hud.evaluate(() => HUD.settingsPanel.open());
  const panel = await hud.evaluate(() => ({
    folder: !!document.querySelector('#settings .settings-row[data-key=background_folder]'),
    minutes: !!document.querySelector('#settings .settings-row[data-key=background_shuffle_minutes]'),
    theme: document.querySelector('#settings .settings-row[data-key=use_theme]').classList.contains('inactive'),
    themeInput: document.querySelector('#settings .settings-row[data-key=use_theme] input').disabled,
    blur: document.querySelector('#settings .settings-row[data-key=background_blur]').classList.contains('inactive'),
    note: document.querySelector('#settings .settings-folder-note').classList.contains('hidden'),
    words: document.querySelector('#settings .settings-note').textContent + document.querySelector('#settings .settings-reset').title,
    sheetBtn: !!document.querySelector('#settings .settings-row[data-key=show_wallpaper] .settings-sheet-btn'),
  }));
  assert.deepEqual(panel, { folder: true, minutes: true, theme: true, themeInput: true, blur: false, note: false, words: panel.words, sheetBtn: true });
  assert.doesNotMatch(panel.words, /Wallpaper Engine/);
});

test('no errors in the page', () => {
  assert.deepEqual(hud.errors, []);
});

test('hidden pictures saved in the store never show', async () => {
  const other = await open({ query: '?host=desktop', state: { backgroundsFolder: 'C:/walls', wallpaper: { hidden: { 'a.png': true, 'b.png': true, 'c.png': true } } }, routes: routes(IMAGES) });
  try {
    await other.waitFor(() => HUD.backgrounds.current() === 'd.png', { timeout: 5000 });
    await other.evaluate(() => HUD.backgrounds.next());
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(await other.evaluate(() => HUD.backgrounds.current()), 'd.png');
    assert.equal(await other.evaluate(() => document.querySelector('#wp-count').textContent), '1');
  } finally { await other.close(); }
});

test('without a folder the widget stays out of sight; a bad folder shows the companion\'s error under the folder box', async () => {
  const error = 'the background folder does not exist or is not a folder: check the path in Settings → Background folder';
  const other = await open({
    routes: {
      '/backgrounds/list': (url, res) => res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error })),
    },
  });
  try {
    assert.equal(await other.evaluate(() => getComputedStyle(document.querySelector('#w-wallpaper')).display), 'none');
    await other.evaluate(() => { HUD.settings.set('background_folder', 'C:/nope'); HUD.settingsPanel.open(); });
    await other.waitFor(() => { const e = document.querySelector('#settings .settings-error[data-for=background_folder]'); return e && !e.classList.contains('hidden'); }, { timeout: 3000 });
    assert.equal(await other.evaluate(() => document.querySelector('#settings .settings-error[data-for=background_folder]').textContent), error);
    await other.evaluate(() => HUD.widgets.openSheet('wallpaper'));
    assert.equal(await other.evaluate(() => document.querySelector('#widget-sheet .sheet-status').dataset.state), 'warn');
    assert.equal(await other.evaluate(() => document.querySelector('#widget-sheet .settings-error[data-for=background_folder]').textContent), error);
    await other.evaluate(() => HUD.settings.set('background_folder', ''));
    await other.waitFor(() => document.querySelector('#widget-sheet .settings-error[data-for=background_folder]').classList.contains('hidden'), { timeout: 3000 });
    assert.deepEqual(other.errors.filter((e) => !/backgrounds:/.test(e)), []);
  } finally { await other.close(); }
});
