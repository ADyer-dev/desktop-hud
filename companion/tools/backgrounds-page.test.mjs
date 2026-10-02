// unit tests for the background shuffle page code (wallpaper/js/backgrounds.js, issue #8): the
// pick rule, the timer that pauses with the HUD, the desktop-mode default folder, and the
// wiring in index.html, hud.css, main.js, scene.js and the settings schema. The page file is a
// plain script, so it runs in a vm context with stubs. This file lives outside wallpaper/ so
// the Wallpaper Engine sync never copies it.
//   node --test companion/tools/backgrounds-page.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const TOOLS = path.dirname(fileURLToPath(import.meta.url));
const WALLPAPER = path.resolve(TOOLS, '..', '..', 'wallpaper');
const JS = path.join(WALLPAPER, 'js');
const read = (...p) => fs.readFileSync(path.join(WALLPAPER, ...p), 'utf8');

/**
 * Loads backgrounds.js against a stub HUD.
 *
 * @param {{host?: string}} [o] - HUD.host for the stub
 * @returns {{HUD: object, bases: Array<[string, unknown]>, emit: (type: string, msg: object) => void}}
 *   the stub HUD after the script ran, every settings.setBase call, and a way to fire HUD.on listeners
 */
function loadPage({ host = 'desktop' } = {}) {
  const listeners = {};
  const bases = [];
  const HUD = {
    host,
    on: (type, fn) => { (listeners[type] = listeners[type] || []).push(fn); },
    settings: { setBase: (k, v) => bases.push([k, v]) },
  };
  vm.runInNewContext(read('js', 'backgrounds.js'), { HUD }, { filename: 'backgrounds.js' });
  const emit = (type, msg) => (listeners[type] || []).forEach((fn) => fn(msg));
  return { HUD, bases, emit };
}

/**
 * A manual clock with setTimeout/clearTimeout that only fire when advanced.
 *
 * @returns {{now: () => number, setTimeout: (fn: () => void, ms: number) => number, clearTimeout: (id: number) => void, advance: (ms: number) => Promise<void>, pending: () => number}} the clock
 */
function fakeClock() {
  let t = 0, seq = 0;
  const timers = new Map();
  return {
    now: () => t,
    setTimeout: (fn, ms) => { timers.set(++seq, { fn, at: t + ms }); return seq; },
    clearTimeout: (id) => { timers.delete(id); },
    pending: () => timers.size,
    async advance(ms) {
      const end = t + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, v]) => v.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        t = due[1].at;
        due[1].fn();
        for (let i = 0; i < 50; i++) await Promise.resolve(); // let the async tick settle
      }
      t = end;
    },
  };
}

/**
 * Builds a shuffler over a fake clock and records what it showed and preloaded.
 *
 * @param {{images?: string[], listFails?: number, broken?: string[]}} [o] - folder contents, how many
 *   list calls fail first, and names whose image fails to load
 * @returns {Promise<object>} the shuffler, the clock and the logs
 */
async function rig({ images = ['a.jpg', 'b.jpg', 'c.jpg', 'd.jpg'], listFails = 0, broken = [] } = {}) {
  const { HUD } = loadPage();
  const clock = fakeClock();
  const log = { shown: [], preloaded: [], lists: 0, cleared: 0 };
  let failsLeft = listFails;
  let seed = 0;
  const s = HUD.backgrounds.createShuffler({
    now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    random: () => { seed = (seed * 9301 + 49297) % 233280; return seed / 233280; },
    list: async () => { log.lists++; if (failsLeft > 0) { failsLeft--; throw new Error('offline'); } return [...images]; },
    show: async (name) => { if (broken.includes(name)) return false; log.shown.push(name); return true; },
    preload: (name) => { log.preloaded.push(name); },
    clear: () => { log.cleared++; },
  });
  return { s, clock, log };
}

/**
 * Lets queued promise callbacks run.
 *
 * @returns {Promise<void>} resolves after a few microtask turns
 */
async function settle() { for (let i = 0; i < 50; i++) await Promise.resolve(); }

test('pickNext: never the current image while there is another; the only image is shown again', () => {
  const { pickNext } = loadPage().HUD.backgrounds;
  for (let i = 0; i < 50; i++) assert.notEqual(pickNext(['a', 'b'], 'a', () => i / 50), 'a');
  assert.equal(pickNext(['a'], 'a', () => 0.5), 'a');
  assert.equal(pickNext([], 'a', () => 0.5), null);
  assert.equal(pickNext(['a', 'b', 'c'], null, () => 0.99), 'c');
});

test('themeOn: a background folder keeps the scene off; whitespace is no folder', () => {
  const { themeOn } = loadPage().HUD.backgrounds;
  assert.equal(themeOn({ use_theme: true, background_folder: '' }), true);
  assert.equal(themeOn({ use_theme: true, background_folder: '   ' }), true);
  assert.equal(themeOn({ use_theme: true, background_folder: 'C:/walls' }), false);
  assert.equal(themeOn({ use_theme: false, background_folder: '' }), false);
});

test('a folder shows one image at once and preloads exactly one other', async () => {
  const { s, log } = await rig();
  s.setConfig({ folder: 'C:/walls', minutes: 15 });
  await settle();
  assert.equal(log.shown.length, 1);
  assert.equal(log.preloaded.length, 1);
  assert.notEqual(log.preloaded[0], log.shown[0]);
});

test('every interval the preloaded image is shown, never the same one twice in a row', async () => {
  const { s, clock, log } = await rig();
  s.setConfig({ folder: 'C:/walls', minutes: 15 });
  await settle();
  for (let i = 0; i < 6; i++) {
    await clock.advance(15 * 60000 - 1);
    assert.equal(log.shown.length, i + 1, `nothing before the interval ends (round ${i})`);
    await clock.advance(1);
    assert.equal(log.shown.length, i + 2);
    assert.equal(log.shown.at(-1), log.preloaded.at(-2), 'shows what it preloaded');
    assert.notEqual(log.shown.at(-1), log.shown.at(-2), 'no immediate repeat');
  }
  assert.ok(log.lists >= 7, 'the folder is listed again each change, so new pictures join');
});

test('a paused HUD does not shuffle; on resume the rest of the interval runs', async () => {
  const { s, clock, log } = await rig();
  s.setConfig({ folder: 'C:/walls', minutes: 15 });
  await settle();
  await clock.advance(5 * 60000);
  s.pause();
  await clock.advance(120 * 60000);
  assert.equal(log.shown.length, 1);
  s.resume();
  await clock.advance(10 * 60000 - 1);
  assert.equal(log.shown.length, 1);
  await clock.advance(1);
  assert.equal(log.shown.length, 2);
});

test('clearing the folder clears the background and stops the timer', async () => {
  const { s, clock, log } = await rig();
  s.setConfig({ folder: 'C:/walls', minutes: 15 });
  await settle();
  s.setConfig({ folder: '', minutes: 15 });
  await settle();
  assert.equal(log.cleared, 1);
  assert.equal(clock.pending(), 0);
  await clock.advance(60 * 60000);
  assert.equal(log.shown.length, 1);
});

test('a new interval applies from now; below 1 minute counts as 1, junk as 15', async () => {
  const { s, clock, log } = await rig();
  s.setConfig({ folder: 'C:/walls', minutes: 15 });
  await settle();
  s.setConfig({ folder: 'C:/walls', minutes: 0 });
  await clock.advance(60000);
  assert.equal(log.shown.length, 2, 'clamped to 1 minute');
  assert.equal(log.lists, 2, 'an interval change does not reload the first image');
  s.setConfig({ folder: 'C:/walls', minutes: 'soon' });
  await clock.advance(14 * 60000);
  assert.equal(log.shown.length, 2);
  await clock.advance(60000);
  assert.equal(log.shown.length, 3);
});

test('an image that fails to load is skipped for another one', async () => {
  const { s, log } = await rig({ images: ['bad.jpg', 'good.jpg'], broken: ['bad.jpg'] });
  s.setConfig({ folder: 'C:/walls', minutes: 15 });
  await settle();
  assert.deepEqual(log.shown, ['good.jpg']);
});

test('a companion that cannot list the folder leaves no background and tries again next interval', async () => {
  const { s, clock, log } = await rig({ listFails: 1 });
  s.setConfig({ folder: 'C:/walls', minutes: 15 });
  await settle();
  assert.equal(log.shown.length, 0);
  await clock.advance(15 * 60000);
  assert.equal(log.shown.length, 1);
});

test('desktop mode takes the companion\'s backgrounds.folder as the setting\'s default; other hosts do not', () => {
  const desk = loadPage({ host: 'desktop' });
  desk.HUD.backgrounds.listen();
  desk.emit('state', { backgroundsFolder: ' C:/Users/me/Pictures/backgrounds ' });
  assert.deepEqual(desk.bases, [['background_folder', 'C:/Users/me/Pictures/backgrounds']]);
  desk.emit('state', {});
  assert.equal(desk.bases.length, 1, 'an old companion without the key changes nothing');
  for (const host of ['we', 'browser']) {
    const p = loadPage({ host });
    p.HUD.backgrounds.listen();
    p.emit('state', { backgroundsFolder: 'C:/x' });
    assert.deepEqual(p.bases, [], host);
  }
});

test('settings schema and project.json carry background_folder and background_shuffle_minutes', () => {
  const props = JSON.parse(read('project.json')).general.properties;
  assert.equal(props.background_folder.type, 'textinput');
  assert.equal(props.background_folder.value, '');
  assert.equal(props.background_shuffle_minutes.type, 'slider');
  assert.equal(props.background_shuffle_minutes.min, 1);
  assert.equal(props.background_shuffle_minutes.value, 15);
  const r = spawnSync(process.execPath, [path.join(TOOLS, 'check-props.mjs')], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
});

test('index.html has two stacked shuffle images under the dim layer and loads backgrounds.js before settings.js', () => {
  const html = read('index.html');
  assert.match(html, /<div id="bg-shuffle">\s*<img class="bg-shuffle-img" alt="">\s*<img class="bg-shuffle-img" alt="">\s*<\/div>/);
  assert.ok(html.indexOf('id="bg-shuffle"') < html.indexOf('id="bg-dim"'), 'under the dim layer');
  const tag = html.indexOf('<script src="js/backgrounds.js"></script>');
  assert.ok(tag > html.indexOf('<script src="js/core.js"></script>'), 'after core.js');
  assert.ok(tag >= 0 && tag < html.indexOf('<script src="js/settings.js"></script>'), 'before settings.js');
});

test('hud.css crossfades in 1.5 s and not at all under reduced motion', () => {
  const css = read('css', 'hud.css');
  assert.match(css, /#bg-shuffle img \{[^}]*transition: opacity 1\.5s/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{[^}]*#bg-shuffle img \{ transition: none; \}/);
});

test('main.js drops the custom image/video for a folder, scene.js asks themeOn, main.js starts the shuffle outside still mode', () => {
  const main = read('js', 'main.js');
  assert.match(main, /p\.use_theme === false && !HUD\.backgrounds\.hasFolder\(p\)/);
  const still = main.indexOf('if (HUD.still) return;');
  assert.ok(main.indexOf('HUD.backgrounds.start();') > still, 'after the still-mode return');
  assert.match(read('js', 'scene.js'), /HUD\.backgrounds\.themeOn\(HUD\.props\)/);
});

test('lumaOf: the mean brightness of rgba pixels, 0 for black and 1 for white', () => {
  const { HUD } = loadPage();
  assert.equal(HUD.backgrounds.lumaOf([0, 0, 0, 255, 0, 0, 0, 255]), 0);
  assert.equal(HUD.backgrounds.lumaOf([255, 255, 255, 255]), 1);
  const half = HUD.backgrounds.lumaOf([255, 255, 255, 255, 0, 0, 0, 255]);
  assert.ok(Math.abs(half - 0.5) < 1e-9, String(half));
  assert.equal(HUD.backgrounds.lumaOf([]), null, 'no pixels: unknown');
});

test('isBright: a bright picture counts unless the dim setting darkens it enough', () => {
  const { HUD } = loadPage();
  assert.equal(HUD.backgrounds.isBright(0.8, 0), true);
  assert.equal(HUD.backgrounds.isBright(0.3, 0), false);
  assert.equal(HUD.backgrounds.isBright(0.8, 60), false, '0.8 dimmed by 60 % is 0.32');
  assert.equal(HUD.backgrounds.isBright(null, 0), false, 'unknown brightness');
});

test('hud.css darkens the glass and shadows frameless text over photos', () => {
  const css = read('css', 'hud.css');
  assert.match(css, /html\.bg-photo [^{]*\.hero-day/);
  assert.match(css, /html\.bg-bright \{[^}]*--glass:/);
});
