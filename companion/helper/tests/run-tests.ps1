<#
  Compiles and runs the helper's C# unit tests with the in-box .NET Framework csc (no SDK).
  One test exe per suite (each suite has its own Main). Exit code 0 = every suite passed.
  The test exes go to %TEMP%, never next to HudHelper.exe or HudHost.exe.
    -Suite <name>  runs one suite only (e.g. -Suite HostLogic)
#>
param([string]$Suite = '')
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$helper = Split-Path -Parent $here
$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'

# suite name -> the helper source it tests
$suites = [ordered]@{
  'MediaSessionPicker' = 'MediaSessionPicker.cs'
  'AudioAnalyzer'      = 'AudioAnalyzer.cs'
  'HostLogic'          = 'HostLogic.cs'
}
if ($Suite -and -not $suites.Contains($Suite)) { Write-Host "unknown suite '$Suite'; suites: $($suites.Keys -join ', ')"; exit 1 }
$failed = 0
foreach ($name in $suites.Keys) {
  if ($Suite -and $name -ne $Suite) { continue }
  $exe = Join-Path $env:TEMP "hud-helper-$name-tests.exe"
  & $csc -nologo -target:exe "-out:$exe" (Join-Path $helper $suites[$name]) (Join-Path $here "${name}Tests.cs")
  if ($LASTEXITCODE) { Write-Host "$name tests: compile failed"; $failed++; continue }
  & $exe
  if ($LASTEXITCODE) { Write-Host "$name tests: FAILED"; $failed++ }
}
exit [int]($failed -gt 0)
