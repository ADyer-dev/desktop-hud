<#
  Compiles and runs the helper's C# unit tests with the in-box .NET Framework csc (no SDK).
  Exit code 0 = every test passed. The test exe goes to %TEMP%, never next to HudHelper.exe.
#>
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$helper = Split-Path -Parent $here
$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$exe = Join-Path $env:TEMP 'hud-helper-tests.exe'
& $csc -nologo -target:exe "-out:$exe" (Join-Path $helper 'MediaSessionPicker.cs') (Join-Path $here 'MediaSessionPickerTests.cs')
if ($LASTEXITCODE) { Write-Error 'test compile failed'; exit 1 }
& $exe
exit $LASTEXITCODE
