<#
  Shared functions for Restart HUD, Start HUD, Restart airhub (scripts/*.ps1) and install.ps1
  (issue #25). Dot-source it: . (Join-Path $PSScriptRoot 'hud-control.ps1')
  The decisions (paths, which processes are HUD leftovers, the start command, the toast text, the
  shortcuts) are plain functions with self-tests in scripts/tests/hud-control.test.ps1; the
  functions that touch processes honour -WhatIf.
  Never prints companion/config.json: only its port is read.
#>

$script:HudToastAppId = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe'
$script:HudDefaultPort = 17865

function Get-HudPaths {
  <#
  .SYNOPSIS
  Returns every path the HUD scripts use, from the desktop-hud folder.
  .PARAMETER Root
  The desktop-hud folder (the one holding install.ps1).
  .OUTPUTS
  Hashtable with Root, Companion, Node, Vbs, Config, PidFile, LogDir, CompanionLog, StderrLog, Scripts.
  .EXAMPLE
  $paths = Get-HudPaths -Root 'C:\dev\desktop-hud'
  #>
  param([Parameter(Mandatory)][string]$Root)
  $companion = Join-Path $Root 'companion'
  $logDir = Join-Path $companion 'data\logs'
  @{
    Root         = $Root
    Companion    = $companion
    Node         = Join-Path $companion 'runtime\node\node.exe'
    Vbs          = Join-Path $Root 'start-companion.vbs'
    Config       = Join-Path $companion 'config.json'
    PidFile      = Join-Path $companion 'data\companion.pid'
    LogDir       = $logDir
    CompanionLog = Join-Path $logDir 'companion.log'
    StderrLog    = Join-Path $logDir 'companion-stderr.log'
    Scripts      = Join-Path $Root 'scripts'
  }
}

function Get-HudPort {
  <#
  .SYNOPSIS
  Reads the companion port from config.json; 17865 when the file is missing or does not parse.
  .PARAMETER ConfigPath
  Path of companion\config.json. Only the port is read; nothing from the file is printed.
  .OUTPUTS
  System.Int32. The port.
  .EXAMPLE
  Get-HudPort -ConfigPath $paths.Config
  #>
  param([Parameter(Mandatory)][string]$ConfigPath)
  if (Test-Path $ConfigPath) {
    try {
      $v = (Get-Content $ConfigPath -Raw | ConvertFrom-Json).port
      if ($v) { return [int]$v }
    } catch { }
  }
  return $script:HudDefaultPort
}

function Test-HudUnderFolder {
  <#
  .SYNOPSIS
  True when a file path lies inside a folder (case-insensitive; C:\a\companion2 is not inside C:\a\companion).
  .PARAMETER Path
  The file path; empty or null gives false.
  .PARAMETER Folder
  The folder.
  .OUTPUTS
  System.Boolean.
  .EXAMPLE
  Test-HudUnderFolder -Path 'C:\hud\companion\helper\HudHost.exe' -Folder 'C:\hud\companion'
  #>
  param([string]$Path, [Parameter(Mandatory)][string]$Folder)
  if (-not $Path) { return $false }
  $prefix = $Folder.TrimEnd('\') + '\'
  return $Path.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)
}

function Select-HudLeftovers {
  <#
  .SYNOPSIS
  Picks the HUD processes to stop before a start, companion first.
  .DESCRIPTION
  Stops only what belongs to this checkout:
    node.exe            the companion: the pid-file or port owner, or this checkout's node running src\server.js
                        (HUD Bash attach clients and every other node process are left alone)
    HudHost/HudHelper   this checkout's helper folder, or an unreadable path (the names are the HUD's own)
    llama/whisper       only from this checkout's runtime folder (other llama-servers, e.g. port 8081, keep running)
    msedgewebview2.exe  only the desktop host's, by its user data folder data\webview2
  .PARAMETER Processes
  Process records with Name, ProcessId, ExecutablePath, CommandLine (Win32_Process shape).
  .PARAMETER CompanionDir
  This checkout's companion folder.
  .PARAMETER CompanionPid
  The pid from data\companion.pid or the port owner; 0 when unknown. Counts only when it is a node.exe.
  .OUTPUTS
  PSCustomObject[] with Id, Name, Why, in stop order.
  .EXAMPLE
  Select-HudLeftovers -Processes (Get-HudProcessSnapshot) -CompanionDir $paths.Companion -CompanionPid 1234
  #>
  param(
    [AllowEmptyCollection()][object[]]$Processes = @(),
    [Parameter(Mandatory)][string]$CompanionDir,
    [int]$CompanionPid = 0
  )
  $rank = @{ 'node.exe' = 0; 'hudhost.exe' = 1; 'hudhelper.exe' = 2; 'llama-server.exe' = 3; 'whisper-server.exe' = 4; 'msedgewebview2.exe' = 5 }
  $udf = (Join-Path $CompanionDir 'data\webview2')
  $picked = @()
  $i = 0
  foreach ($p in $Processes) {
    $i++
    $name = [string]$p.Name
    $exe = [string]$p.ExecutablePath
    $cmd = [string]$p.CommandLine
    $why = $null
    switch ($name.ToLowerInvariant()) {
      'node.exe' {
        if ($CompanionPid -gt 0 -and [int]$p.ProcessId -eq $CompanionPid) { $why = 'companion (pid file or port owner)' }
        elseif ((Test-HudUnderFolder -Path $exe -Folder $CompanionDir) -and $cmd -match 'src[\\/]server\.js') { $why = 'companion node' }
      }
      { $_ -in 'hudhost.exe', 'hudhelper.exe' } {
        if (-not $exe -or (Test-HudUnderFolder -Path $exe -Folder (Join-Path $CompanionDir 'helper'))) { $why = 'HUD helper process' }
      }
      { $_ -in 'llama-server.exe', 'whisper-server.exe' } {
        if (Test-HudUnderFolder -Path $exe -Folder (Join-Path $CompanionDir 'runtime')) { $why = 'companion model server' }
      }
      'msedgewebview2.exe' {
        if ($cmd -and $cmd.IndexOf($udf, [StringComparison]::OrdinalIgnoreCase) -ge 0) { $why = 'desktop host WebView2' }
      }
    }
    if ($why) {
      $picked += [pscustomobject]@{ Id = [int]$p.ProcessId; Name = $name; Why = $why; Rank = $rank[$name.ToLowerInvariant()]; Index = $i }
    }
  }
  $picked | Sort-Object Rank, Index | ForEach-Object { [pscustomobject]@{ Id = $_.Id; Name = $_.Name; Why = $_.Why } }
}

function Wait-HudUp {
  <#
  .SYNOPSIS
  Calls a probe until it returns true or the timeout passes.
  .PARAMETER Probe
  Script block returning true when the companion answers.
  .PARAMETER TimeoutSeconds
  How long to keep trying.
  .PARAMETER IntervalMilliseconds
  Pause between probes.
  .OUTPUTS
  System.Boolean. True once the probe succeeds, false after the timeout.
  .EXAMPLE
  Wait-HudUp -Probe { Test-HudUp -Port 17865 } -TimeoutSeconds 20
  #>
  param([Parameter(Mandatory)][scriptblock]$Probe, [double]$TimeoutSeconds = 20, [int]$IntervalMilliseconds = 500)
  $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
  while ($true) {
    if (& $Probe) { return $true }
    if ((Get-Date) -ge $deadline) { return $false }
    Start-Sleep -Milliseconds $IntervalMilliseconds
  }
}

function Get-HudFailureLines {
  <#
  .SYNOPSIS
  The log lines a failure toast shows: the companion's stderr capture when it has text (a crash
  before logging started), else the end of companion.log.
  .PARAMETER LogDir
  The logs folder (companion\data\logs).
  .PARAMETER Count
  How many lines to return at most.
  .OUTPUTS
  System.String[]. Non-blank lines, oldest first; one explanatory line when there is no log yet.
  .EXAMPLE
  Get-HudFailureLines -LogDir $paths.LogDir
  #>
  param([Parameter(Mandatory)][string]$LogDir, [int]$Count = 20)
  foreach ($name in @('companion-stderr.log', 'companion.log')) {
    $file = Join-Path $LogDir $name
    if (-not (Test-Path $file)) { continue }
    $lines = @(Get-Content $file -Tail ([Math]::Max($Count * 4, 100)) -ErrorAction SilentlyContinue | Where-Object { $_.Trim() })
    if ($lines.Count) { return @($lines | Select-Object -Last $Count) }
  }
  return @("no log lines yet in $LogDir")
}

function New-HudToastXml {
  <#
  .SYNOPSIS
  Builds the toast XML: a title, a body, and an Open logs button when a log folder is given.
  .PARAMETER Title
  First line, bold.
  .PARAMETER Body
  Body lines; joined with newlines into one text element.
  .PARAMETER LogDir
  Optional folder the Open logs button opens.
  .OUTPUTS
  System.String. Toast XML (ToastGeneric template).
  .EXAMPLE
  New-HudToastXml -Title 'HUD is up' -Body @('on http://127.0.0.1:17865')
  #>
  param([Parameter(Mandatory)][string]$Title, [string[]]$Body = @(), [string]$LogDir)
  $esc = { param($s) [Security.SecurityElement]::Escape([string]$s) }
  $xml = '<toast><visual><binding template="ToastGeneric">'
  $xml += '<text>' + (& $esc $Title) + '</text>'
  $xml += '<text>' + (& $esc ($Body -join "`n")) + '</text>'
  $xml += '</binding></visual>'
  if ($LogDir) {
    $uri = ([Uri]$LogDir).AbsoluteUri
    $xml += '<actions><action content="Open logs" activationType="protocol" arguments="' + (& $esc $uri) + '"/></actions>'
  }
  $xml + '</toast>'
}

function Get-HudLauncherVbs {
  <#
  .SYNOPSIS
  The text of start-companion.vbs: starts node src\server.js with no window, its stderr into
  data\logs\companion-stderr.log (overwritten each start) so a crash before logging starts is kept.
  .PARAMETER Paths
  Get-HudPaths output.
  .OUTPUTS
  System.String. The VBScript, ASCII.
  .EXAMPLE
  [IO.File]::WriteAllText($paths.Vbs, (Get-HudLauncherVbs -Paths $paths), [Text.Encoding]::ASCII)
  #>
  param([Parameter(Mandatory)][hashtable]$Paths)
  $data = Join-Path $Paths.Companion 'data'
  @"
' Starts the Desktop HUD companion with no console window. Generated by install.ps1.
' stderr (a crash before logging starts) goes to data\logs\companion-stderr.log; the companion
' writes its own logs to data\logs (companion/src/logs.js).
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
If Not fso.FolderExists("$data") Then fso.CreateFolder "$data"
If Not fso.FolderExists("$($Paths.LogDir)") Then fso.CreateFolder "$($Paths.LogDir)"
sh.CurrentDirectory = "$($Paths.Companion)"
sh.Run "cmd.exe /d /c """"$($Paths.Node)"" src\server.js 2>""$($Paths.StderrLog)""""", 0, False
"@
}

function Get-HudStartCommand {
  <#
  .SYNOPSIS
  The Start-Process arguments that start the companion: start-companion.vbs through wscript, the
  same way logon does; node directly (stderr captured) when the vbs is missing.
  .PARAMETER Paths
  Get-HudPaths output.
  .OUTPUTS
  Hashtable for splatting into Start-Process.
  .NOTES
  Throws when neither the vbs nor the portable node exists: install.ps1 has not run.
  .EXAMPLE
  $cmd = Get-HudStartCommand -Paths $paths; Start-Process @cmd
  #>
  param([Parameter(Mandatory)][hashtable]$Paths)
  if (Test-Path $Paths.Vbs) {
    return @{ FilePath = (Join-Path $env:WINDIR 'System32\wscript.exe'); ArgumentList = "`"$($Paths.Vbs)`"" }
  }
  if (Test-Path $Paths.Node) {
    return @{ FilePath = $Paths.Node; ArgumentList = 'src\server.js'; WorkingDirectory = $Paths.Companion; WindowStyle = 'Hidden'; RedirectStandardError = $Paths.StderrLog }
  }
  throw "Neither $($Paths.Vbs) nor $($Paths.Node) exists. Run install.ps1 in $($Paths.Root) first."
}

function Get-HudShortcutSpecs {
  <#
  .SYNOPSIS
  The Restart HUD, Start HUD and (when its script exists) Restart airhub shortcuts.
  .PARAMETER Root
  The desktop-hud folder.
  .PARAMETER AirhubScript
  Path of polyframe's airhub\server\restart-server.ps1; no Restart airhub shortcut when it is missing.
  .OUTPUTS
  PSCustomObject[] with Name, Target, Arguments, WorkingDirectory, Icon.
  .EXAMPLE
  Get-HudShortcutSpecs -Root 'C:\dev\desktop-hud' -AirhubScript 'C:\dev\polyframe\airhub\server\restart-server.ps1'
  #>
  param([Parameter(Mandatory)][string]$Root, [string]$AirhubScript)
  $ps = Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe'
  $scripts = Join-Path $Root 'scripts'
  $base = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File'
  $icon = "$env:WINDIR\System32\shell32.dll,238"
  $specs = @(
    [pscustomobject]@{ Name = 'Restart HUD'; Target = $ps; Arguments = "$base `"$(Join-Path $scripts 'restart-hud.ps1')`""; WorkingDirectory = $Root; Icon = $icon },
    [pscustomobject]@{ Name = 'Start HUD'; Target = $ps; Arguments = "$base `"$(Join-Path $scripts 'start-hud.ps1')`""; WorkingDirectory = $Root; Icon = $icon }
  )
  if ($AirhubScript -and (Test-Path $AirhubScript)) {
    $specs += [pscustomobject]@{ Name = 'Restart airhub'; Target = $ps; Arguments = "$base `"$(Join-Path $scripts 'restart-airhub.ps1')`" -AirhubScript `"$AirhubScript`""; WorkingDirectory = $Root; Icon = $icon }
  }
  $specs
}

function Set-HudShortcuts {
  <#
  .SYNOPSIS
  Writes each shortcut into each folder (overwriting, so re-runs are safe) and removes a Restart
  airhub shortcut that is no longer in the list.
  .PARAMETER Specs
  Get-HudShortcutSpecs output.
  .PARAMETER Folders
  Target folders, e.g. the Start menu Programs folder and the desktop.
  .EXAMPLE
  Set-HudShortcuts -Specs $specs -Folders @([Environment]::GetFolderPath('Programs'), [Environment]::GetFolderPath('Desktop'))
  #>
  [CmdletBinding(SupportsShouldProcess)]
  param([Parameter(Mandatory)][object[]]$Specs, [Parameter(Mandatory)][string[]]$Folders)
  $shell = New-Object -ComObject WScript.Shell
  $names = @($Specs | ForEach-Object { $_.Name })
  foreach ($folder in $Folders) {
    foreach ($s in $Specs) {
      $file = Join-Path $folder "$($s.Name).lnk"
      if (-not $PSCmdlet.ShouldProcess($file, 'Write shortcut')) { continue }
      $lnk = $shell.CreateShortcut($file)
      $lnk.TargetPath = $s.Target
      $lnk.Arguments = $s.Arguments
      $lnk.WorkingDirectory = $s.WorkingDirectory
      $lnk.WindowStyle = 7  # minimized: no console flash before -WindowStyle Hidden applies
      if ($s.Icon) { $lnk.IconLocation = $s.Icon }
      $lnk.Save()
    }
    $stale = Join-Path $folder 'Restart airhub.lnk'
    if (-not ($names -contains 'Restart airhub') -and (Test-Path $stale) -and $PSCmdlet.ShouldProcess($stale, 'Remove shortcut')) {
      Remove-Item $stale -Force
    }
  }
}

function Get-HudProcessSnapshot {
  <#
  .SYNOPSIS
  Reads the running processes Select-HudLeftovers looks at (read-only).
  .OUTPUTS
  PSCustomObject[] with Name, ProcessId, ExecutablePath, CommandLine.
  .EXAMPLE
  Get-HudProcessSnapshot
  #>
  $filter = "Name='node.exe' OR Name='HudHost.exe' OR Name='HudHelper.exe' OR Name='llama-server.exe' OR Name='whisper-server.exe' OR Name='msedgewebview2.exe'"
  @(Get-CimInstance Win32_Process -Filter $filter -ErrorAction SilentlyContinue |
    ForEach-Object { [pscustomobject]@{ Name = $_.Name; ProcessId = $_.ProcessId; ExecutablePath = $_.ExecutablePath; CommandLine = $_.CommandLine } })
}

function Get-HudCompanionPid {
  <#
  .SYNOPSIS
  The companion's pid from data\companion.pid when that is a live node process, else the owner of the companion port.
  .PARAMETER PidFile
  Path of data\companion.pid.
  .PARAMETER Port
  The companion port.
  .OUTPUTS
  System.Int32. The pid, or 0 when nothing is found.
  .EXAMPLE
  Get-HudCompanionPid -PidFile $paths.PidFile -Port 17865
  #>
  param([Parameter(Mandatory)][string]$PidFile, [Parameter(Mandatory)][int]$Port)
  if (Test-Path $PidFile) {
    $id = 0
    if ([int]::TryParse(((Get-Content $PidFile -Raw -ErrorAction SilentlyContinue) -as [string]).Trim(), [ref]$id)) {
      $p = Get-Process -Id $id -ErrorAction SilentlyContinue
      if ($p -and $p.ProcessName -eq 'node') { return $id }
    }
  }
  $owner = (Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1).OwningProcess
  if ($owner) { return [int]$owner }
  return 0
}

function Test-HudUp {
  <#
  .SYNOPSIS
  True when the companion answers HTTP on 127.0.0.1 (any status counts: this checks liveness).
  .PARAMETER Port
  The companion port.
  .OUTPUTS
  System.Boolean.
  .EXAMPLE
  Test-HudUp -Port 17865
  #>
  param([Parameter(Mandatory)][int]$Port)
  $ProgressPreference = 'SilentlyContinue'
  try {
    Invoke-WebRequest "http://127.0.0.1:$Port/" -UseBasicParsing -TimeoutSec 2 | Out-Null
    return $true
  } catch [System.Net.WebException] {
    return [bool]$_.Exception.Response
  } catch {
    return $false
  }
}

function Stop-HudLeftovers {
  <#
  .SYNOPSIS
  Stops the given processes in order and waits up to 5 s for them to be gone. Honours -WhatIf.
  .PARAMETER Targets
  Select-HudLeftovers output.
  .EXAMPLE
  Stop-HudLeftovers -Targets $targets -WhatIf
  #>
  [CmdletBinding(SupportsShouldProcess)]
  param([AllowEmptyCollection()][object[]]$Targets = @())
  $stopped = @()
  foreach ($t in $Targets) {
    if ($PSCmdlet.ShouldProcess("$($t.Name) pid $($t.Id) ($($t.Why))", 'Stop')) {
      Stop-Process -Id $t.Id -Force -ErrorAction SilentlyContinue
      $stopped += $t.Id
    }
  }
  $deadline = (Get-Date).AddSeconds(5)
  while ($stopped.Count -and (Get-Date) -lt $deadline) {
    $stopped = @($stopped | Where-Object { Get-Process -Id $_ -ErrorAction SilentlyContinue })
    if ($stopped.Count) { Start-Sleep -Milliseconds 200 }
  }
}

function Invoke-HudRestart {
  <#
  .SYNOPSIS
  Stops HUD leftovers, starts the companion the way logon does, and waits for it to answer.
  Honours -WhatIf: lists what it would stop and start, touches nothing.
  .PARAMETER Paths
  Get-HudPaths output.
  .PARAMETER TimeoutSeconds
  How long to wait for http://127.0.0.1:<port>.
  .OUTPUTS
  PSCustomObject with Up, Port, Stopped (the targets), Started (false under -WhatIf).
  .NOTES
  Throws when install.ps1 has not run (no launcher and no node).
  .EXAMPLE
  Invoke-HudRestart -Paths (Get-HudPaths -Root 'C:\dev\desktop-hud') -WhatIf
  #>
  [CmdletBinding(SupportsShouldProcess)]
  param([Parameter(Mandatory)][hashtable]$Paths, [double]$TimeoutSeconds = 20)
  $port = Get-HudPort -ConfigPath $Paths.Config
  $cpid = Get-HudCompanionPid -PidFile $Paths.PidFile -Port $port
  $targets = @(Select-HudLeftovers -Processes (Get-HudProcessSnapshot) -CompanionDir $Paths.Companion -CompanionPid $cpid)
  $cmd = Get-HudStartCommand -Paths $Paths
  Stop-HudLeftovers -Targets $targets
  $started = $false
  if ($PSCmdlet.ShouldProcess("$($cmd.FilePath) $($cmd.ArgumentList)", 'Start companion')) {
    Remove-Item $Paths.PidFile -Force -ErrorAction SilentlyContinue
    New-Item -ItemType Directory -Force $Paths.LogDir | Out-Null
    Start-Process @cmd
    $started = $true
  }
  $up = if ($started) { Wait-HudUp -Probe { Test-HudUp -Port $port } -TimeoutSeconds $TimeoutSeconds } else { $false }
  [pscustomobject]@{ Up = $up; Port = $port; Stopped = $targets; Started = $started }
}

function Show-HudToast {
  <#
  .SYNOPSIS
  Shows a Windows toast; falls back to a 30 s message box when toasts are unavailable. Also
  writes the message to the console.
  .PARAMETER Title
  Toast title.
  .PARAMETER Body
  Body lines.
  .PARAMETER LogDir
  Optional folder for the Open logs button.
  .EXAMPLE
  Show-HudToast -Title 'HUD is up' -Body @('on http://127.0.0.1:17865')
  #>
  param([Parameter(Mandatory)][string]$Title, [string[]]$Body = @(), [string]$LogDir)
  Write-Host $Title
  $Body | ForEach-Object { Write-Host "  $_" }
  try {
    $null = [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
    $null = [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]
    $doc = New-Object Windows.Data.Xml.Dom.XmlDocument
    $doc.LoadXml((New-HudToastXml -Title $Title -Body $Body -LogDir $LogDir))
    $toast = New-Object Windows.UI.Notifications.ToastNotification $doc
    [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($script:HudToastAppId).Show($toast)
  } catch {
    $text = (@($Title) + $Body) -join "`n"
    try { (New-Object -ComObject WScript.Shell).Popup($text, 30, 'Desktop HUD', 0x40) | Out-Null } catch { }
  }
}

function Get-HudResultMessage {
  <#
  .SYNOPSIS
  The toast for an Invoke-HudRestart outcome: up, or failed with the log folder and the last 20 log lines.
  .PARAMETER Action
  'Restart HUD' or 'Start HUD', used in the title.
  .PARAMETER Result
  Invoke-HudRestart output (Up, Port, Stopped).
  .PARAMETER Paths
  Get-HudPaths output (LogDir is used).
  .OUTPUTS
  Hashtable with Title, Body, LogDir (LogDir only on failure), for splatting into Show-HudToast.
  .EXAMPLE
  $msg = Get-HudResultMessage -Action 'Restart HUD' -Result $r -Paths $paths; Show-HudToast @msg
  #>
  param([Parameter(Mandatory)][string]$Action, [Parameter(Mandatory)][object]$Result, [Parameter(Mandatory)][hashtable]$Paths)
  if ($Result.Up) {
    return @{ Title = "$Action`: HUD is up"; Body = @("Companion answers on http://127.0.0.1:$($Result.Port) (stopped $(@($Result.Stopped).Count) old processes).") }
  }
  $body = @("Companion did not answer on port $($Result.Port).", "Logs: $($Paths.LogDir)") + @(Get-HudFailureLines -LogDir $Paths.LogDir)
  return @{ Title = "$Action failed"; Body = $body; LogDir = $Paths.LogDir }
}

function Get-AirhubResultMessage {
  <#
  .SYNOPSIS
  The toast for a Restart airhub run: done with the last output line, or failed with the exit code and the last 20 lines.
  .PARAMETER ExitCode
  Exit code of airhub/server/restart-server.ps1.
  .PARAMETER Output
  Its output lines.
  .OUTPUTS
  Hashtable with Title and Body, for splatting into Show-HudToast.
  .EXAMPLE
  $msg = Get-AirhubResultMessage -ExitCode $LASTEXITCODE -Output $out; Show-HudToast @msg
  #>
  param([Parameter(Mandatory)][int]$ExitCode, [AllowEmptyCollection()][string[]]$Output = @())
  $lines = @($Output | Where-Object { $_ -and $_.Trim() })
  if ($ExitCode -eq 0) {
    return @{ Title = 'Restart airhub: done'; Body = @($lines | Select-Object -Last 1) }
  }
  $body = @(if ($lines.Count) { $lines | Select-Object -Last 20 } else { 'restart-server.ps1 printed no output' })
  return @{ Title = "Restart airhub failed (exit $ExitCode)"; Body = $body }
}

function Invoke-HudShortcut {
  <#
  .SYNOPSIS
  What the Restart HUD and Start HUD shortcuts run: restart (or start only when down), then a toast
  with the result. Honours -WhatIf: prints what it would stop and start, touches nothing.
  .PARAMETER Paths
  Get-HudPaths output.
  .PARAMETER Action
  'Restart HUD' or 'Start HUD', used in the toast title.
  .PARAMETER OnlyIfDown
  Do nothing but say so when the companion already answers.
  .PARAMETER TimeoutSeconds
  How long to wait for the companion to answer.
  .OUTPUTS
  System.Int32. The exit code: 0 up (or dry run), 1 failed.
  .EXAMPLE
  Invoke-HudShortcut -Paths (Get-HudPaths -Root 'C:\dev\desktop-hud') -Action 'Start HUD' -OnlyIfDown
  #>
  [CmdletBinding(SupportsShouldProcess)]
  param([Parameter(Mandatory)][hashtable]$Paths, [Parameter(Mandatory)][string]$Action, [switch]$OnlyIfDown, [double]$TimeoutSeconds = 20)
  if ($OnlyIfDown) {
    $port = Get-HudPort -ConfigPath $Paths.Config
    if (Test-HudUp -Port $port) {
      Show-HudToast -Title "$Action`: HUD is already running" -Body @("Companion answers on http://127.0.0.1:$port. Use Restart HUD to restart it.")
      return 0
    }
  }
  try {
    $r = Invoke-HudRestart -Paths $Paths -TimeoutSeconds $TimeoutSeconds
  } catch {
    Show-HudToast -Title "$Action failed" -Body @($_.Exception.Message, "Logs: $($Paths.LogDir)") -LogDir $Paths.LogDir
    return 1
  }
  if (-not $r.Started) {
    Write-Host "Dry run: $(@($r.Stopped).Count) process(es) would be stopped, then the companion started; nothing was touched."
    return 0
  }
  $msg = Get-HudResultMessage -Action $Action -Result $r -Paths $Paths
  Show-HudToast @msg
  return [int](-not $r.Up)
}
