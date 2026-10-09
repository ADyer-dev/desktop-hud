# Stops the Desktop HUD companion (and its terminals / helper / desktop host).
$pidFile = Join-Path $PSScriptRoot 'companion\data\companion.pid'
if (Test-Path $pidFile) {
  $p = Get-Process -Id (Get-Content $pidFile) -ErrorAction SilentlyContinue
  if ($p -and $p.ProcessName -eq 'node') { Stop-Process -Id $p.Id -Force; Write-Host "Stopped companion (pid $($p.Id))" }
  Remove-Item $pidFile -Force
}
Get-Process HudHelper -ErrorAction SilentlyContinue | Stop-Process -Force
Get-Process HudHost -ErrorAction SilentlyContinue | Stop-Process -Force
