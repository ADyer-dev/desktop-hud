// runs tools/check-props.mjs so the settings panel schema and project.json cannot drift
// without a failing test.
//   node --test companion/tools/check-props.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

test('check-props finds settings.js and project.json in agreement', () => {
  const r = spawnSync(process.execPath, [path.join(HERE, 'check-props.mjs')], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^ok: \d+ properties agree/);
});
