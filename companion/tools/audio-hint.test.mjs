// unit tests for audioHintKind (wallpaper/js/settings.js): which audio hint the settings panel
// shows. settings.js runs against a stub HUD, like tools/check-props.mjs does.
//   node --test companion/tools/audio-hint.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const SETTINGS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'wallpaper', 'js', 'settings.js');
const HUD = { $: () => null, h: () => null, settings: { defineDefaults() {}, load() {} }, onProps() {}, input: {} };
const ctx = vm.createContext({ HUD, document: {}, performance: {} });
// settings.js asks backgrounds.js whether the theme paints (a background folder turns it off)
vm.runInContext(fs.readFileSync(path.join(path.dirname(SETTINGS), 'backgrounds.js'), 'utf8'), ctx);
vm.runInContext(fs.readFileSync(SETTINGS, 'utf8'), ctx);
const { audioHintKind } = HUD.settingsPanel;
const ON = { use_theme: true, theme_audio: true };

test('a plain browser never shows the hint', () => {
  assert.equal(audioHintKind({ host: 'browser', props: ON, lastAt: 0, lastLoudAt: 0, playing: true, now: 60000 }), null);
});

test('no samples for more than 3 s: the none hint, in WE and in desktop mode', () => {
  for (const host of ['we', 'desktop']) {
    assert.equal(audioHintKind({ host, props: ON, lastAt: 0, lastLoudAt: 0, playing: false, now: 3001 }), 'none', host);
    assert.equal(audioHintKind({ host, props: ON, lastAt: 0, lastLoudAt: 0, playing: false, now: 3000 }), null, host);
  }
});

test('a track playing with nothing loud for more than 8 s: the flat hint', () => {
  assert.equal(audioHintKind({ host: 'desktop', props: ON, lastAt: 9900, lastLoudAt: 1000, playing: true, now: 10000 }), 'flat');
  assert.equal(audioHintKind({ host: 'desktop', props: ON, lastAt: 9900, lastLoudAt: 1000, playing: false, now: 10000 }), null);
  assert.equal(audioHintKind({ host: 'desktop', props: ON, lastAt: 9900, lastLoudAt: 2000, playing: true, now: 10000 }), null);
});

test('theme off or sound response off: no hint', () => {
  assert.equal(audioHintKind({ host: 'we', props: { ...ON, use_theme: false }, lastAt: 0, lastLoudAt: 0, playing: false, now: 60000 }), null);
  assert.equal(audioHintKind({ host: 'we', props: { ...ON, theme_audio: false }, lastAt: 0, lastLoudAt: 0, playing: false, now: 60000 }), null);
});

test('a background folder keeps the theme off, so no audio hint either', () => {
  assert.equal(audioHintKind({ host: 'desktop', props: { ...ON, background_folder: 'C:/walls' }, lastAt: 0, lastLoudAt: 0, playing: false, now: 60000 }), null);
});

test('desktop mode has its own hint text that names audio.loopback in companion/config.json', () => {
  const src = fs.readFileSync(SETTINGS, 'utf8');
  assert.match(src, /DESKTOP_HINTS/);
  assert.ok(src.includes('"audio": { "loopback": true }'));
  assert.ok(src.includes('companion/config.json'));
  assert.ok(!src.includes('HUD.inWallpaperEngine() && p.use_theme'), 'the hint no longer depends on inWallpaperEngine');
});
