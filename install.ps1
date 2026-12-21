<#
.SYNOPSIS
  Sets up Desktop HUD: companion runtime + deps, native helper, token, and what shows the
  HUD: HudHost.exe (desktop mode, the default) or a Wallpaper Engine project. Safe to re-run
  any time (e.g. after editing the wallpaper source) - it only fills in what's missing and
  re-syncs files.

.PARAMETER NoLlm       Skip the local drafting model (llama-server + a 2.7 GB gguf); the Issues tab
                       then stays a plain form.
.PARAMETER NoStartup   Don't register the companion to start at logon.
.PARAMETER NoStart     Don't start the companion at the end if none is running.
.PARAMETER Restart     Stop and restart the running companion (ends every terminal session).
                       Without it a running companion is never touched, even after companion changes.
.PARAMETER WallpaperEngine  Show the HUD in Wallpaper Engine instead of HudHost.exe. Saved as
                       desktopHost.enabled = false in companion/config.json, so later runs keep it.
.PARAMETER WallpaperEngineDir  Override WE install dir if auto-detect fails.
.PARAMETER TerminalDir  Folder new terminals open in (default: the folder containing desktop-hud).
.PARAMETER DesktopHost  Show the HUD with HudHost.exe (desktop mode, the default). Only needed to
                       switch back from -WallpaperEngine; saved as desktopHost.enabled = true.
#>
param(
  [switch]$NoLlm,
  [switch]$NoStartup,
  [switch]$NoStart,
  [switch]$Restart,
  [switch]$WallpaperEngine,
  [string]$WallpaperEngineDir,
  [string]$TerminalDir,
  [switch]$DesktopHost
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$Root      = $PSScriptRoot
$Companion = Join-Path $Root 'companion'
$Wallpaper = Join-Path $Root 'wallpaper'
$NodeDir   = Join-Path $Companion 'runtime\node'
$Node      = Join-Path $NodeDir 'node.exe'
$NodeVer   = 'v24.21.0'

function Step($msg) { Write-Host "==> $msg" -ForegroundColor Cyan }
# shared with the Restart HUD / Start HUD shortcuts: paths, the launcher text, the shortcuts (issue #25)
. (Join-Path $Root 'scripts\hud-control.ps1')
$HudPaths = Get-HudPaths -Root $Root
# what shows the HUD: HudHost.exe ($true) or wallpaper engine ($false). decided before anything is
# downloaded or stopped, so contradicting switches fail here; saved to config.json in step 5
. (Join-Path $Root 'scripts\host-mode.ps1')
$DesktopMode = Resolve-HudDesktopMode -ConfigPath $HudPaths.Config -DesktopHost:$DesktopHost -WallpaperEngine:$WallpaperEngine
$utf8 = New-Object Text.UTF8Encoding $false  # no BOM (PS 5.1's -Encoding UTF8 adds one; node's JSON.parse rejects it)

# ---------------------------------------------------------------- 1. Node runtime (portable, no system install)
if (-not (Test-Path $Node)) {
  Step "Downloading portable Node $NodeVer"
  $zip = Join-Path $env:TEMP "node-$NodeVer.zip"
  Invoke-WebRequest "https://nodejs.org/dist/$NodeVer/node-$NodeVer-win-x64.zip" -OutFile $zip
  $tmp = Join-Path $env:TEMP "node-$NodeVer-extract"
  Expand-Archive $zip -DestinationPath $tmp -Force
  New-Item -ItemType Directory -Force (Split-Path $NodeDir) | Out-Null
  Move-Item (Join-Path $tmp "node-$NodeVer-win-x64") $NodeDir
  Remove-Item $zip, $tmp -Recurse -Force
}
$env:PATH = "$NodeDir;$env:PATH"

# ---------------------------------------------------------------- 2. local drafting model (issues tab capture box)
# llama-server from a portable llama.cpp build plus a small gguf, both gitignored. the cuda 13.x
# asset is the one that has a blackwell (rtx 50) target; the 12.x asset silently lacks it. only
# llama-server.exe and the dlls are kept, the other tools in the zip are dropped. -NoLlm skips
# all of this and the issues tab stays a plain form. nothing here touches a running companion.
$LlamaBuild = 'b11095'
$LlamaDir   = Join-Path $Companion 'runtime\llama'
$LlamaExe   = Join-Path $LlamaDir 'llama-server.exe'
$ModelDir   = Join-Path $Companion 'models'
$ModelFile  = Join-Path $ModelDir 'Qwen3.5-4B-Q4_K_M.gguf'
$ModelUrl   = 'https://huggingface.co/unsloth/Qwen3.5-4B-GGUF/resolve/main/Qwen3.5-4B-Q4_K_M.gguf'
function Get-BigFile($url, $out) {
  # curl.exe (in windows since 1803) streams to disk; Invoke-WebRequest buffers the whole file in ram
  $curl = Join-Path $env:WINDIR 'System32\curl.exe'
  if (Test-Path $curl) { & $curl -L --fail --retry 3 -o $out $url; if ($LASTEXITCODE) { throw "download failed: $url" } }
  else { Invoke-WebRequest $url -OutFile $out }
}
if (-not $NoLlm) {
  if (-not (Test-Path $LlamaExe)) {
    Step "Downloading llama.cpp $LlamaBuild (cuda 13.4 build + runtime dlls)"
    New-Item -ItemType Directory -Force $LlamaDir | Out-Null
    foreach ($name in @("llama-$LlamaBuild-bin-win-cuda-13.4-x64.zip", 'cudart-llama-bin-win-cuda-13.4-x64.zip')) {
      $zip = Join-Path $env:TEMP $name
      Get-BigFile "https://github.com/ggml-org/llama.cpp/releases/download/$LlamaBuild/$name" $zip
      Expand-Archive $zip -DestinationPath $LlamaDir -Force
      Remove-Item $zip -Force
    }
    Get-ChildItem $LlamaDir -File | Where-Object {
      ($_.Extension -eq '.exe' -and $_.Name -ne 'llama-server.exe') -or ($_.Name -like '*-impl.dll' -and $_.Name -ne 'llama-server-impl.dll') -or $_.Name -like 'LICENSE*'
    } | Remove-Item -Force
  }
  if (-not (Test-Path $ModelFile)) {
    Step 'Downloading Qwen3.5-4B Q4_K_M (2.7 GB, once)'
    New-Item -ItemType Directory -Force $ModelDir | Out-Null
    Get-BigFile $ModelUrl "$ModelFile.part"
    Move-Item "$ModelFile.part" $ModelFile -Force
  }
}

# ---------------------------------------------------------------- 2c. git-bug (issues for local-only repos)
# offline issue tracker that stores issues inside each repo's own git data; the issues tab uses
# it for repos with no github remote. pinned release, sha256 from the release's checksums.txt;
# a mismatch deletes the download and stops the install rather than run an unverified binary
$GitBugVer = 'v0.11.0'
$GitBugSha = '74fd5640768176b6a0159b8b8b9c124b8b717327a9cb4b8348b1c8332a3b2c6b'
$GitBugExe = Join-Path $Companion 'runtime\git-bug\git-bug.exe'
if (-not (Test-Path $GitBugExe)) {
  Step "Downloading git-bug $GitBugVer"
  New-Item -ItemType Directory -Force (Split-Path $GitBugExe) | Out-Null
  Get-BigFile "https://github.com/git-bug/git-bug/releases/download/$GitBugVer/git-bug_windows_amd64.exe" "$GitBugExe.part"
  $got = (Get-FileHash "$GitBugExe.part" -Algorithm SHA256).Hash.ToLower()
  if ($got -ne $GitBugSha) {
    Remove-Item "$GitBugExe.part" -Force
    throw "git-bug download failed its sha256 check (got $got). re-run install.ps1; if it fails again, check the release page"
  }
  Move-Item "$GitBugExe.part" $GitBugExe -Force
}

# ---------------------------------------------------------------- 3. running companion: keep it unless -Restart
# the companion owns every terminal session, and a session is often a claude code run mid-task.
# stopping the companion ends them all, so this script never does that on its own: only -Restart
# stops a running companion, and it says so first. everything else keeps it running:
#   - wallpaper-only edits need no restart at all (the wallpaper reloads, reconnects to the same
#     companion and replays the live sessions)
#   - companion edits (src, helper, packages, config) are synced to disk but the old process keeps
#     running; a warning lists what changed so the restart happens when the user picks the moment
#   - -NoStart only means "don't start one if none is running"
# "changed" is a fingerprint of everything the process runs from, recorded when this script
# starts it. config.json is compared as parsed json minus the calendar section (applied live).
# a companion started elsewhere (logon shortcut, start-companion.vbs) has no matching record, so
# the fallback compares file mtimes with the process start time and refreshes the record when
# nothing is newer - a stale record alone must never look like a change.
# HudHelper.exe's sources: MediaSessionPicker.cs and AudioAnalyzer.cs are the pure halves
# (unit tests: helper\tests\run-tests.ps1), AudioLoopback.cs the loopback audio capture
$HelperSources = @('HudHelper.cs', 'MediaSessionPicker.cs', 'AudioAnalyzer.cs', 'AudioLoopback.cs') | ForEach-Object { Join-Path $Companion "helper\$_" }
# HudHost.exe's sources (the desktop layer host, issue #1; HostLogic.cs is its pure, unit-tested
# half). never part of $HelperSources: that list is compiled into HudHelper.exe, and a second Main
# fails the build (CS0017)
$HostSources = @('HudHost.cs', 'HostWindow.cs', 'DesktopZOrder.cs', 'DesktopMenu.cs', 'DisplayMonitors.cs', 'PauseWatch.cs', 'HostLogic.cs') | ForEach-Object { Join-Path $Companion "helper\$_" }
$HostUdf = Join-Path $Companion 'data\webview2'  # the host's WebView2 user data folder
$hostExe = Join-Path $Companion 'helper\HudHost.exe'
# the desktop host is wanted in desktop mode, or once HudHost.exe is built (so later runs keep
# rebuilding it, and a switch to wallpaper engine stops it). otherwise nothing here downloads the
# webview2 sdk, builds HudHost, or stops it
$WantHost = [bool]($DesktopMode -or (Test-Path $hostExe))
function Get-CompanionFiles {
  $files = @(Get-ChildItem (Join-Path $Companion 'src') -Filter *.js -File | Sort-Object Name | ForEach-Object { $_.FullName })
  $files += @(Join-Path $Companion 'package-lock.json') + $HelperSources + $HostSources + @(Join-Path $Companion 'config.json')
  $files | Where-Object { Test-Path $_ }
}
function Get-CompanionStamp {
  $parts = @($NodeVer)
  foreach ($f in Get-CompanionFiles) {
    if ((Split-Path $f -Leaf) -eq 'config.json') {
      $j = Get-Content $f -Raw | ConvertFrom-Json
      $j.PSObject.Properties.Remove('calendar')
      $parts += ($j | ConvertTo-Json -Depth 6 -Compress)
    } else { $parts += (Get-FileHash $f -Algorithm SHA256).Hash }
  }
  $sha = [Security.Cryptography.SHA256]::Create()
  -join ($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($parts -join '|')) | ForEach-Object { $_.ToString('x2') })
}
# HudHost.exe exits with the companion by itself; this covers -Restart and orphans. the next host
# can open the WebView2 user data folder only once the old browser processes are gone
function Stop-DesktopHost {
  Get-Process HudHost -ErrorAction SilentlyContinue | Stop-Process -Force
  $deadline = (Get-Date).AddSeconds(5)
  while ((Get-Date) -lt $deadline) {
    $left = @(Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe'" -ErrorAction SilentlyContinue |
      Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf($HostUdf, [StringComparison]::OrdinalIgnoreCase) -ge 0 })
    if ($left.Count -eq 0) { return }
    Start-Sleep -Milliseconds 250
  }
  Write-Warning "WebView2 processes still hold $HostUdf after 5 s; the next desktop host start retries."
}
$pidFile   = Join-Path $Companion 'data\companion.pid'
$stampFile = Join-Path $Companion 'data\companion.stamp'
New-Item -ItemType Directory -Force (Split-Path $stampFile) | Out-Null  # fresh clone: config.js creates data/ only once the companion runs
New-Item -ItemType Directory -Force $HudPaths.LogDir | Out-Null  # every HUD log, rotating (companion/src/logs.js)
$running = $null
if (Test-Path $pidFile) {
  $old = Get-Content $pidFile -ErrorAction SilentlyContinue
  $p = Get-Process -Id $old -ErrorAction SilentlyContinue
  if ($p -and $p.ProcessName -eq 'node') { $running = $p }
}
if (-not $running) {
  # pid file missing or stale: whoever listens on the companion port is the companion
  $cfgFile = Join-Path $Companion 'config.json'
  $port = 17865
  if (Test-Path $cfgFile) { try { $v = (Get-Content $cfgFile -Raw | ConvertFrom-Json).port; if ($v) { $port = [int]$v } } catch {} }
  $owner = (Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort $port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1).OwningProcess
  if ($owner) { $p = Get-Process -Id $owner -ErrorAction SilentlyContinue; if ($p -and $p.ProcessName -eq 'node') { $running = $p } }
}
$changed = @()   # files newer than the running process, for the warning
$stale = $false  # running companion is not running the code on disk
if ($running) {
  $current = Get-CompanionStamp
  $recorded = if (Test-Path $stampFile) { (Get-Content $stampFile -Raw).Trim() } else { '' }
  if ($recorded -ne $current) {
    $changed = @(Get-CompanionFiles | Where-Object { (Get-Item $_).LastWriteTime -gt $running.StartTime })
    if ($changed.Count -eq 0) { [IO.File]::WriteAllText($stampFile, $current, $utf8) }  # record was just out of sync
    else { $stale = $true }
  }
}
$KeepCompanion = [bool]($running -and -not $Restart)
if ($running -and $Restart) {
  Step "Stopping companion (pid $($running.Id)) - every terminal session ends (-Restart)"
  Stop-Process -Id $running.Id -Force; Start-Sleep -Milliseconds 800
  Get-Process HudHelper -ErrorAction SilentlyContinue | Stop-Process -Force
  if ($WantHost) { Stop-DesktopHost }
} elseif ($KeepCompanion) {
  if ($stale) {
    $names = ($changed | ForEach-Object { $_.Substring($Root.Length + 1) }) -join ', '
    Write-Warning "Companion changed on disk since it started ($names). It keeps running the old version so no terminal session is lost; re-run with -Restart when that is fine."
  } else {
    Step 'Companion unchanged - leaving it running (terminal sessions kept)'
  }
} else {
  Get-Process HudHelper -ErrorAction SilentlyContinue | Stop-Process -Force  # orphaned helper from a crashed companion
  if ($WantHost) { Stop-DesktopHost }  # and an orphaned desktop host
}

# ---------------------------------------------------------------- 3b. npm deps
# after the stop in step 3: a running companion has its packages loaded and node-pty's native
# files locked, so one that keeps running keeps its packages until -Restart
$hasPackages = Test-Path (Join-Path $Companion 'node_modules\ws')
$outdated = @(& $Node (Join-Path $Companion 'tools\outdated-packages.mjs') $Companion)
if ($LASTEXITCODE -notin 0, 3) { throw 'Could not compare the installed packages with companion\package-lock.json (see the error above).' }
if ($KeepCompanion -and $hasPackages -and $outdated) {
  Write-Warning "Companion packages are out of date ($($outdated -join ', ')). They update on the next -Restart."
} elseif ($outdated) {
  Step 'Installing companion packages'
  Push-Location $Companion
  try { & (Join-Path $NodeDir 'npm.cmd') install --no-fund --no-audit; if ($LASTEXITCODE) { throw 'npm install failed' } }
  finally { Pop-Location }
}

# ---------------------------------------------------------------- 4. native helper (keyboard relay, clipboard, media keys)
$fw = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319'
$srcs = $HelperSources
$exe = Join-Path $Companion 'helper\HudHelper.exe'
$srcTime = ($srcs | ForEach-Object { (Get-Item $_).LastWriteTime } | Measure-Object -Maximum).Maximum
if ($KeepCompanion -and (Test-Path $exe) -and $srcTime -gt (Get-Item $exe).LastWriteTime) {
  Write-Warning 'The helper sources changed but the running companion holds HudHelper.exe; it compiles on the next -Restart.'
} elseif (-not (Test-Path $exe) -or $srcTime -gt (Get-Item $exe).LastWriteTime) {
  Step 'Compiling HudHelper.exe'
  $wmd = Join-Path $env:WINDIR 'System32\WinMetadata'
  & (Join-Path $fw 'csc.exe') -nologo -target:winexe -optimize "-out:$exe" -r:System.Windows.Forms.dll `
    "-r:$fw\System.Runtime.dll" "-r:$fw\System.Runtime.InteropServices.WindowsRuntime.dll" "-r:$wmd\Windows.Foundation.winmd" "-r:$wmd\Windows.Media.winmd" "-r:$wmd\Windows.Storage.winmd" $srcs
  if ($LASTEXITCODE) { throw 'helper compile failed' }
}
# LowPri.exe: marks llama-server as background work (ecoqos, low memory priority, idle gpu
# scheduling) and reports the shell's full-screen state; see companion/src/yield.js
$lpSrc = Join-Path $Companion 'helper\LowPri.cs'
$lpExe = Join-Path $Companion 'helper\LowPri.exe'
if (-not (Test-Path $lpExe) -or (Get-Item $lpSrc).LastWriteTime -gt (Get-Item $lpExe).LastWriteTime) {
  Step 'Compiling LowPri.exe'
  & (Join-Path $fw 'csc.exe') -nologo -target:exe -optimize "-out:$lpExe" $lpSrc
  if ($LASTEXITCODE) { throw 'LowPri compile failed' }
}

# ---------------------------------------------------------------- 4b. desktop layer host (HudHost.exe, issue #1)
# only when the desktop host is wanted ($WantHost, step 3): wallpaper engine mode gets no download
# and no build. first the pinned webview2 sdk (get-webview2.ps1: download, sha-256, microsoft
# signature), then every c# unit test suite; a failure in either skips this build and leaves
# HudHelper alone
$hostRunning = $false
if ($WantHost) {
  $hostRunning = [bool](Get-Process HudHost -ErrorAction SilentlyContinue)
  $helperDir = Join-Path $Companion 'helper'
  & (Join-Path $helperDir 'get-webview2.ps1')
  $hostBuild = -not $LASTEXITCODE
  if (-not $hostBuild) { Write-Warning 'The WebView2 SDK is not in place (see above); HudHost.exe is not rebuilt.' }
  if ($hostBuild) {
    & (Join-Path $helperDir 'tests\run-tests.ps1')
    if ($LASTEXITCODE) { Write-Warning 'A C# unit test suite failed (see the FAIL lines above); HudHost.exe is not rebuilt.'; $hostBuild = $false }
  }
  if ($hostBuild) {
    $hostSrcTime = ($HostSources | ForEach-Object { (Get-Item $_).LastWriteTime } | Measure-Object -Maximum).Maximum
    if ($hostRunning -and (Test-Path $hostExe) -and $hostSrcTime -gt (Get-Item $hostExe).LastWriteTime) {
      Write-Warning 'The desktop host sources changed but HudHost.exe is running; it compiles on the next -Restart.'
    } elseif (-not (Test-Path $hostExe) -or $hostSrcTime -gt (Get-Item $hostExe).LastWriteTime) {
      Step 'Compiling HudHost.exe'
      & (Join-Path $fw 'csc.exe') -nologo -target:winexe -platform:x64 -optimize "-out:$hostExe" -r:System.Windows.Forms.dll -r:System.Drawing.dll `
        "-r:$helperDir\Microsoft.Web.WebView2.Core.dll" "-r:$helperDir\Microsoft.Web.WebView2.WinForms.dll" $HostSources
      if ($LASTEXITCODE) { throw 'HudHost compile failed' }
    }
  }
}

# ---------------------------------------------------------------- 5. config + token
$cfgPath = Join-Path $Companion 'config.json'
if (Test-Path $cfgPath) { $cfg = Get-Content $cfgPath -Raw | ConvertFrom-Json } else { $cfg = [pscustomobject]@{} }
if (-not $cfg.PSObject.Properties['port'])  { $cfg | Add-Member port 17865 }
if (-not $cfg.PSObject.Properties['token'] -or -not $cfg.token) {
  Step 'Generating companion token'
  $bytes = New-Object byte[] 32
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  $cfg | Add-Member -Force token (($bytes | ForEach-Object { $_.ToString('x2') }) -join '')
}
if (-not $cfg.PSObject.Properties['calendar']) { $cfg | Add-Member calendar ([pscustomobject]@{ icsUrls = @() }) }
if (-not $cfg.PSObject.Properties['terminal']) { $cfg | Add-Member terminal ([pscustomobject]@{}) }
if ($TerminalDir) { $cfg.terminal | Add-Member -Force cwd (Resolve-Path $TerminalDir).Path }
elseif (-not $cfg.terminal.PSObject.Properties['cwd']) { $cfg.terminal | Add-Member cwd (Split-Path $Root -Parent) }
if ($DesktopHost -or $WallpaperEngine) { Set-HudDesktopMode -Config $cfg -Enabled $DesktopMode }
# only rewrite when the content changed: the companion's file mtimes are compared with its start
# time in step 3, and an identical rewrite every run would make config.json look edited forever
$cfgJson = $cfg | ConvertTo-Json -Depth 6
if (-not (Test-Path $cfgPath) -or ((Get-Content $cfgPath -Raw) -ne $cfgJson)) { [IO.File]::WriteAllText($cfgPath, $cfgJson, $utf8) }

# ---------------------------------------------------------------- 6. wallpaper assets
Step 'Vendoring xterm.js'
$vendor = Join-Path $Wallpaper 'vendor'
New-Item -ItemType Directory -Force $vendor | Out-Null
$nm = Join-Path $Companion 'node_modules\@xterm'
Copy-Item (Join-Path $nm 'xterm\lib\xterm.js'), (Join-Path $nm 'xterm\css\xterm.css'),
          (Join-Path $nm 'addon-fit\lib\addon-fit.js'), (Join-Path $nm 'addon-web-links\lib\addon-web-links.js') $vendor -Force
[IO.File]::WriteAllText((Join-Path $Wallpaper 'config.js'), "window.HUD_CONFIG = { port: $($cfg.port), token: '$($cfg.token)' };", $utf8)

# ---------------------------------------------------------------- 6b. local theme from a subscribed Workshop scene
# Art/fonts are extracted from YOUR installed copy into wallpaper/themes (gitignored,
# never uploaded). Currently: "Dark Girl | Clock | Audio Responsive | 4K".
$steamRoot = (Get-ItemProperty 'HKCU:\Software\Valve\Steam' -ErrorAction SilentlyContinue).SteamPath
$darkGirl = if ($steamRoot) { Join-Path $steamRoot 'steamapps\workshop\content\431960\3446801024' }
$themeDir = Join-Path $Wallpaper 'themes\darkgirl'
if ($darkGirl -and (Test-Path (Join-Path $darkGirl 'scene.pkg')) -and -not (Test-Path (Join-Path $themeDir 'bw.png'))) {
  Step 'Extracting Dark Girl theme from your Workshop subscription'
  & $Node (Join-Path $Companion 'tools\extract-theme.mjs') $darkGirl $themeDir `
    'bw=materials/bw_2.tex' 'colored=materials/colored_2 copiar.tex' 'earring=materials/brinco.tex' `
    'display=fonts/Anurati-Regular.otf' 'body=fonts/Quicksand-Bold.otf' 'label=fonts/workshop/3324419245/LEMONMILK-Regular.otf'
  if ($LASTEXITCODE) { Write-Warning 'Theme extraction had errors' }
}

# ---------------------------------------------------------------- 7. copy into Wallpaper Engine (only when it shows the HUD)
if (-not $WallpaperEngineDir) {
  $candidates = @()
  $steam = (Get-ItemProperty 'HKCU:\Software\Valve\Steam' -ErrorAction SilentlyContinue).SteamPath
  if ($steam) {
    $candidates += Join-Path $steam 'steamapps\common\wallpaper_engine'
    $vdf = Join-Path $steam 'steamapps\libraryfolders.vdf'
    if (Test-Path $vdf) {
      Select-String -Path $vdf -Pattern '"path"\s+"([^"]+)"' | ForEach-Object {
        $candidates += Join-Path ($_.Matches[0].Groups[1].Value -replace '\\\\', '\') 'steamapps\common\wallpaper_engine'
      }
    }
  }
  $WallpaperEngineDir = $candidates | Where-Object { Test-Path $_ } | Select-Object -First 1
}
$dest = if ($WallpaperEngineDir) { Join-Path $WallpaperEngineDir 'projects\myprojects\desktop-hud' }
# in desktop mode HudHost shows the HUD, and a second HUD in wallpaper engine would fight it over
# terminal size and key relay
if ($DesktopMode) {
  Step 'Desktop mode: skipping the Wallpaper Engine sync (install.ps1 -WallpaperEngine switches to it)'
  if ($dest -and (Test-Path $dest)) {
    Write-Warning 'Wallpaper Engine has a Desktop HUD project. If it is showing, pick another wallpaper there: two HUDs fight over the terminal size and the keyboard.'
  }
} elseif ($WallpaperEngineDir) {
  Step "Syncing wallpaper to $dest"
  robocopy $Wallpaper $dest /MIR /NFL /NDL /NJH /NJS /NP | Out-Null
  if ($LASTEXITCODE -ge 8) { throw "robocopy failed ($LASTEXITCODE)" }
} else {
  Write-Warning 'Wallpaper Engine not found. Open it and use "Open wallpaper" on wallpaper\index.html, pass -WallpaperEngineDir, or run install.ps1 -DesktopHost to go without it.'
}

# ---------------------------------------------------------------- 8. launcher + startup
$vbs = $HudPaths.Vbs
# node with no window, its stderr into data\logs\companion-stderr.log (a crash before logging starts)
[IO.File]::WriteAllText($vbs, (Get-HudLauncherVbs -Paths $HudPaths), [Text.Encoding]::ASCII)

# HUD Bash / HUD PowerShell: shells that live in the companion, so their windows can be
# dragged into the wallpaper's terminal widget and popped back out.
Step 'Creating HUD Bash / HUD PowerShell launchers'
$attach = Join-Path $Companion 'src\attach.js'
$wt = Join-Path $env:LOCALAPPDATA 'Microsoft\WindowsApps\wt.exe'
$programs = [Environment]::GetFolderPath('Programs')
$shell = New-Object -ComObject WScript.Shell
foreach ($p in @(@{ key = 'bash'; name = 'HUD Bash'; icon = 'C:\Program Files\Git\git-bash.exe' },
                 @{ key = 'powershell'; name = 'HUD PowerShell'; icon = "$env:WINDIR\System32\WindowsPowerShell\v1.0\powershell.exe" })) {
  $lnk = $shell.CreateShortcut((Join-Path $programs "$($p.name).lnk"))
  if (Test-Path $wt) { $lnk.TargetPath = $wt; $lnk.Arguments = "-w new `"$Node`" `"$attach`" --new $($p.key)" }
  else { $lnk.TargetPath = $Node; $lnk.Arguments = "`"$attach`" --new $($p.key)" }
  if (Test-Path $p.icon) { $lnk.IconLocation = "$($p.icon),0" }
  $lnk.WorkingDirectory = $Companion
  $lnk.Save()
}
# Windows Terminal profiles via the documented fragments folder.
$fragDir = Join-Path $env:LOCALAPPDATA 'Microsoft\Windows Terminal\Fragments\DesktopHUD'
New-Item -ItemType Directory -Force $fragDir | Out-Null
$fragment = @{ profiles = @(
  @{ guid = '{5b1c0c55-8a1e-4c2b-9a3e-0d7a6f1e2b01}'; name = 'HUD Bash'; commandline = "`"$Node`" `"$attach`" --new bash"; icon = 'C:\Program Files\Git\git-bash.exe'; suppressApplicationTitle = $false },
  @{ guid = '{5b1c0c55-8a1e-4c2b-9a3e-0d7a6f1e2b02}'; name = 'HUD PowerShell'; commandline = "`"$Node`" `"$attach`" --new powershell"; icon = "$env:WINDIR\System32\WindowsPowerShell\v1.0\powershell.exe"; suppressApplicationTitle = $false }
) }
[IO.File]::WriteAllText((Join-Path $fragDir 'hud.json'), ($fragment | ConvertTo-Json -Depth 5), $utf8)

# Restart HUD / Start HUD (scripts/restart-hud.ps1, start-hud.ps1), in the Start menu and on the
# desktop. Re-runs overwrite them.
Step 'Creating Restart HUD / Start HUD shortcuts'
$hudShortcuts = Get-HudShortcutSpecs -Root $Root
Set-HudShortcuts -Specs $hudShortcuts -Folders @($programs, [Environment]::GetFolderPath('Desktop'))

$startup = Join-Path ([Environment]::GetFolderPath('Startup')) 'Desktop HUD companion.lnk'
if (-not $NoStartup) {
  Step 'Registering companion to start at logon'
  $ws = New-Object -ComObject WScript.Shell
  $lnk = $ws.CreateShortcut($startup)
  $lnk.TargetPath = Join-Path $env:WINDIR 'System32\wscript.exe'
  $lnk.Arguments = "`"$vbs`""
  $lnk.WorkingDirectory = $Companion
  $lnk.Save()
}

if (-not $NoStart -and -not $KeepCompanion) {
  Step 'Starting companion'
  # record what the new process runs from; compared on the next run (see step 3)
  [IO.File]::WriteAllText($stampFile, (Get-CompanionStamp), $utf8)
  Start-Process (Join-Path $env:WINDIR 'System32\wscript.exe') "`"$vbs`""
  Start-Sleep -Seconds 2
  try {
    Invoke-WebRequest "http://127.0.0.1:$($cfg.port)/" -UseBasicParsing -TimeoutSec 3 | Out-Null
    Write-Host "Companion is up on http://127.0.0.1:$($cfg.port)" -ForegroundColor Green
  } catch {
    Write-Warning "Companion didn't answer yet - check $($HudPaths.LogDir) (companion.log, companion-stderr.log)"
  }
}

Write-Host ''
$modeName = if ($DesktopMode) { 'desktop mode' } else { 'Wallpaper Engine mode' }
if ($KeepCompanion -and $hostRunning -ne $DesktopMode) {
  Write-Warning "The running companion is not in $modeName yet. Run install.ps1 -Restart to switch (this ends every terminal session)."
}
if ($DesktopMode -and -not (Test-Path $hostExe)) {
  Write-Warning 'HudHost.exe was not built (see the warnings above), so nothing shows the HUD yet. Fix that and re-run install.ps1, or use install.ps1 -WallpaperEngine.'
} elseif ($DesktopMode) { Write-Host 'Done. Desktop mode: HudHost.exe shows the HUD on the desktopHost.monitor monitor while the companion runs.' -ForegroundColor Green }
else { Write-Host 'Done. In Wallpaper Engine: Installed tab -> "Desktop HUD" (under your projects).' -ForegroundColor Green }
Write-Host "Browser preview/dev: http://127.0.0.1:$($cfg.port)/?token=$($cfg.token)"

exit 0
