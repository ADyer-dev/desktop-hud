// runs tools/check-props.mjs so the settings panel schema and project.json cannot drift
// without a failing test, and checks the pulse and decide toggles exist on both sides.
//   node --test companion/tools/check-props.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROJECT = path.resolve(HERE, '..', '..', 'wallpaper', 'project.json');

test('check-props finds settings.js and project.json in agreement', () => {
  const r = spawnSync(process.execPath, [path.join(HERE, 'check-props.mjs')], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^ok: \d+ properties agree/);
});

test('project.json has the show_pulse widget toggle, on by default', () => {
  const props = JSON.parse(fs.readFileSync(PROJECT, 'utf8')).general.properties;
  assert.deepEqual({ text: props.show_pulse?.text, type: props.show_pulse?.type, value: props.show_pulse?.value }, { text: 'Widget: pulse', type: 'bool', value: true });
});

test('project.json has the show_decide widget toggle, on by default', () => {
  const props = JSON.parse(fs.readFileSync(PROJECT, 'utf8')).general.properties;
  assert.deepEqual({ text: props.show_decide?.text, type: props.show_decide?.type, value: props.show_decide?.value }, { text: 'Widget: waiting on you', type: 'bool', value: true });
});
