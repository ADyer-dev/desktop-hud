// static checks on install.ps1 and stop-companion.ps1 for the desktop host (issue #1). Both
// scripts start or stop the real companion, so the tests read them instead of running them.
//   node --test companion/tools/install-script.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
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
  const gate = install.indexOf('if ($DesktopMode) {');
  assert.ok(gate >= 0 && gate < install.indexOf('elseif ($WallpaperEngineDir) {'));
  assert.ok(install.includes('skipping the Wallpaper Engine sync'));
});

/**
 * Returns the brace-delimited block that starts at the first '{' at or after `from`.
 *
 * @param {string} text - the script text
 * @param {number} from - index at or before the opening brace
 * @returns {{start: number, end: number, body: string}} the block's span and its text, braces included
 * @throws {Error} when no opening brace follows or the braces never balance
 * @example
 * blockAt(install, install.indexOf('if ($WantHost) {')).body;
 */
function blockAt(text, from) {
  const start = text.indexOf('{', from);
  if (start < 0) throw new Error(`no block at ${from}`);
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}' && --depth === 0) return { start, end: i + 1, body: text.slice(start, i + 1) };
  }
  throw new Error(`unbalanced block at ${start}`);
}

const WEBVIEW2_CALL = "& (Join-Path $helperDir 'get-webview2.ps1')";

test('-DesktopHost is a documented switch', () => {
  assert.match(install, /\.PARAMETER DesktopHost\s/);
  assert.match(/param\(([\s\S]*?)\n\)/.exec(install)[1], /\[switch\]\$DesktopHost/);
});

test('$WantHost is desktop mode or a built HudHost.exe, set before any host step', () => {
  const m = /\$WantHost = (.*)/.exec(install);
  assert.ok(m, '$WantHost exists');
  assert.match(m[1], /\$DesktopMode/);
  assert.match(m[1], /Test-Path \$hostExe/);
  assert.match(install.slice(0, m.index), /\$DesktopMode = Resolve-HudDesktopMode [^\n]*-DesktopHost:\$DesktopHost -WallpaperEngine:\$WallpaperEngine/);
  const firstCall = install.indexOf('Stop-DesktopHost', install.indexOf('function Stop-DesktopHost') + 30);
  assert.ok(m.index < firstCall, '$WantHost is set before the first Stop-DesktopHost call');
});

test('the WebView2 download and the HudHost build run only inside if ($WantHost)', () => {
  const at = install.indexOf(WEBVIEW2_CALL);
  const gate = install.lastIndexOf('if ($WantHost) {', at);
  assert.ok(gate >= 0, 'a $WantHost gate precedes the get-webview2.ps1 call');
  const block = blockAt(install, gate);
  assert.equal(install.split(WEBVIEW2_CALL).length - 1, 1, 'get-webview2.ps1 is called once');
  for (const needle of [WEBVIEW2_CALL, "'tests\\run-tests.ps1'", "Step 'Compiling HudHost.exe'", 'Get-Process HudHost']) {
    const i = install.indexOf(needle, block.start);
    assert.ok(i > block.start && i < block.end, `${needle} is inside the gate`);
  }
});

test('nothing stops or starts HudHost unless the host is wanted', () => {
  const fnAt = install.indexOf('function Stop-DesktopHost');
  const fn = blockAt(install, fnAt);
  const gate = blockAt(install, install.lastIndexOf('if ($WantHost) {', install.indexOf(WEBVIEW2_CALL)));
  const outside = install.slice(0, fnAt) + install.slice(fn.end, gate.start) + install.slice(gate.end);
  const calls = outside.split('\n').filter((l) => l.includes('Stop-DesktopHost'));
  assert.equal(calls.length, 2);
  for (const l of calls) assert.match(l, /if \(\$WantHost\) \{ Stop-DesktopHost \}/);
  assert.ok(!/Get-Process HudHost|Start-Process[^\n]*HudHost/.test(outside.replace(/^.*Stop-DesktopHost.*$/gm, '')));
});

test('scripts/tests/host-mode.test.ps1 passes', { skip: process.platform !== 'win32' && 'windows only' }, () => {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(ROOT, 'scripts', 'tests', 'host-mode.test.ps1')], { encoding: 'utf8', timeout: 120000 });
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
});

test('-WallpaperEngine is a documented switch', () => {
  assert.match(install, /\.PARAMETER WallpaperEngine\s/);
  assert.match(/param\(([\s\S]*?)\n\)/.exec(install)[1], /\[switch\]\$WallpaperEngine,/);
});

test('the mode is decided once, before anything is downloaded or stopped', () => {
  assert.equal((install.match(/\$DesktopMode =/g) || []).length, 1);
  const at = install.indexOf('$DesktopMode = Resolve-HudDesktopMode');
  assert.ok(at >= 0 && at < install.indexOf('Invoke-WebRequest'), 'before the first download');
});

test('a mode switch is saved to config.json; without one config.json keeps its value', () => {
  const save = install.indexOf('if ($DesktopHost -or $WallpaperEngine) { Set-HudDesktopMode -Config $cfg -Enabled $DesktopMode }');
  assert.ok(save >= 0 && save < install.indexOf('$cfgJson ='), 'set before the write');
});

test('a mode the running companion does not show yet is reported with the -Restart command', () => {
  assert.match(install, /if \(\$KeepCompanion -and \$hostRunning -ne \$DesktopMode\) \{[^}]*Write-Warning[^}]*-Restart/);
});

test('desktop mode without a built HudHost.exe is reported, not called done', () => {
  assert.match(install, /if \(\$DesktopMode -and -not \(Test-Path \$hostExe\)\) \{[^}]*Write-Warning/);
});

test('the guide sets up desktop mode first and names both mode switches', () => {
  const readme = fs.readFileSync(path.join(ROOT, 'docs', 'guide.md'), 'utf8');
  assert.match(readme, /install\.ps1 -DesktopHost/);
  assert.match(readme, /install\.ps1 -WallpaperEngine/);
  const desktop = readme.indexOf('### Desktop mode');
  assert.ok(desktop >= 0 && desktop < readme.indexOf('### Wallpaper Engine mode'), 'desktop mode comes first');
});

// git-bug backs the issues tab for local-only repos: a pinned release, hash-checked before use
const GIT_BUG_VER = 'v0.11.0';
const GIT_BUG_SHA = '74fd5640768176b6a0159b8b8b9c124b8b717327a9cb4b8348b1c8332a3b2c6b';

test('git-bug is pinned to a release and its windows exe sha256', () => {
  /**
   * Escapes every regex special character, backslash included, so a value matches literally.
   *
   * @param {string} v - the text to match
   * @returns {string} the escaped pattern source
   */
  const literal = (v) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  assert.match(install, new RegExp(`\\$GitBugVer\\s*=\\s*'${literal(GIT_BUG_VER)}'`));
  assert.match(install, new RegExp(`\\$GitBugSha\\s*=\\s*'${GIT_BUG_SHA}'`));
  assert.ok(install.includes('https://github.com/git-bug/git-bug/releases/download/$GitBugVer/git-bug_windows_amd64.exe'));
});

test('git-bug lands in the gitignored runtime folder', () => {
  assert.match(install, /\$GitBugExe\s*=\s*Join-Path \$Companion 'runtime\\git-bug\\git-bug\.exe'/);
});

test('git-bug is downloaded to a .part file, hash-checked, and only then moved into place', () => {
  const at = install.indexOf('if (-not (Test-Path $GitBugExe)) {');
  assert.ok(at >= 0, 'the download is skipped when git-bug is already installed');
  const block = blockAt(install, at).body;
  const download = block.indexOf('Get-BigFile');
  const hash = block.indexOf('Get-FileHash');
  const move = block.indexOf('Move-Item');
  assert.ok(download >= 0 && hash > download && move > hash, 'download, then hash, then move');
  assert.match(block, /-ne \$GitBugSha/);
  assert.match(block, /Remove-Item[^\n]*\.part/);
  assert.match(block, /throw/);
});

test('stop-companion.ps1 stops HudHost too', () => {
  assert.match(stop, /Get-Process HudHost -ErrorAction SilentlyContinue \| Stop-Process -Force/);
});
