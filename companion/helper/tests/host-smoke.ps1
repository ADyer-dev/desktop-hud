<#
  End-to-end smoke run of HudHost.exe against a throwaway fixture server (smoke-server.mjs), never
  the companion. The host runs on the monitor named in $monitorName, never on the primary monitor.
  Four runs, all within 20 s:
    1. normal start: config, monitor, WebView2, the page loads with the injected token, a
       navigation away is blocked, a page message that is not a menu request is ignored, and
       --exit-after-ms ends the run with code 0
    2. the "companion" pid exits: the host exits
    3. stdin closes: the host exits
    4. a bad config line: one fatal line, exit code 2
  Safety:
    - pre-flight: MonitorSmoke (console only, no window) must resolve $monitorName without a
      fallback, and that monitor must not overlap the primary monitor. Else: abort before any
      window exists.
    - guard, every 100 ms while a host runs: the foreground window must stay the one from before
      the host started, and no visible HudHost window may overlap the primary monitor. Else: kill
      every process this script started, FAIL, exit 1.
    - the whole run stops at 20 s the same way.
  Prints ok/FAIL per check. Exit 0 = every check passed. The host window sits at the bottom of
  the z-order on $monitorName, under your windows. Sends no input.
    powershell -NoProfile -ExecutionPolicy Bypass -File companion/helper/tests/host-smoke.ps1
#>
$ErrorActionPreference = 'Stop'
$monitorName = 'MSI MP165 E6'
$maxRunMs = 20000
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$helper = Split-Path -Parent $here
$exe = Join-Path $helper 'HudHost.exe'
$udf = [IO.Path]::GetFullPath((Join-Path $helper '..\data\webview2'))
$node = (Get-Command node -ErrorAction SilentlyContinue | Select-Object -First 1).Source
if (-not $node) { $node = 'C:\dev\desktop-hud\companion\runtime\node\node.exe' }
$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$failed = 0
$started = New-Object Collections.Generic.List[Diagnostics.Process]

Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

/// <summary>Read-only window facts for the smoke guard. Sends no input and changes no window.</summary>
public static class SmokeGuard
{
    [StructLayout(LayoutKind.Sequential)] struct RECT { public int Left, Top, Right, Bottom; }
    delegate bool EnumProc(IntPtr hwnd, IntPtr lParam);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc fn, IntPtr lParam);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hwnd, out RECT r);
    [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);

    /// <summary>The foreground window handle.</summary>
    /// <returns>The handle as a number (0 when none).</returns>
    public static long Foreground() { return GetForegroundWindow().ToInt64(); }

    /// <summary>Physical-pixel rectangles of every visible top-level window of one process.</summary>
    /// <param name="pid">The process id.</param>
    /// <returns>Rectangles as left, top, right, bottom.</returns>
    public static List<int[]> VisibleRects(int pid)
    {
        var list = new List<int[]>();
        IntPtr old = SetThreadDpiAwarenessContext(new IntPtr(-4)); // per-monitor v2: physical pixels
        try {
            EnumWindows(delegate (IntPtr h, IntPtr l) {
                uint owner;
                GetWindowThreadProcessId(h, out owner);
                RECT r;
                if (owner == (uint)pid && IsWindowVisible(h) && GetWindowRect(h, out r)) list.Add(new[] { r.Left, r.Top, r.Right, r.Bottom });
                return true;
            }, IntPtr.Zero);
        }
        finally { if (old != IntPtr.Zero) SetThreadDpiAwarenessContext(old); }
        return list;
    }
}
'@

function Check([string]$name, [bool]$ok) {
  if ($ok) { Write-Host "ok   $name" } else { Write-Host "FAIL $name"; $script:failed++ }
}

# true when two left,top,right,bottom rectangles share at least one pixel
function Test-Overlap($a, $b) {
  return ($a[0] -lt $b[2]) -and ($b[0] -lt $a[2]) -and ($a[1] -lt $b[3]) -and ($b[1] -lt $a[3])
}

# parses "l,t,r,b" into four ints
function ConvertTo-Rect([string]$text) {
  return @($text.Split(',') | ForEach-Object { [int]$_ })
}

# starts a process with piped stdin and stdout, no window (stderr stays on this console)
function Start-Piped([string]$file, [string]$arguments) {
  $psi = New-Object Diagnostics.ProcessStartInfo $file, $arguments
  $psi.UseShellExecute = $false
  $psi.RedirectStandardInput = $true
  $psi.RedirectStandardOutput = $true
  $psi.StandardOutputEncoding = New-Object Text.UTF8Encoding $false
  $psi.CreateNoWindow = $true
  $p = [Diagnostics.Process]::Start($psi)
  $script:started.Add($p)
  return $p
}

# kills every process this script started and every WebView2 process on the smoke profile
function Stop-Everything {
  foreach ($p in $script:started) { try { if (-not $p.HasExited) { $p.Kill() } } catch { } }
  $deadline = (Get-Date).AddSeconds(5)
  do {
    $left = @(Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe'" -ErrorAction SilentlyContinue |
      Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf($udf, [StringComparison]::OrdinalIgnoreCase) -ge 0 })
    if ($left.Count -eq 0) { break }
    Start-Sleep -Milliseconds 250
  } while ((Get-Date) -lt $deadline)
  $left | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  return $left.Count
}

# the guard tripped: stop everything now and fail the run
function Stop-Unsafe([string]$why) {
  $n = Stop-Everything
  Write-Host "FAIL guard: $why; every started process was killed (webview2 left: $n)"
  exit 1
}

# collects a host's stdout lines until it closes stdout or $ms pass, checking the guard every 100 ms
function Watch-Host($proc, [int]$ms, [long]$foreground) {
  $lines = New-Object Collections.Generic.List[string]
  $deadline = (Get-Date).AddMilliseconds($ms)
  $task = $proc.StandardOutput.ReadLineAsync()
  while ((Get-Date) -lt $deadline) {
    if ($script:clock.ElapsedMilliseconds -gt $maxRunMs) { Stop-Unsafe "the smoke ran longer than $maxRunMs ms" }
    $now = [SmokeGuard]::Foreground()
    if ($now -ne $foreground) { Stop-Unsafe "the foreground window changed from $foreground to $now while HudHost ran" }
    if (-not $proc.HasExited) {
      foreach ($r in [SmokeGuard]::VisibleRects($proc.Id)) {
        if (Test-Overlap $r $script:forbidden) { Stop-Unsafe ("a HudHost window (" + ($r -join ',') + ") overlaps the primary monitor") }
      }
    }
    if (-not $task.Wait(100)) { continue }
    if ($null -eq $task.Result) { break }
    $lines.Add($task.Result)
    $task = $proc.StandardOutput.ReadLineAsync()
  }
  return ,$lines
}

# collects stdout lines of a process that is not a host until $ms pass
function Read-Lines($proc, [int]$ms) {
  $lines = New-Object Collections.Generic.List[string]
  $deadline = (Get-Date).AddMilliseconds($ms)
  $task = $proc.StandardOutput.ReadLineAsync()
  while ((Get-Date) -lt $deadline) {
    if (-not $task.Wait(100)) { continue }
    if ($null -eq $task.Result) { break }
    $lines.Add($task.Result)
    $task = $proc.StandardOutput.ReadLineAsync()
  }
  return ,$lines
}

# parses JSON lines, skipping anything else
function ConvertFrom-Lines($lines) {
  return @($lines | ForEach-Object { try { $_ | ConvertFrom-Json } catch { $null } } | Where-Object { $_ })
}

# starts HudHost with arguments, writes one config line on its stdin; returns the host and the foreground before it
function Start-HudHost([string]$arguments, [string]$configLine) {
  $fg = [SmokeGuard]::Foreground()
  $h = Start-Piped $exe $arguments
  $h.StandardInput.WriteLine($configLine)
  $h.StandardInput.Flush()
  return @($h, $fg)
}

# the config line for $monitorName with a companion pid
function Get-ConfigLine([int]$companionPid) {
  return '{"port":' + $port + ',"token":"smoketoken","monitor":"' + $monitorName + '","pid":' + $companionPid + '}'
}

if (-not (Test-Path $exe)) { Write-Host "FAIL HudHost.exe is missing at $exe (compile it first)"; exit 1 }

# pre-flight: resolve the monitor with the host's own code, before any window exists
$probeExe = Join-Path $env:TEMP 'hud-host-smoke-monitors.exe'
& $csc -nologo -warnaserror+ -target:exe -platform:x64 "-out:$probeExe" (Join-Path $helper 'DisplayMonitors.cs') (Join-Path $helper 'HostLogic.cs') (Join-Path $here 'MonitorSmoke.cs')
if ($LASTEXITCODE -ne 0) { Write-Host 'FAIL pre-flight: MonitorSmoke did not compile'; exit 1 }
$mon = ConvertFrom-Lines (& $probeExe)
$primary = @($mon | Where-Object { $_.t -eq 'monitor' -and $_.primary -eq $true }) | Select-Object -First 1
$target = @($mon | Where-Object { $_.t -eq 'monitor' -and $_.name -eq $monitorName }) | Select-Object -First 1
$choice = @($mon | Where-Object { $_.t -eq 'choice' -and $_.setting -eq $monitorName }) | Select-Object -First 1
if (-not $primary -or -not $target -or -not $choice -or $choice.log -ne '' -or $choice.picked -ne $monitorName) {
  Write-Host "FAIL pre-flight: monitor `"$monitorName`" is not connected or would fall back to the primary; no host was started"
  exit 1
}
$script:forbidden = ConvertTo-Rect $primary.rect
if (Test-Overlap (ConvertTo-Rect $target.rect) $script:forbidden) {
  Write-Host "FAIL pre-flight: `"$monitorName`" ($($target.rect)) overlaps the primary monitor ($($primary.rect)); no host was started"
  exit 1
}
Write-Host "pre-flight: host monitor $monitorName at $($target.rect); primary $($primary.rect) is off limits"

$srv = Start-Piped $node ('"' + (Join-Path $here 'smoke-server.mjs') + '"')
$first = $srv.StandardOutput.ReadLineAsync()
if (-not $first.Wait(5000)) { Write-Host 'FAIL the fixture server did not start'; [void](Stop-Everything); exit 1 }
$port = ($first.Result | ConvertFrom-Json).port
$script:clock = [Diagnostics.Stopwatch]::StartNew()
$activated = 0
try {
  # run 1: normal start
  $h, $fg = Start-HudHost '--exit-after-ms 7000' (Get-ConfigLine $PID)
  $st = ConvertFrom-Lines (Watch-Host $h 10000 $fg)
  $exited = $h.WaitForExit(3000)
  $activated += @($st | Where-Object { $_.t -eq 'activated' }).Count
  Check 'run 1: the config line is echoed' (@($st | Where-Object { $_.t -eq 'config' -and $_.port -eq $port }).Count -eq 1)
  Check "run 1: the host is placed on $monitorName" (@($st | Where-Object { $_.t -eq 'monitor' -and $_.name -eq $monitorName }).Count -ge 1 -and @($st | Where-Object { $_.t -eq 'monitor' -and $_.name -ne $monitorName }).Count -eq 0)
  Check 'run 1: WebView2 started' (@($st | Where-Object { $_.t -eq 'webview' }).Count -eq 1)
  Check 'run 1: the page loaded' (@($st | Where-Object { $_.t -eq 'nav' -and $_.ok -eq $true }).Count -ge 1)
  Check 'run 1: the z-order state is reported' (@($st | Where-Object { $_.t -eq 'zorder' -and $_.state -ne 'shell-absent' }).Count -ge 1)
  Check 'run 1: a message that is not a menu request is ignored' (@($st | Where-Object { $_.t -eq 'ignored' }).Count -eq 1)
  Check 'run 1: navigation to another origin is blocked' (@($st | Where-Object { $_.t -eq 'blocked' -and $_.what -eq 'navigation' }).Count -ge 1)
  Check 'run 1: no fatal line' (@($st | Where-Object { $_.t -eq 'fatal' }).Count -eq 0)
  Check 'run 1: --exit-after-ms ends the run with code 0' ($exited -and $h.ExitCode -eq 0 -and @($st | Where-Object { $_.t -eq 'exit' -and $_.reason -eq 'exit-after-ms elapsed' }).Count -eq 1)
  $reports = @(ConvertFrom-Lines (Read-Lines $srv 500) | Where-Object { $_.report })
  Check 'run 1: the page got the token from the injected script, not the url' (@($reports | Where-Object { $_.report.token -eq 'true' -and $_.report.search -eq '?host=desktop' }).Count -ge 1)

  # run 2: the companion pid exits (the fake companion is a windowless node process)
  $fake = Start-Piped $node '-e "setTimeout(() => {}, 3000)"'
  $sw = [Diagnostics.Stopwatch]::StartNew()
  $h, $fg = Start-HudHost '--exit-after-ms 15000' (Get-ConfigLine $fake.Id)
  $st = ConvertFrom-Lines (Watch-Host $h 6000 $fg)
  $exited = $h.WaitForExit(2000)
  $activated += @($st | Where-Object { $_.t -eq 'activated' }).Count
  Check 'run 2: the host exits when the companion pid exits' ($exited -and $sw.Elapsed.TotalSeconds -lt 6 -and @($st | Where-Object { $_.t -eq 'exit' -and $_.reason -eq 'companion exited' }).Count -eq 1)

  # run 3: stdin closes
  $h, $fg = Start-HudHost '--exit-after-ms 15000' (Get-ConfigLine $PID)
  Start-Sleep -Milliseconds 500
  $h.StandardInput.Close()
  $st = ConvertFrom-Lines (Watch-Host $h 3000 $fg)
  $exited = $h.WaitForExit(2000)
  $activated += @($st | Where-Object { $_.t -eq 'activated' }).Count
  Check 'run 3: the host exits when stdin closes' ($exited -and @($st | Where-Object { $_.t -eq 'exit' -and $_.reason -eq 'stdin closed' }).Count -eq 1)

  # run 4: a bad config line (the host exits before any window exists)
  $h, $fg = Start-HudHost '' '{"port":0,"token":"smoketoken","pid":1}'
  $st = ConvertFrom-Lines (Watch-Host $h 3000 $fg)
  $exited = $h.WaitForExit(2000)
  Check 'run 4: a bad config line gives one fatal line and exit code 2' ($exited -and $h.ExitCode -eq 2 -and @($st | Where-Object { $_.t -eq 'fatal' -and $_.message -match 'port' }).Count -eq 1)

  Check 'no run activated the host window' ($activated -eq 0)
} finally {
  $n = Stop-Everything
  Write-Host "webview2 processes left after the cleanup wait: $n"
}
exit [int]($failed -gt 0)
