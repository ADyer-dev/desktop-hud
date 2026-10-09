<#
.SYNOPSIS
  Fetches the pinned WebView2 SDK (NuGet package Microsoft.Web.WebView2 1.0.4191.47) that
  HudHost.exe compiles against, verifies it by SHA-256, and copies the three DLLs HudHost needs
  next to it: Microsoft.Web.WebView2.Core.dll, Microsoft.Web.WebView2.WinForms.dll and
  WebView2Loader.dll. Each copy must carry a valid Microsoft Corporation Authenticode signature.
  Called by install.ps1; safe to run on its own. Exit 0 = the DLLs are in place (or HudHost is
  running and holds them); exit 1 = nothing was installed for the host, and the reason is printed.

.PARAMETER RuntimeDir  Where the package is extracted (default companion\runtime\webview2).
.PARAMETER Dest        Where the DLLs go (default companion\helper, next to HudHost.exe).
.PARAMETER Sha256      Expected SHA-256 of the package (default: the pinned value).
#>
param(
  [string]$RuntimeDir = (Join-Path (Split-Path -Parent $PSScriptRoot) 'runtime\webview2'),
  [string]$Dest = $PSScriptRoot,
  [string]$Sha256 = 'F492BBF547D0DA329553B6727435B677579B1E9F91CC9E4A1AD029366D5F23D0'
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$Version = '1.0.4191.47'
$Url = "https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/$Version/microsoft.web.webview2.$Version.nupkg"
$pkg = Join-Path $RuntimeDir $Version
$expected = $Sha256.ToUpperInvariant()
# published name -> path inside the package
$files = [ordered]@{
  'Microsoft.Web.WebView2.Core.dll'     = 'lib\net462\Microsoft.Web.WebView2.Core.dll'
  'Microsoft.Web.WebView2.WinForms.dll' = 'lib\net462\Microsoft.Web.WebView2.WinForms.dll'
  'WebView2Loader.dll'                  = 'runtimes\win-x64\native\WebView2Loader.dll'
}

if (-not (Test-Path (Join-Path $pkg 'lib'))) {
  # windows powershell 5.1's Expand-Archive refuses a .nupkg, so the download is saved as .zip
  $zip = Join-Path $env:TEMP "webview2-$Version.zip"
  Write-Host "==> Downloading WebView2 SDK $Version"
  try {
    $curl = Join-Path $env:WINDIR 'System32\curl.exe'
    if (Test-Path $curl) { & $curl -L --fail --retry 3 -s -o $zip $Url; if ($LASTEXITCODE) { throw "curl exit $LASTEXITCODE" } }
    else { Invoke-WebRequest $Url -OutFile $zip }
  } catch {
    Write-Host "WebView2 SDK download failed ($Url): $($_.Exception.Message). Nothing was installed for the desktop host."
    exit 1
  }
  $actual = (Get-FileHash $zip -Algorithm SHA256).Hash
  if ($actual -ne $expected) {
    Remove-Item $zip -Force
    Write-Host "WebView2 SDK hash mismatch: expected $expected, actual $actual. Nothing was installed for the desktop host."
    exit 1
  }
  New-Item -ItemType Directory -Force $pkg | Out-Null
  Expand-Archive $zip -DestinationPath $pkg -Force
  Remove-Item $zip -Force
}

$stale = @($files.Keys | Where-Object {
  $target = Join-Path $Dest $_
  -not (Test-Path $target) -or (Get-FileHash $target).Hash -ne (Get-FileHash (Join-Path $pkg $files[$_])).Hash
})
if ($stale.Count -eq 0) { Write-Host 'WebView2 SDK DLLs up to date'; exit 0 }

# the dlls are locked while a HudHost.exe from this folder runs
$running = @(Get-Process HudHost -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path.StartsWith($Dest, [StringComparison]::OrdinalIgnoreCase) })
if ($running.Count) { Write-Host "HudHost.exe is running from $Dest and holds the WebView2 DLLs; they update after the next install.ps1 -Restart."; exit 0 }

New-Item -ItemType Directory -Force $Dest | Out-Null
foreach ($name in $stale) {
  $target = Join-Path $Dest $name
  Copy-Item (Join-Path $pkg $files[$name]) $target -Force
  $sig = Get-AuthenticodeSignature $target
  if ($sig.Status -ne 'Valid' -or -not $sig.SignerCertificate -or $sig.SignerCertificate.Subject -notmatch 'O=Microsoft Corporation') {
    foreach ($n in $files.Keys) { Remove-Item (Join-Path $Dest $n) -Force -ErrorAction SilentlyContinue }
    Write-Host "$name is not validly signed by Microsoft Corporation (status $($sig.Status)); removed the WebView2 DLLs. Nothing was installed for the desktop host."
    exit 1
  }
  Unblock-File $target
}
Write-Host "WebView2 SDK DLLs copied to $Dest ($($stale -join ', '))"
exit 0
