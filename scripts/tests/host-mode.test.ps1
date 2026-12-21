<#
  Self-tests for scripts/host-mode.ps1: which program shows the HUD, HudHost.exe (the default) or
  Wallpaper Engine. Nothing is started or stopped; files go to a throwaway folder in %TEMP%.
  Exit 0 = all passed.
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts/tests/host-mode.test.ps1
#>
$ErrorActionPreference = 'Stop'
. (Join-Path (Split-Path -Parent $PSScriptRoot) 'host-mode.ps1')
$work = Join-Path $env:TEMP ('host-mode-test-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force $work | Out-Null
$failed = 0

function Check([string]$name, [bool]$ok) {
  if ($ok) { Write-Host "ok   $name" } else { Write-Host "FAIL $name"; $script:failed++ }
}

# writes config.json text into the throwaway folder and returns the mode read from it
function ModeOf([string]$json, [switch]$DesktopHost, [switch]$WallpaperEngine) {
  $f = Join-Path $work 'config.json'
  [IO.File]::WriteAllText($f, $json)
  Resolve-HudDesktopMode -ConfigPath $f -DesktopHost:$DesktopHost -WallpaperEngine:$WallpaperEngine
}

try {
  # ------------------------------------------------------------ Resolve-HudDesktopMode
  Check 'mode: desktop when config.json is missing (fresh clone)' ((Resolve-HudDesktopMode -ConfigPath (Join-Path $work 'none.json')) -eq $true)
  Check 'mode: desktop when config.json has no desktopHost' ((ModeOf '{"port": 1}') -eq $true)
  Check 'mode: desktop when desktopHost names only a monitor' ((ModeOf '{"desktopHost": {"monitor": "primary"}}') -eq $true)
  Check 'mode: desktop when enabled is true' ((ModeOf '{"desktopHost": {"enabled": true}}') -eq $true)
  Check 'mode: wallpaper engine when enabled is false' ((ModeOf '{"desktopHost": {"enabled": false}}') -eq $false)
  # the companion refuses to start the host for these (validateDesktopHost), so neither does this
  Check 'mode: not desktop when enabled is not a boolean' ((ModeOf '{"desktopHost": {"enabled": "yes"}}') -eq $false)
  Check 'mode: not desktop when desktopHost is null' ((ModeOf '{"desktopHost": null}') -eq $false)
  Check 'mode: not desktop when config.json does not parse' ((ModeOf '{ not json') -eq $false)
  Check 'mode: -WallpaperEngine wins over config.json' ((ModeOf '{"desktopHost": {"enabled": true}}' -WallpaperEngine) -eq $false)
  Check 'mode: -DesktopHost wins over config.json' ((ModeOf '{"desktopHost": {"enabled": false}}' -DesktopHost) -eq $true)
  $threw = $false
  try { ModeOf '{}' -DesktopHost -WallpaperEngine | Out-Null } catch { $threw = $_.Exception.Message -match 'not both' }
  Check 'mode: both switches together is an error' $threw

  # ------------------------------------------------------------ Set-HudDesktopMode
  $c = '{"port": 1}' | ConvertFrom-Json
  Set-HudDesktopMode -Config $c -Enabled $false
  Check 'set: adds the block when it is missing' ($c.desktopHost.enabled -eq $false -and $c.port -eq 1)
  $c = '{"desktopHost": {"enabled": false, "monitor": "MSI MP165 E6"}}' | ConvertFrom-Json
  Set-HudDesktopMode -Config $c -Enabled $true
  Check 'set: changes enabled and keeps the monitor' ($c.desktopHost.enabled -eq $true -and $c.desktopHost.monitor -eq 'MSI MP165 E6')
  $c = '{"desktopHost": null}' | ConvertFrom-Json
  Set-HudDesktopMode -Config $c -Enabled $true
  Check 'set: replaces a null block' ($c.desktopHost.enabled -eq $true)
  Check 'set: writes a json boolean' (($c | ConvertTo-Json -Compress) -eq '{"desktopHost":{"enabled":true}}')
} finally {
  Remove-Item $work -Recurse -Force -ErrorAction SilentlyContinue
}
exit [int]($failed -gt 0)
