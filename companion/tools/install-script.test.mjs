// static checks on install.ps1 and stop-companion.ps1 for the desktop host (issue #1). Both
// scripts start or stop the real companion, so the tests read them instead of running them.
//   node --test companion/tools/install-script.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const install = fs.readFileSync(path.join(ROOT, 'install.ps1'), 'utf8');
const stop = fs.readFileSync(path.join(ROOT, 'stop-companion.ps1'), 'utf8');
const HOST_FILES = ['HudHost.cs', 'HostWindow.cs', 'DesktopZOrder.cs', 'DesktopMenu.cs', 'DisplayMonitors.cs', 'PauseWatch.cs', 'HostLogic.cs'];

test('install.ps1 has no vertical-tab byte (the old LowPri compile path)', () => {
  assert.ok(!install.includes('\v'));
});

test('$fw is set once, above the HudHelper branch, and used for LowPri and HudHost', () => {
  assert.equal((install.match(/\$fw\s*=/g) || []).length, 1);
  assert.ok(install.indexOf('$fw =') < install.indexOf("Step 'Compiling HudHelper.exe'"));
  assert.match(install, /& \(Join-Path \$fw 'csc\.exe'\) -nologo -target:exe -optimize "-out:\$lpExe"/);
  assert.match(install, /& \(Join-Path \$fw 'csc\.exe'\) -nologo -target:winexe -platform:x64 -optimize "-out:\$hostExe"/);
});

test('$HostSources lists the seven host files, never joins $HelperSources, and counts for the stamp', () => {
  const host = /\$HostSources = @\(([^)]*)\)/.exec(install);
  assert.ok(host, '$HostSources exists');
  for (const f of HOST_FILES) assert.ok(host[1].includes(`'${f}'`), f);
  const helper = /\$HelperSources = @\(([^)]*)\)/.exec(install)[1];
  for (const f of HOST_FILES) assert.ok(!helper.includes(f), `${f} not in $HelperSources`);
  assert.match(install, /\$HelperSources \+ \$HostSources/);
});

test('HudHost is stopped wherever HudHelper is, then its WebView2 processes are awaited', () => {
  assert.equal((install.match(/Stop-DesktopHost/g) || []).length, 3); // the function and two calls
  assert.match(install, /function Stop-DesktopHost \{[\s\S]*Get-Process HudHost[\s\S]*msedgewebview2\.exe[\s\S]*\$HostUdf/);
});

test('the SDK fetch and the C# suites run before the HudHost compile, and a failure skips it', () => {
  const compile = install.indexOf("Step 'Compiling HudHost.exe'");
  assert.ok(install.indexOf('get-webview2.ps1') < compile);
  assert.ok(install.indexOf('run-tests.ps1') < compile);
  assert.match(install, /if \(\$hostBuild\) \{/);
  assert.match(install, /Get-Process HudHost[^\n]*\n[\s\S]*\$hostSrcTime -gt/);
});

test('desktop mode skips the Wallpaper Engine sync and says why', () => {
  assert.match(install, /\$DesktopMode = .*desktopHost/);
  const gate = install.indexOf('if ($DesktopMode) {');
  assert.ok(gate >= 0 && gate < install.indexOf('elseif ($WallpaperEngineDir) {'));
  assert.ok(install.includes('skipping the Wallpaper Engine sync'));
});

test('stop-companion.ps1 stops HudHost too', () => {
  assert.match(stop, /Get-Process HudHost -ErrorAction SilentlyContinue \| Stop-Process -Force/);
});
