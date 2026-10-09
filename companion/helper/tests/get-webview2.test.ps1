<#
  Tests companion/helper/get-webview2.ps1 against throwaway folders in %TEMP% (downloads the
  9 MB package twice: once with a wrong hash, once with the pinned one). Exit 0 = all passed.
    powershell -NoProfile -ExecutionPolicy Bypass -File companion/helper/tests/get-webview2.test.ps1
#>
$ErrorActionPreference = 'Stop'
$fetch = Join-Path (Split-Path -Parent $PSScriptRoot) 'get-webview2.ps1'
$work = Join-Path $env:TEMP ('hud-get-webview2-' + [Guid]::NewGuid().ToString('N'))
$failed = 0
$names = @('Microsoft.Web.WebView2.Core.dll', 'Microsoft.Web.WebView2.WinForms.dll', 'WebView2Loader.dll')

function Check([string]$name, [bool]$ok) {
  if ($ok) { Write-Host "ok   $name" } else { Write-Host "FAIL $name"; $script:failed++ }
}

function Invoke-Fetch([string[]]$fetchArgs) {
  $out = & powershell -NoProfile -ExecutionPolicy Bypass -File $fetch @fetchArgs 2>&1 | Out-String
  return @{ code = $LASTEXITCODE; out = $out }
}

try {
  $bad = Invoke-Fetch @('-RuntimeDir', "$work\bad-rt", '-Dest', "$work\bad-dest", '-Sha256', ('0' * 64))
  Check 'a wrong hash exits 1' ($bad.code -eq 1)
  Check 'a wrong hash prints the expected and the actual hash' ($bad.out -match 'expected 0{64}, actual [0-9A-F]{64}')
  Check 'a wrong hash installs nothing' (-not (Test-Path "$work\bad-dest\WebView2Loader.dll"))

  $good = Invoke-Fetch @('-RuntimeDir', "$work\rt", '-Dest', "$work\dest")
  Check 'the pinned hash exits 0' ($good.code -eq 0)
  Check 'the package is extracted into a versioned folder' (Test-Path "$work\rt\1.0.4191.47\lib\net462\Microsoft.Web.WebView2.Core.dll")
  foreach ($n in $names) {
    $sig = Get-AuthenticodeSignature (Join-Path "$work\dest" $n)
    Check "$n is copied and validly signed by Microsoft Corporation" ($sig.Status -eq 'Valid' -and $sig.SignerCertificate.Subject -match 'O=Microsoft Corporation')
  }

  $again = Invoke-Fetch @('-RuntimeDir', "$work\rt", '-Dest', "$work\dest")
  Check 'a second run reports the DLLs up to date' ($again.code -eq 0 -and $again.out -match 'up to date')
} finally {
  Remove-Item $work -Recurse -Force -ErrorAction SilentlyContinue
}
exit [int]($failed -gt 0)
