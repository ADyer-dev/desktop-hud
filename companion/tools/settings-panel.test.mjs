// unit tests for the settings panel's schema order and recent paths (wallpaper/js/settings.js,
// issue #9). settings.js runs against a stub HUD, like tools/check-props.mjs does.
//   node --test companion/tools/settings-panel.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const JS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'wallpaper', 'js');
const HUD = { $: () => null, h: () => null, settings: { defineDefaults() {}, load() {} }, onProps() {}, input: {} };
const ctx = vm.createContext({ HUD, document: {}, performance: {} });
vm.runInContext(fs.readFileSync(path.join(JS, 'backgrounds.js'), 'utf8'), ctx);
vm.runInContext(fs.readFileSync(path.join(JS, 'settings.js'), 'utf8'), ctx);
const { SCHEMA, isVisible, pathLabel } = HUD.settingsPanel;
/**
 * Runs rememberPath and copies its answer into this realm (the vm context has its own Array).
 *
 * @param {...unknown} a - rememberPath arguments
 * @returns {string[]} the list
 */
const rememberPath = (...a) => [...HUD.settingsPanel.rememberPath(...a)];

/**
 * Lists the keys under one group heading, in panel order.
 *
 * @param {string} name - the group heading
 * @returns {string[]} the property keys up to the next heading
 */
function groupKeys(name) {
  const at = SCHEMA.findIndex((s) => s.group === name);
  if (at < 0) return [];
  const out = [];
  for (const s of SCHEMA.slice(at + 1)) { if (s.group) break; out.push(s.key); }
  return out;
}

test('the panel opens on "Look": background folder, shuffle, blur, dim, panel opacity, accent', () => {
  assert.equal(SCHEMA[0].group, 'Look');
  assert.deepEqual(groupKeys('Look'), ['background_folder', 'background_shuffle_minutes', 'background_blur', 'background_dim', 'panel_opacity', 'schemecolor']);
});

test('group names are unique and every property appears once', () => {
  const groups = SCHEMA.filter((s) => s.group).map((s) => s.group);
  assert.equal(new Set(groups).size, groups.length, groups.join());
  const keys = SCHEMA.filter((s) => s.key).map((s) => s.key);
  assert.equal(new Set(keys).size, keys.length);
});

test('rememberPath puts the newest first, drops repeats (case and slash blind) and keeps six', () => {
  assert.deepEqual(rememberPath([], ' C:/walls '), ['C:/walls']);
  assert.deepEqual(rememberPath(['C:/a', 'C:/walls'], 'c:\\WALLS'), ['c:\\WALLS', 'C:/a']);
  assert.deepEqual(rememberPath(['a', 'b'], ''), ['a', 'b'], 'an empty value is not remembered');
  const many = rememberPath(['1', '2', '3', '4', '5', '6'], '7');
  assert.deepEqual(many, ['7', '1', '2', '3', '4', '5']);
  assert.deepEqual(rememberPath(undefined, 'x'), ['x'], 'no list yet');
  assert.deepEqual(rememberPath(['ok', 5, null], 'x'), ['x', 'ok'], 'junk from the store is dropped');
});

test('pathLabel shows the last two parts of a path', () => {
  assert.equal(pathLabel('C:\\Users\\you\\Pictures\\backgrounds'), 'Pictures\\backgrounds');
  assert.equal(pathLabel('C:/walls'), 'C:/walls');
  assert.equal(pathLabel('D:\\'), 'D:\\');
});

test('a background folder greys out the theme, image and video rows, but not blur or the folder itself (#20)', () => {
  const { folderOverrides } = HUD.settingsPanel;
  const row = (k) => SCHEMA.find((s) => s.key === k);
  const folder = { use_theme: true, background_folder: 'C:/walls' };
  for (const k of ['use_theme', 'theme_colored', 'theme_glitch', 'background_image', 'background_video']) {
    assert.equal(folderOverrides(row(k), folder), true, k);
    assert.equal(folderOverrides(row(k), { use_theme: true, background_folder: '' }), false, `${k} without a folder`);
  }
  for (const k of ['background_blur', 'background_folder', 'background_dim', 'panel_opacity', 'show_clock']) assert.equal(folderOverrides(row(k), folder), false, k);
});

test('the panel wording names Wallpaper Engine only when the HUD runs in it (#20)', () => {
  const { panelText } = HUD.settingsPanel;
  for (const host of ['desktop', 'browser']) {
    const t = panelText(host);
    for (const [k, v] of Object.entries(t)) assert.doesNotMatch(v, /Wallpaper Engine/, `${host} ${k}`);
    assert.match(t.note, /saved in the companion/);
  }
  const we = panelText('we');
  assert.match(we.note, /Wallpaper Engine/);
  assert.match(we.reset, /Wallpaper Engine/);
});

test('the wallpaper widget: a show toggle in Widgets; folder and shuffle stay in Look as well as in its sheet', () => {
  assert.ok(groupKeys('Widgets').includes('show_wallpaper'));
  assert.equal(SCHEMA.find((s) => s.key === 'show_wallpaper').value, true);
  for (const k of ['background_folder', 'background_shuffle_minutes']) assert.equal(SCHEMA.find((s) => s.key === k).alsoInPanel, true, k);
});

test('the blur row shows for a background folder even with the theme on', () => {
  const blur = SCHEMA.find((s) => s.key === 'background_blur');
  assert.equal(isVisible(blur, { use_theme: true, background_folder: '' }), false);
  assert.equal(isVisible(blur, { use_theme: true, background_folder: 'C:/walls' }), true);
  assert.equal(isVisible(blur, { use_theme: false, background_folder: '' }), true);
});
