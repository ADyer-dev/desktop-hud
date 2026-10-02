<#
  Self-tests for scripts/hud-control.ps1 (issue #25): the pure decisions behind Restart HUD,
  Start HUD and the install shortcuts. No process is started or stopped and no shortcut is
  written; files go to a throwaway folder in %TEMP%. Exit 0 = all passed.
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts/tests/hud-control.test.ps1
#>
$ErrorActionPreference = 'Stop'
. (Join-Path (Split-Path -Parent $PSScriptRoot) 'hud-control.ps1')
$work = Join-Path $env:TEMP ('hud-control-test-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force $work | Out-Null
$failed = 0

function Check([string]$name, [bool]$ok) {
  if ($ok) { Write-Host "ok   $name" } else { Write-Host "FAIL $name"; $script:failed++ }
}

function Proc([string]$name, [int]$id, [string]$exe, [string]$cmd) {
  [pscustomobject]@{ Name = $name; ProcessId = $id; ExecutablePath = $exe; CommandLine = $cmd }
}

try {
  # ------------------------------------------------------------ Get-HudPaths
  $p = Get-HudPaths -Root 'C:\hud'
  Check 'paths: companion folder' ($p.Companion -eq 'C:\hud\companion')
  Check 'paths: one logs folder under companion\data' ($p.LogDir -eq 'C:\hud\companion\data\logs')
  Check 'paths: companion log in the logs folder' ($p.CompanionLog -eq 'C:\hud\companion\data\logs\companion.log')
  Check 'paths: stderr capture in the logs folder' ($p.StderrLog -eq 'C:\hud\companion\data\logs\companion-stderr.log')
  Check 'paths: launcher vbs at the root' ($p.Vbs -eq 'C:\hud\start-companion.vbs')
  Check 'paths: portable node' ($p.Node -eq 'C:\hud\companion\runtime\node\node.exe')

  # ------------------------------------------------------------ Get-HudPort
  Check 'port: 17865 when config.json is missing' ((Get-HudPort -ConfigPath (Join-Path $work 'none.json')) -eq 17865)
  $cfg = Join-Path $work 'config.json'
  [IO.File]::WriteAllText($cfg, '{"port": 18000, "token": "secret-value"}')
  Check 'port: read from config.json' ((Get-HudPort -ConfigPath $cfg) -eq 18000)
  [IO.File]::WriteAllText($cfg, '{ not json')
  Check 'port: 17865 when config.json does not parse' ((Get-HudPort -ConfigPath $cfg) -eq 17865)

  # ------------------------------------------------------------ Select-HudLeftovers
  $c = 'C:\hud\companion'
  $procs = @(
    (Proc 'msedgewebview2.exe' 90 'C:\EdgeWebView\msedgewebview2.exe' '--user-data-dir="C:\hud\companion\data\webview2\EBWebView" --type=renderer'),
    (Proc 'msedgewebview2.exe' 91 'C:\EdgeWebView\msedgewebview2.exe' '--user-data-dir="C:\Users\x\AppData\Teams"'),
    (Proc 'llama-server.exe' 80 'C:\hud\companion\runtime\llama\llama-server.exe' 'llama-server.exe -m x.gguf'),
    (Proc 'llama-server.exe' 81 'D:\models\llama\llama-server.exe' 'llama-server.exe --port 8081'),
    (Proc 'llama-server.exe' 82 $null $null),
    (Proc 'whisper-server.exe' 70 'C:\hud\companion\runtime\whisper\whisper-server.exe' ''),
    (Proc 'HudHelper.exe' 60 'C:\hud\companion\helper\HudHelper.exe' ''),
    (Proc 'HudHost.exe' 50 'C:\hud\companion\helper\HudHost.exe' ''),
    (Proc 'HudHost.exe' 51 'C:\other\companion\helper\HudHost.exe' ''),
    (Proc 'HudHost.exe' 52 $null $null),
    (Proc 'node.exe' 40 'C:\hud\companion\runtime\node\node.exe' '"C:\hud\companion\runtime\node\node.exe" src\server.js'),
    (Proc 'node.exe' 41 'C:\hud\companion\runtime\node\node.exe' '"C:\hud\companion\runtime\node\node.exe" "C:\hud\companion\src\attach.js" --new bash'),
    (Proc 'node.exe' 42 'C:\Program Files\nodejs\node.exe' 'node C:\dev\polyframe\airhub\server\server.mjs'),
    (Proc 'node.exe' 43 'C:\hud\companion2\runtime\node\node.exe' 'node.exe src\server.js'),
    (Proc 'chrome.exe' 44 'C:\chrome\chrome.exe' 'chrome.exe')
  )
  $sel = @(Select-HudLeftovers -Processes $procs -CompanionDir $c -CompanionPid 0)
  $ids = @($sel | ForEach-Object { $_.Id })
  Check 'leftovers: the companion node is stopped first' ($ids[0] -eq 40)
  Check 'leftovers: HudHost and HudHelper from this checkout' (($ids -contains 50) -and ($ids -contains 60))
  Check 'leftovers: a HudHost whose path is unreadable counts (the name is the HUD''s own)' ($ids -contains 52)
  Check 'leftovers: a HudHost from another checkout is left alone' (-not ($ids -contains 51))
  Check 'leftovers: llama-server and whisper-server from companion\runtime' (($ids -contains 80) -and ($ids -contains 70))
  Check 'leftovers: another llama-server (local models, port 8081) is left alone' (-not ($ids -contains 81))
  Check 'leftovers: a llama-server with an unreadable path is left alone' (-not ($ids -contains 82))
  Check 'leftovers: the host''s WebView2 processes, not other WebView2 apps' (($ids -contains 90) -and -not ($ids -contains 91))
  Check 'leftovers: HUD Bash attach clients and other node processes are left alone' (-not ($ids -contains 41) -and -not ($ids -contains 42) -and -not ($ids -contains 43))
  Check 'leftovers: a sibling folder with the same prefix does not match' (-not ($ids -contains 43))
  Check 'leftovers: exactly 7 targets' ($ids.Count -eq 7)
  Check 'leftovers: each target says why' (@($sel | Where-Object { -not $_.Why }).Count -eq 0)
  $order = @($sel | ForEach-Object { $_.Name })
  Check 'leftovers: companion, then host and helper, then model servers, then WebView2' (($order -join ',') -eq 'node.exe,HudHost.exe,HudHost.exe,HudHelper.exe,llama-server.exe,whisper-server.exe,msedgewebview2.exe')

  $byPid = @(Select-HudLeftovers -Processes @((Proc 'node.exe' 42 'C:\Program Files\nodejs\node.exe' 'node src/server.js'), (Proc 'chrome.exe' 44 'C:\chrome\chrome.exe' '')) -CompanionDir $c -CompanionPid 42)
  Check 'leftovers: the pid-file or port owner node counts even when started with another node' ($byPid.Count -eq 1 -and $byPid[0].Id -eq 42)
  $notNode = @(Select-HudLeftovers -Processes @((Proc 'chrome.exe' 44 'C:\chrome\chrome.exe' '')) -CompanionDir $c -CompanionPid 44)
  Check 'leftovers: a stale pid that now belongs to another program is left alone' ($notNode.Count -eq 0)
  $empty = @(Select-HudLeftovers -Processes @() -CompanionDir $c -CompanionPid 0)
  Check 'leftovers: nothing running, nothing to stop' ($empty.Count -eq 0)

  # ------------------------------------------------------------ Wait-HudUp
  $script:calls = 0
  $up = Wait-HudUp -Probe { $script:calls++; $script:calls -ge 3 } -TimeoutSeconds 5 -IntervalMilliseconds 1
  Check 'wait: true once the probe answers, after 3 probes' ($up -and $script:calls -eq 3)
  $t0 = Get-Date
  $down = Wait-HudUp -Probe { $false } -TimeoutSeconds 0.3 -IntervalMilliseconds 20
  $ms = ((Get-Date) - $t0).TotalMilliseconds
  Check 'wait: false after the timeout' (-not $down)
  Check 'wait: stops near the timeout' ($ms -ge 250 -and $ms -lt 3000)

  # ------------------------------------------------------------ Get-HudFailureLines
  $logs = Join-Path $work 'logs'
  New-Item -ItemType Directory -Force $logs | Out-Null
  $none = @(Get-HudFailureLines -LogDir $logs)
  Check 'failure lines: says so when there is no log yet' ($none.Count -eq 1 -and $none[0] -match 'no log lines')
  [IO.File]::WriteAllText((Join-Path $logs 'companion.log'), ((1..30 | ForEach-Object { "line $_" }) -join "`r`n") + "`r`n")
  $tail = @(Get-HudFailureLines -LogDir $logs)
  Check 'failure lines: the last 20 lines of companion.log' ($tail.Count -eq 20 -and $tail[0] -eq 'line 11' -and $tail[-1] -eq 'line 30')
  [IO.File]::WriteAllText((Join-Path $logs 'companion-stderr.log'), "  `r`n")
  Check 'failure lines: a blank stderr capture is ignored' ((@(Get-HudFailureLines -LogDir $logs))[0] -eq 'line 11')
  [IO.File]::WriteAllText((Join-Path $logs 'companion-stderr.log'), "file:///C:/hud/companion/src/server.js:3`r`nSyntaxError: Unexpected token`r`n")
  $err = @(Get-HudFailureLines -LogDir $logs)
  Check 'failure lines: a crash before logging started (stderr) wins' ($err[-1] -eq 'SyntaxError: Unexpected token' -and $err.Count -eq 2)
  Check 'failure lines: Count limits the lines' (@(Get-HudFailureLines -LogDir $logs -Count 1).Count -eq 1)

  # ------------------------------------------------------------ New-HudToastXml
  $xmlText = New-HudToastXml -Title 'Restart HUD failed' -Body @('a < b & "c"', 'second') -LogDir 'C:\hud\companion\data\logs'
  $doc = [xml]$xmlText
  $texts = @($doc.toast.visual.binding.text)
  Check 'toast: parses as xml with the generic template' ($doc.toast.visual.binding.template -eq 'ToastGeneric')
  Check 'toast: the title is the first text' ($texts[0] -eq 'Restart HUD failed')
  Check 'toast: the body keeps special characters and its lines' ($texts[1] -eq "a < b & `"c`"`nsecond")
  Check 'toast: an Open logs button opens the folder' ($doc.toast.actions.action.content -eq 'Open logs' -and $doc.toast.actions.action.arguments -eq 'file:///C:/hud/companion/data/logs')
  $plain = [xml](New-HudToastXml -Title 'HUD is up' -Body @('on http://127.0.0.1:17865'))
  Check 'toast: no button without a log folder' ($null -eq $plain.toast.actions)

  # ------------------------------------------------------------ Get-HudResultMessage
  $lp = @{ LogDir = $logs }
  $ok = Get-HudResultMessage -Action 'Restart HUD' -Result ([pscustomobject]@{ Up = $true; Port = 17865; Stopped = @(1, 2) }) -Paths $lp
  Check 'result: up says so, with the port and the stopped count, and no log button' ($ok.Title -eq 'Restart HUD: HUD is up' -and $ok.Body[0] -match '127\.0\.0\.1:17865' -and $ok.Body[0] -match 'stopped 2' -and -not $ok.LogDir)
  $bad = Get-HudResultMessage -Action 'Start HUD' -Result ([pscustomobject]@{ Up = $false; Port = 17865; Stopped = @() }) -Paths $lp
  Check 'result: failed names the log folder and opens it' ($bad.Title -eq 'Start HUD failed' -and ($bad.Body -contains "Logs: $logs") -and $bad.LogDir -eq $logs)
  Check 'result: failed ends with the failure log lines' ($bad.Body[-1] -eq 'SyntaxError: Unexpected token')

  # ------------------------------------------------------------ Get-AirhubResultMessage
  $air = Get-AirhubResultMessage -ExitCode 0 -Output @('stopping stale server', 'Airhub server is up on http://127.0.0.1:8790')
  Check 'airhub: success shows the last output line' ($air.Title -eq 'Restart airhub: done' -and $air.Body[-1] -match 'is up')
  $airBad = Get-AirhubResultMessage -ExitCode 1 -Output (1..30 | ForEach-Object { "out $_" })
  Check 'airhub: failure shows the exit code and the last 20 output lines' ($airBad.Title -eq 'Restart airhub failed (exit 1)' -and $airBad.Body.Count -eq 20 -and $airBad.Body[0] -eq 'out 11')
  $airNone = Get-AirhubResultMessage -ExitCode 1 -Output @()
  Check 'airhub: failure without output says so' ($airNone.Body[0] -match 'no output')

  # ------------------------------------------------------------ Get-HudLauncherVbs
  $vbs = Get-HudLauncherVbs -Paths $p
  Check 'launcher: runs from the companion folder' ($vbs -match [regex]::Escape('sh.CurrentDirectory = "C:\hud\companion"'))
  Check 'launcher: node src\server.js with stderr into the logs folder, hidden' ($vbs.Contains('sh.Run "cmd.exe /d /c """"C:\hud\companion\runtime\node\node.exe"" src\server.js 2>""C:\hud\companion\data\logs\companion-stderr.log""""", 0, False'))
  Check 'launcher: creates data and data\logs first' ($vbs.Contains('fso.CreateFolder "C:\hud\companion\data"') -and $vbs.Contains('fso.CreateFolder "C:\hud\companion\data\logs"'))

  # ------------------------------------------------------------ Get-HudStartCommand
  $root = Join-Path $work 'hud'
  $rp = Get-HudPaths -Root $root
  $threw = $false
  try { Get-HudStartCommand -Paths $rp | Out-Null } catch { $threw = $_.Exception.Message -match 'install\.ps1' }
  Check 'start: without vbs and node it says to run install.ps1' $threw
  New-Item -ItemType Directory -Force (Split-Path $rp.Node) | Out-Null
  [IO.File]::WriteAllText($rp.Node, '')
  $direct = Get-HudStartCommand -Paths $rp
  Check 'start: without the vbs, node runs src\server.js directly, hidden, stderr captured' ($direct.FilePath -eq $rp.Node -and $direct.ArgumentList -eq 'src\server.js' -and $direct.WorkingDirectory -eq $rp.Companion -and $direct.RedirectStandardError -eq $rp.StderrLog -and $direct.WindowStyle -eq 'Hidden')
  [IO.File]::WriteAllText($rp.Vbs, '')
  $logon = Get-HudStartCommand -Paths $rp
  Check 'start: with the vbs, the same way logon does (wscript + start-companion.vbs)' ($logon.FilePath -eq (Join-Path $env:WINDIR 'System32\wscript.exe') -and $logon.ArgumentList -eq "`"$($rp.Vbs)`"")

  # ------------------------------------------------------------ Get-HudShortcutSpecs
  $ps = Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe'
  $specs = @(Get-HudShortcutSpecs -Root 'C:\hud' -AirhubScript (Join-Path $work 'missing.ps1'))
  Check 'shortcuts: Restart HUD and Start HUD without airhub' (($specs | ForEach-Object { $_.Name }) -join ',' -eq 'Restart HUD,Start HUD')
  Check 'shortcuts: hidden powershell runs the script file' ($specs[0].Target -eq $ps -and $specs[0].Arguments -eq '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "C:\hud\scripts\restart-hud.ps1"')
  Check 'shortcuts: Start HUD runs start-hud.ps1' ($specs[1].Arguments -match [regex]::Escape('"C:\hud\scripts\start-hud.ps1"'))
  Check 'shortcuts: they start in the root folder' ($specs[0].WorkingDirectory -eq 'C:\hud')
  $airhub = Join-Path $work 'restart-server.ps1'
  [IO.File]::WriteAllText($airhub, '')
  $withAir = @(Get-HudShortcutSpecs -Root 'C:\hud' -AirhubScript $airhub)
  Check 'shortcuts: Restart airhub when its script exists' ($withAir.Count -eq 3 -and $withAir[2].Name -eq 'Restart airhub')
  Check 'shortcuts: Restart airhub runs restart-airhub.ps1 with that script' ($withAir[2].Arguments -match [regex]::Escape('"C:\hud\scripts\restart-airhub.ps1" -AirhubScript "' + $airhub + '"'))

  # ------------------------------------------------------------ Set-HudShortcuts (temp folders only)
  $menu = Join-Path $work 'menu'
  $desk = Join-Path $work 'desk'
  New-Item -ItemType Directory -Force $menu, $desk | Out-Null
  Set-HudShortcuts -Specs $withAir -Folders @($menu, $desk)
  Set-HudShortcuts -Specs $withAir -Folders @($menu, $desk)
  $made = @(Get-ChildItem $menu, $desk -Filter *.lnk | ForEach-Object { $_.Name } | Sort-Object)
  Check 'set shortcuts: one of each per folder, also when run twice' (($made -join ',') -eq 'Restart airhub.lnk,Restart airhub.lnk,Restart HUD.lnk,Restart HUD.lnk,Start HUD.lnk,Start HUD.lnk')
  $lnk = (New-Object -ComObject WScript.Shell).CreateShortcut((Join-Path $desk 'Restart HUD.lnk'))
  Check 'set shortcuts: target and arguments as specified' ($lnk.TargetPath -eq $ps -and $lnk.Arguments -eq $withAir[0].Arguments)
  # ------------------------------------------------------------ every script parses
  $repo = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
  foreach ($f in @(Get-ChildItem (Join-Path $repo 'scripts') -Filter *.ps1 -Recurse) + @(Get-Item (Join-Path $repo 'install.ps1'))) {
    $errs = $null
    [Management.Automation.Language.Parser]::ParseFile($f.FullName, [ref]$null, [ref]$errs) | Out-Null
    Check "parses: $($f.Name)" ($errs.Count -eq 0)
  }

  # ------------------------------------------------------------ restart-hud.ps1 -WhatIf on a throwaway root
  # port 1 and a temp companion folder: no live process can match, and -WhatIf stops and starts nothing
  $fake = Join-Path $work 'fake-hud'
  New-Item -ItemType Directory -Force (Join-Path $fake 'companion') | Out-Null
  [IO.File]::WriteAllText((Join-Path $fake 'companion\config.json'), '{"port": 1}')
  [IO.File]::WriteAllText((Join-Path $fake 'start-companion.vbs'), '')
  $dry = & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $repo 'scripts\restart-hud.ps1') -Root $fake -WhatIf 2>&1 | Out-String
  Check 'dry run: exits 0' ($LASTEXITCODE -eq 0)
  Check 'dry run: says what it would start and that nothing was touched' ($dry -match 'What if: .*Start companion' -and $dry -match 'Dry run: 0 process')
  Check 'dry run: wrote no log folder' (-not (Test-Path (Join-Path $fake 'companion\data\logs')))

  [IO.File]::WriteAllText((Join-Path $desk 'Other.lnk'), '')
  Set-HudShortcuts -Specs $specs -Folders @($menu, $desk)
  Check 'set shortcuts: Restart airhub is removed once its script is gone' (-not (Test-Path (Join-Path $menu 'Restart airhub.lnk')) -and -not (Test-Path (Join-Path $desk 'Restart airhub.lnk')))
  Check 'set shortcuts: unrelated shortcuts are kept' (Test-Path (Join-Path $desk 'Other.lnk'))
} finally {
  Remove-Item $work -Recurse -Force -ErrorAction SilentlyContinue
}
exit [int]($failed -gt 0)
