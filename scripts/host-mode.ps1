<#
  Which program shows the HUD: HudHost.exe (desktop mode, the default) or Wallpaper Engine.
  Dot-sourced by install.ps1. Self-tests: scripts/tests/host-mode.test.ps1.
  The default must match DEFAULTS.desktopHost.enabled in companion/src/config.js.
#>

function Resolve-HudDesktopMode {
  <#
  .SYNOPSIS
  Returns $true for desktop mode and $false for Wallpaper Engine mode.
  .DESCRIPTION
  A switch wins over config.json. Without one, desktop mode is on unless desktopHost.enabled is
  something other than true. A config.json that does not parse, or a desktopHost the companion
  rejects (validateDesktopHost in config.js), gives $false, so no host is built that would not start.
  .PARAMETER ConfigPath
  companion/config.json; a missing file means the default.
  .PARAMETER DesktopHost
  Asks for desktop mode.
  .PARAMETER WallpaperEngine
  Asks for Wallpaper Engine mode. Throws when combined with -DesktopHost.
  .EXAMPLE
  Resolve-HudDesktopMode -ConfigPath 'C:\hud\companion\config.json' -WallpaperEngine   # False
  #>
  param([Parameter(Mandatory)][string]$ConfigPath, [switch]$DesktopHost, [switch]$WallpaperEngine)
  if ($DesktopHost -and $WallpaperEngine) { throw 'Pass -DesktopHost or -WallpaperEngine, not both.' }
  if ($DesktopHost) { return $true }
  if ($WallpaperEngine) { return $false }
  if (-not (Test-Path $ConfigPath)) { return $true }
  try { $cfg = Get-Content $ConfigPath -Raw | ConvertFrom-Json } catch { return $false }
  if (-not $cfg -or -not $cfg.PSObject.Properties['desktopHost']) { return $true }
  $block = $cfg.desktopHost
  if ($null -eq $block) { return $false }
  if (-not $block.PSObject.Properties['enabled']) { return $true }
  # the type check matters: powershell compares "true" and 1 as equal to $true, the companion does not
  return ($block.enabled -is [bool] -and $block.enabled)
}

function Set-HudDesktopMode {
  <#
  .SYNOPSIS
  Sets desktopHost.enabled on a parsed config.json and keeps the block's other keys (monitor).
  .PARAMETER Config
  The object ConvertFrom-Json returned; changed in place.
  .PARAMETER Enabled
  $true for desktop mode, $false for Wallpaper Engine mode.
  .EXAMPLE
  Set-HudDesktopMode -Config $cfg -Enabled $false
  #>
  param([Parameter(Mandatory)][object]$Config, [Parameter(Mandatory)][bool]$Enabled)
  if (-not $Config.PSObject.Properties['desktopHost'] -or $null -eq $Config.desktopHost) {
    $Config | Add-Member -Force desktopHost ([pscustomobject]@{})
  }
  $Config.desktopHost | Add-Member -Force enabled $Enabled
}
