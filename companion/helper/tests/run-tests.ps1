<#
  Compiles and runs the helper's C# unit tests with the in-box .NET Framework csc (no SDK).
  One test exe per suite (each suite has its own Main). Exit code 0 = every suite passed.
  The test exes go to %TEMP%, never next to HudHelper.exe.
#>
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$helper = Split-Path -Parent $here
$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'

# suite name -> the helper source it tests
$suites = [ordered]@{
  'MediaSessionPicker' = 'MediaSessionPicker.cs'
  'AudioAnalyzer'      = 'AudioAnalyzer.cs'
}
$failed = 0
foreach ($name in $suites.Keys) {
  $exe = Join-Path $env:TEMP "hud-helper-$name-tests.exe"
  & $csc -nologo -target:exe "-out:$exe" (Join-Path $helper $suites[$name]) (Join-Path $here "${name}Tests.cs")
  if ($LASTEXITCODE) { Write-Host "$name tests: compile failed"; $failed++; continue }
  & $exe
  if ($LASTEXITCODE) { $failed++ }
}
exit [int]($failed -gt 0)
