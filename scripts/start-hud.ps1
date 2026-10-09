<#
.SYNOPSIS
  Start HUD: when the companion already answers, only says so. Otherwise it does what Restart HUD
  does (stops leftovers, starts the companion the way logon does, waits up to 20 s) and shows a
  toast with the result; on failure the toast names the log folder and shows the last 20 log lines.
  Runs as the user; no elevation.
.PARAMETER Root
  The desktop-hud folder; the parent of this scripts folder by default.
.PARAMETER TimeoutSeconds
  How long to wait for the companion to answer.
.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts/start-hud.ps1 -WhatIf
  Lists what would be stopped and started; touches nothing.
#>
[CmdletBinding(SupportsShouldProcess)]
param([string]$Root = (Split-Path -Parent $PSScriptRoot), [double]$TimeoutSeconds = 20)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'hud-control.ps1')
$code = Invoke-HudShortcut -Paths (Get-HudPaths -Root $Root) -Action 'Start HUD' -OnlyIfDown -TimeoutSeconds $TimeoutSeconds
exit [int]($code | Select-Object -Last 1)
