# Makes an image the Windows lock screen picture for the current user.
#
#   powershell -ExecutionPolicy Bypass -File lockscreen.ps1 -Image <path>
#
# Uses the same WinRT call the Settings app makes (Windows.System.UserProfile.LockScreen), so
# it is per-user, needs no admin rights and works on Home editions, unlike the group-policy
# registry route. Windows keeps its own copy of the file, so the source may change afterwards.
# Windows Spotlight is switched off, otherwise it keeps rotating its own pictures over this one,
# and so is the "fun facts, tips" overlay. The clock, day name and date are the lock screen's
# own and stay on. Requires Windows PowerShell 5.1 (WinRT projection; pwsh 7 has none).
param([Parameter(Mandatory = $true)][string]$Image)
$ErrorActionPreference = 'Stop'

$Image = (Resolve-Path -LiteralPath $Image).Path
if (-not (Test-Path -LiteralPath $Image -PathType Leaf)) { throw "not a file: $Image" }

# winrt projection: load the types, then a bridge from IAsyncOperation/IAsyncAction to Task
[Windows.System.UserProfile.LockScreen, Windows.System.UserProfile, ContentType = WindowsRuntime] | Out-Null
[Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime] | Out-Null
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$methods = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 }
$asTaskOp = ($methods | Where-Object { $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' })[0]
$asTaskAction = ($methods | Where-Object { $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncAction' })[0]

$fileOp = [Windows.Storage.StorageFile]::GetFileFromPathAsync($Image)
$fileTask = $asTaskOp.MakeGenericMethod([Windows.Storage.StorageFile]).Invoke($null, @($fileOp))
$fileTask.Wait(-1) | Out-Null
$file = $fileTask.Result

# spotlight off first: while it is on, the picture set below is not what the lock screen shows
$cdm = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\ContentDeliveryManager'
Set-ItemProperty -Path $cdm -Name RotatingLockScreenEnabled -Value 0 -Type DWord
Set-ItemProperty -Path $cdm -Name RotatingLockScreenOverlayEnabled -Value 0 -Type DWord
Set-ItemProperty -Path $cdm -Name 'SubscribedContent-338387Enabled' -Value 0 -Type DWord

$setTask = $asTaskAction.Invoke($null, @([Windows.System.UserProfile.LockScreen]::SetImageFileAsync($file)))
$setTask.Wait(-1) | Out-Null

Write-Output "lock screen set to $Image"
