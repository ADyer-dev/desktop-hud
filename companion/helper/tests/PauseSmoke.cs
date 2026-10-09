// smoke run for PauseWatch.cs: collects the live window facts, prints how many windows count for
// the pause rule and the pause reason for each monitor's work area, runs a PauseWatch for 1.5 s
// (hooks and timers on, nothing paused), then exits. Exit 0 when at least one window was seen.
//   compiled and run by the commands in the implementation plan (Task 2.8), exe in %TEMP%

using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Windows.Forms;

/// <summary>Entry point of the pause smoke run.</summary>
static class PauseSmoke
{
    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr context);

    /// <summary>Prints the facts summary and the reason per monitor, then runs a watch briefly.</summary>
    /// <returns>0 when windows were seen, else 1.</returns>
    [STAThread]
    static int Main()
    {
        SetProcessDpiAwarenessContext(new IntPtr(-4));
        uint pid;
        using (var p = Process.GetCurrentProcess()) pid = (uint)p.Id;
        var facts = PauseWatch.Collect(pid);
        int counted = 0;
        foreach (var f in facts) if (HostLogic.IsCounted(f)) counted++;
        Console.WriteLine(HostLogic.Status("facts", "visible", facts.Count, "counted", counted));
        foreach (Screen s in Screen.AllScreens) {
            var work = new ScreenRect(s.WorkingArea.Left, s.WorkingArea.Top, s.WorkingArea.Right, s.WorkingArea.Bottom);
            Console.WriteLine(HostLogic.Status("monitor", "gdi", s.DeviceName, "work", work.ToString(), "reason", HostLogic.PauseReason(facts, work, false, false) ?? ""));
        }
        var watch = new PauseWatch(PrintPause);
        Screen primary = Screen.PrimaryScreen;
        watch.Start(new ScreenRect(primary.WorkingArea.Left, primary.WorkingArea.Top, primary.WorkingArea.Right, primary.WorkingArea.Bottom));
        var stop = new Timer();
        stop.Interval = 1500;
        stop.Tick += delegate { stop.Stop(); watch.Dispose(); Application.ExitThread(); };
        stop.Start();
        Application.Run();
        Console.WriteLine(HostLogic.Status("done"));
        return facts.Count > 0 ? 0 : 1;
    }

    /// <summary>Prints a pause change.</summary>
    /// <param name="reason">The new reason, or null.</param>
    static void PrintPause(string reason)
    {
        Console.WriteLine(HostLogic.Status("pause", "why", reason ?? ""));
    }
}
