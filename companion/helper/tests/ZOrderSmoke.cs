// smoke run for DesktopZOrder.cs: pins a small test window (not the HUD) to the bottom of the
// z-order, lets the probe run for 1.5 s, prints what it found as JSON and exits within 5 s.
// Expected on build 26200: state "normal", the window directly above Progman (the shell window)
// and directly below the hidden reference window.
//   compiled and run by the commands in the implementation plan (Task 2.6), exe in %TEMP%

using System;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Windows.Forms;

/// <summary>Entry point of the z-order smoke run.</summary>
static class ZOrderSmoke
{
    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr context);

    /// <summary>Runs the test window until its timer ends the run.</summary>
    /// <returns>0 when the probe found the shell, else 1.</returns>
    [STAThread]
    static int Main()
    {
        SetProcessDpiAwarenessContext(new IntPtr(-4));
        var form = new ZOrderSmokeForm();
        Application.Run(form);
        return form.ExitCode;
    }
}

/// <summary>A 160x90 grey tool window used only by the smoke run.</summary>
sealed class ZOrderSmokeForm : Form
{
    const uint GW_HWNDNEXT = 2, GW_HWNDPREV = 3;
    [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr hwnd, uint cmd);
    [DllImport("user32.dll")] static extern IntPtr GetShellWindow();

    readonly Timer done = new Timer();
    DesktopZOrder zorder;

    /// <summary>The process exit code, set when the run ends.</summary>
    public int ExitCode = 1;

    /// <summary>Creates the test window at (100,100) on the primary monitor.</summary>
    public ZOrderSmokeForm()
    {
        FormBorderStyle = FormBorderStyle.None;
        ShowInTaskbar = false;
        StartPosition = FormStartPosition.Manual;
        Bounds = new Rectangle(100, 100, 160, 90);
        BackColor = Color.DimGray;
        done.Interval = 1500;
        done.Tick += OnDone;
    }

    /// <summary>Never steals focus on the first show.</summary>
    protected override bool ShowWithoutActivation { get { return true; } }

    /// <summary>A tool window, like the HUD.</summary>
    protected override CreateParams CreateParams
    {
        get { var p = base.CreateParams; p.ExStyle |= 0x80; return p; }
    }

    /// <summary>Starts the z-order handling once the window is visible.</summary>
    /// <param name="e">Event data.</param>
    protected override void OnShown(EventArgs e)
    {
        base.OnShown(e);
        zorder = new DesktopZOrder(Handle, Console.WriteLine);
        zorder.Start();
        done.Start();
    }

    /// <summary>Prints the result and closes.</summary>
    /// <param name="sender">The timer.</param>
    /// <param name="e">Event data.</param>
    void OnDone(object sender, EventArgs e)
    {
        done.Stop();
        bool nextIsShell = GetWindow(Handle, GW_HWNDNEXT) == GetShellWindow();
        bool prevIsReference = GetWindow(Handle, GW_HWNDPREV) == zorder.ReferenceHandle;
        Console.WriteLine(HostLogic.Status("smoke", "state", HostLogic.StateName(zorder.State), "nextIsShell", nextIsShell, "prevIsReference", prevIsReference));
        ExitCode = zorder.State == DesktopState.ShellAbsent ? 1 : 0;
        zorder.Dispose();
        Close();
    }
}
