// Checks that the settings panel's schema (wallpaper/js/settings.js) and Wallpaper Engine's
// property list (wallpaper/project.json) describe the same properties: keys, labels, types,
// ranges, options, defaults and show-when conditions. Exit 1 with a list of differences.
//
//   node tools/check-props.mjs
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const WALLPAPER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'wallpaper');
const project = JSON.parse(fs.readFileSync(path.join(WALLPAPER, 'project.json'), 'utf8')).general.properties;

// run settings.js against a stub hud: the module only needs the settings plumbing at load time
const HUD = { $: () => null, h: () => null, settings: { defineDefaults() {}, load() {} }, onProps() {}, input: {} };
vm.runInNewContext(fs.readFileSync(path.join(WALLPAPER, 'js', 'settings.js'), 'utf8'), { HUD, document: {}, performance: {} });
const schema = HUD.settingsPanel.SCHEMA.filter((s) => s.key);

const diffs = [];
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
for (const s of schema) {
  const p = project[s.key];
  if (!p) { diffs.push(`${s.key}: in settings.js, not in project.json`); continue; }
  const want = { text: p.text, type: p.type, value: p.value, min: p.min, max: p.max, options: p.options, fileType: p.fileType };
  const got = { text: s.text, type: s.type, value: s.value, min: s.min, max: s.max, options: s.options, fileType: s.fileType };
  for (const k of Object.keys(want)) if (!same(want[k], got[k])) diffs.push(`${s.key}.${k}: project.json ${JSON.stringify(want[k])}, settings.js ${JSON.stringify(got[k])}`);
  const cond = p.condition ? /^(\w+)\.value == (true|false)$/.exec(p.condition) : null;
  const when = cond ? [cond[1], cond[2] === 'true'] : undefined;
  if (p.condition && !cond) diffs.push(`${s.key}: condition "${p.condition}" is not of the form key.value == bool`);
  else if (!same(when, s.when)) diffs.push(`${s.key}.when: project.json ${JSON.stringify(when)}, settings.js ${JSON.stringify(s.when)}`);
}
for (const k of Object.keys(project)) if (!schema.some((s) => s.key === k)) diffs.push(`${k}: in project.json, not in settings.js`);

if (diffs.length) { console.error(diffs.join('\n')); process.exit(1); }
console.log(`ok: ${schema.length} properties agree`);
