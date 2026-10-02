// Restart HUD / Start HUD / Restart airhub and the one logs folder (issue #25). Runs the
// PowerShell self-tests (they start and stop nothing) and reads install.ps1 instead of running it.
//   node --test companion/tools/hud-scripts.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const install = fs.readFileSync(path.join(ROOT, 'install.ps1'), 'utf8');
const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');

test('scripts/tests/hud-control.test.ps1 passes', { skip: process.platform !== 'win32' && 'windows only' }, () => {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(ROOT, 'scripts', 'tests', 'hud-control.test.ps1')], { encoding: 'utf8', timeout: 120000 });
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
});

test('install.ps1 loads scripts/hud-control.ps1', () => {
  assert.match(install, /\. \(Join-Path \$Root 'scripts\\hud-control\.ps1'\)/);
});

test('install.ps1 writes start-companion.vbs from Get-HudLauncherVbs (stderr into data\\logs)', () => {
  assert.match(install, /Get-HudLauncherVbs -Paths \$HudPaths/);
  assert.ok(!install.includes('sh.Run """$Node"" src\\server.js", 0, False'), 'the old inline launcher is gone');
});

test('install.ps1 creates Restart HUD / Start HUD / Restart airhub in the Start menu and on the desktop', () => {
  assert.match(install, /Get-HudShortcutSpecs -Root \$Root -AirhubScript \$AirhubRestart/);
  assert.match(install, /\$AirhubRestart = Join-Path \(Split-Path \$Root -Parent\) 'polyframe\\airhub\\server\\restart-server\.ps1'/);
  assert.match(install, /Set-HudShortcuts -Specs \$hudShortcuts -Folders @\(\$programs, \[Environment\]::GetFolderPath\('Desktop'\)\)/);
});

test('install.ps1 creates data\\logs and points at it, never at data\\companion.log', () => {
  assert.match(install, /New-Item -ItemType Directory -Force \$HudPaths\.LogDir/);
  assert.ok(!/data\\companion\.log/.test(install));
});

test('README has a "Logs and restarting" section naming the folder and the shortcuts', () => {
  const at = readme.indexOf('## Logs and restarting');
  assert.ok(at >= 0, 'section exists');
  const section = readme.slice(at, readme.indexOf('\n## ', at + 5) > 0 ? readme.indexOf('\n## ', at + 5) : undefined);
  for (const s of ['companion/data/logs', 'Restart HUD', 'Start HUD', 'Restart airhub', 'companion-stderr.log', 'hudhost.log', 'llama-server.log']) {
    assert.ok(section.includes(s), s);
  }
  assert.ok(!readme.includes('companion/data/companion.log'), 'no stale log path');
});
