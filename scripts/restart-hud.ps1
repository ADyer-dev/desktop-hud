<#
.SYNOPSIS
  Restart HUD: stops the companion and its leftovers (HudHost, HudHelper, the companion's
  llama-server and whisper-server, the host's WebView2), starts the companion the way logon does,
  waits up to 20 s for http://127.0.0.1:<port>, and shows a toast with the result. On failure the
  toast names the log folder (companion\data\logs) and shows the last 20 log lines.
  Every terminal session in the HUD ends. Runs as the user; no elevation.
.PARAMETER Root
  The desktop-hud folder; the parent of this scripts folder by default.
.PARAMETER TimeoutSeconds
  How long to wait for the companion to answer.
.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts/restart-hud.ps1 -WhatIf
  Lists what would be stopped and started; touches nothing.
#>
[CmdletBinding(SupportsShouldProcess)]
param([string]$Root = (Split-Path -Parent $PSScriptRoot), [double]$TimeoutSeconds = 20)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'hud-control.ps1')
$code = Invoke-HudShortcut -Paths (Get-HudPaths -Root $Root) -Action 'Restart HUD' -TimeoutSeconds $TimeoutSeconds
exit [int]($code | Select-Object -Last 1)
