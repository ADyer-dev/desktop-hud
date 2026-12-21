// unit tests for outdated-packages.mjs, and static checks on how install.ps1 uses it (the script
// stops and starts the real companion, so it is read, not run).
//   node --test companion/tools/outdated-packages.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { outdatedPackages } from './outdated-packages.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const install = fs.readFileSync(path.resolve(HERE, '..', '..', 'install.ps1'), 'utf8');

/**
 * Builds a throwaway package folder; removed when the test ends.
 *
 * @param {import('node:test').TestContext} t - the running test
 * @param {Record<string, object>} locked - package-lock.json "packages" entries
 * @param {Record<string, string>} installed - install path to installed version
 * @returns {string} the folder
 */
function fixture(t, locked, installed) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-packages-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({ packages: { '': { name: 'x' }, ...locked } }));
  for (const [p, version] of Object.entries(installed)) {
    fs.mkdirSync(path.join(dir, p), { recursive: true });
    fs.writeFileSync(path.join(dir, p, 'package.json'), JSON.stringify({ version }));
  }
  return dir;
}

test('installed versions that match the lock file are current', (t) => {
  assert.deepEqual(outdatedPackages(fixture(t, { 'node_modules/ws': { version: '8.23.0' } }, { 'node_modules/ws': '8.23.0' })), []);
});

test('another installed version is outdated', (t) => {
  assert.deepEqual(outdatedPackages(fixture(t, { 'node_modules/ws': { version: '8.23.0' } }, { 'node_modules/ws': '8.21.3' })), ['ws 8.21.3 -> 8.23.0']);
});

test('a missing package is outdated', (t) => {
  assert.deepEqual(outdatedPackages(fixture(t, { 'node_modules/ws': { version: '8.23.0' } }, {})), ['ws missing -> 8.23.0']);
});

test('a missing optional package (another platform\'s build) is fine; an old one is not', (t) => {
  const locked = { 'node_modules/@a/pty-darwin': { version: '1.0.1', optional: true } };
  assert.deepEqual(outdatedPackages(fixture(t, locked, {})), []);
  assert.deepEqual(outdatedPackages(fixture(t, locked, { 'node_modules/@a/pty-darwin': '1.0.0' })), ['@a/pty-darwin 1.0.0 -> 1.0.1']);
});

test('the command exits 0 when current and 3 with a list when outdated', (t) => {
  const tool = path.join(HERE, 'outdated-packages.mjs');
  const locked = { 'node_modules/ws': { version: '8.23.0' } };
  assert.equal(spawnSync(process.execPath, [tool, fixture(t, locked, { 'node_modules/ws': '8.23.0' })]).status, 0);
  const old = spawnSync(process.execPath, [tool, fixture(t, locked, { 'node_modules/ws': '8.21.3' })], { encoding: 'utf8' });
  assert.equal(old.status, 3);
  assert.equal(old.stdout.trim(), 'ws 8.21.3 -> 8.23.0');
});

test('install.ps1 updates packages after the companion stop and before the start', () => {
  const at = install.indexOf("'npm.cmd') install");
  assert.ok(at > install.indexOf('Stop-Process -Id $running.Id'), 'after the stop');
  assert.ok(at < install.indexOf("Step 'Starting companion'"), 'before the start');
  assert.equal(install.split("'npm.cmd') install").length, 2, 'one npm install');
});

test('install.ps1 leaves the packages of a companion it keeps running alone, and says so', () => {
  assert.match(install, /\$outdated = @\(& \$Node \(Join-Path \$Companion 'tools\\outdated-packages\.mjs'\) \$Companion\)/);
  assert.match(install, /if \(\$KeepCompanion -and \$hasPackages -and \$outdated\) \{[^}]*Write-Warning[^}]*-Restart/);
});
