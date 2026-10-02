<#
.SYNOPSIS
  Restart airhub: runs polyframe's airhub\server\restart-server.ps1 and shows a toast with the
  result (the last output line, or the exit code and the last 20 output lines on failure).
  Runs as the user; no elevation.
.PARAMETER AirhubScript
  Path of restart-server.ps1; <dev root>\polyframe\airhub\server\restart-server.ps1 by default.
.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts/restart-airhub.ps1 -WhatIf
  Says which script it would run; runs nothing.
#>
[CmdletBinding(SupportsShouldProcess)]
param([string]$AirhubScript = (Join-Path (Split-Path -Parent (Split-Path -Parent $PSScriptRoot)) 'polyframe\airhub\server\restart-server.ps1'))
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'hud-control.ps1')
if (-not (Test-Path $AirhubScript)) {
  Show-HudToast -Title 'Restart airhub failed' -Body @("Not found: $AirhubScript", 'Check that polyframe is cloned next to desktop-hud, then run install.ps1 again.')
  exit 1
}
if (-not $PSCmdlet.ShouldProcess($AirhubScript, 'Run')) { exit 0 }
$ps = Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe'
$ErrorActionPreference = 'Continue'  # the child's stderr lines are output to show, not errors to stop on
$out = @(& $ps -NoProfile -ExecutionPolicy Bypass -File $AirhubScript 2>&1 | ForEach-Object { "$_" })
$code = $LASTEXITCODE
$msg = Get-AirhubResultMessage -ExitCode $code -Output $out
Show-HudToast @msg
exit $code
