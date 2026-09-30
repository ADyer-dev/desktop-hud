// smoke run for DisplayMonitors.cs: prints one JSON status line per connected monitor and the
// monitor ChooseMonitor picks for "primary", "secondary" and "MSI MP165 E6". Not a unit test: it
// reads the live display configuration. Exits 0 when at least one monitor was listed.
//   compiled and run by the commands in the implementation plan (Task 2.5), exe in %TEMP%

using System;
using System.Runtime.InteropServices;

/// <summary>Entry point of the monitor smoke run.</summary>
static class MonitorSmoke
{
    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr context);

    /// <summary>Lists monitors and three choices as JSON lines.</summary>
    /// <returns>0 when at least one monitor is listed, else 1.</returns>
    static int Main()
    {
        SetProcessDpiAwarenessContext(new IntPtr(-4)); // per-monitor v2, as HudHost.cs: physical pixels
        var monitors = DisplayMonitors.List();
        foreach (var m in monitors) {
            Console.WriteLine(HostLogic.Status("monitor", "name", m.Name, "pnp", m.PnpId, "gdi", m.GdiName, "primary", m.IsPrimary,
                "rect", m.Bounds.ToString(), "work", m.Work.ToString()));
        }
        foreach (var setting in new[] { "primary", "secondary", "MSI MP165 E6" }) {
            MonitorChoice c = HostLogic.ChooseMonitor(monitors, setting);
            Console.WriteLine(HostLogic.Status("choice", "setting", setting, "picked", c.Monitor == null ? "" : HostLogic.DisplayName(c.Monitor), "log", c.Log ?? ""));
        }
        return monitors.Count > 0 ? 0 : 1;
    }
}
