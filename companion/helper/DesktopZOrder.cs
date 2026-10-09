// DesktopZOrder: keeps the HUD at the back of the desktop, a port of Rainmeter's "on desktop"
// method (rainmeter Library/System.cpp and Skin.cpp, master read 2026-09-30; the Win+D fix for
// 24H2 is commit b1128fb21e, released in 4.5.22).
//
//   1. a hidden reference window (WS_POPUP | WS_DISABLED, WS_EX_TOOLWINDOW, never shown), like
//      Rainmeter's "RainmeterSystem" window, is re-pinned to HWND_BOTTOM before every HUD move
//   2. pin = SetWindowPos(HWND_BOTTOM, ZPOS_FLAGS). on build 26200 that lands directly above
//      Progman (the shell window stays last): the pinned state
//   3. show-desktop probe: the icon host (HostLogic.ChooseIconHost) above the reference window =
//      show-desktop. entering it places the HUD directly above the icon host (visible, clickable;
//      apps opened meanwhile stay above it); leaving it pins the HUD to the bottom again
//   4. the probe runs on a timer (250 ms, 100 ms while in show-desktop) and in a burst of up to 5
//      probes 2 ms apart when the shell window becomes the foreground window
//   5. explorer restart: no shell = keep probing; a new shell window = pin again, probe again
//
// HostWindow.cs adds the other half: its WM_WINDOWPOSCHANGING guard adds SWP_NOZORDER to every
// z-order change it did not start. Our own calls use SWP_NOSENDCHANGING, so the guard never sees them.
// smoke run: tests/ZOrderSmoke.cs

using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using Timer = System.Windows.Forms.Timer;

/// <summary>Pins one window to the bottom of the z-order and follows show-desktop and Explorer restarts. UI thread only.</summary>
sealed class DesktopZOrder : IDisposable
{
    const uint SWP_NOSIZE = 0x0001, SWP_NOMOVE = 0x0002, SWP_NOACTIVATE = 0x0010, SWP_NOOWNERZORDER = 0x0200, SWP_NOSENDCHANGING = 0x0400;
    // Rainmeter's ZPOS_FLAGS (System.cpp:23)
    const uint ZPOS_FLAGS = SWP_NOMOVE | SWP_NOSIZE | SWP_NOOWNERZORDER | SWP_NOACTIVATE | SWP_NOSENDCHANGING;
    const uint GW_HWNDNEXT = 2, GW_HWNDPREV = 3;
    const uint EVENT_SYSTEM_FOREGROUND = 0x0003, WINEVENT_OUTOFCONTEXT = 0x0000, WINEVENT_SKIPOWNPROCESS = 0x0002;
    const int MaxWalk = 10000; // z-order walks stop here even if the list changes under them
    static readonly IntPtr HWND_TOP = IntPtr.Zero, HWND_BOTTOM = new IntPtr(1);

    delegate void WinEventProc(IntPtr hook, uint evt, IntPtr hwnd, int idObject, int idChild, uint thread, uint time);

    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int cx, int cy, uint flags);
    [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr hwnd, uint cmd);
    [DllImport("user32.dll")] static extern IntPtr GetTopWindow(IntPtr parent);
    [DllImport("user32.dll")] static extern IntPtr GetShellWindow();
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr FindWindowEx(IntPtr parent, IntPtr after, string className, string title);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr hwnd, StringBuilder name, int max);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll")] static extern IntPtr SetWinEventHook(uint min, uint max, IntPtr module, WinEventProc fn, uint pid, uint tid, uint flags);
    [DllImport("user32.dll")] static extern bool UnhookWinEvent(IntPtr hook);

    readonly IntPtr hud;
    readonly Action<string> emit;
    readonly ReferenceWindow reference = new ReferenceWindow();
    readonly Timer timer = new Timer();
    readonly WinEventProc foregroundProc; // kept in a field: the hook calls it for the process lifetime
    IntPtr foregroundHook;
    IntPtr lastShell;
    DesktopState state = DesktopState.ShellAbsent;
    bool reported;

    /// <summary>Prepares z-order handling for one window. Nothing moves until <see cref="Start"/>.</summary>
    /// <param name="hud">The window to keep at the back (the HUD form's handle).</param>
    /// <param name="emit">Writes one JSON status line; state changes go out as {"t":"zorder","state":...}.</param>
    /// <example>var z = new DesktopZOrder(Handle, HudHost.Emit); z.Start();</example>
    public DesktopZOrder(IntPtr hud, Action<string> emit)
    {
        this.hud = hud;
        this.emit = emit;
        foregroundProc = OnForeground;
        timer.Tick += OnTick;
    }

    /// <summary>The last probed state.</summary>
    public DesktopState State { get { return state; } }

    /// <summary>The hidden reference window (for the smoke run).</summary>
    public IntPtr ReferenceHandle { get { return reference.Handle; } }

    /// <summary>Pins, probes once, then starts the probe timer and the foreground hook.</summary>
    /// <example>zorder.Start(); // from the form's OnShown</example>
    public void Start()
    {
        PinBottom();
        Probe();
        timer.Interval = HostLogic.ProbeIntervalMs(state);
        timer.Start();
        foregroundHook = SetWinEventHook(EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND, IntPtr.Zero, foregroundProc, 0, 0, WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS);
    }

    /// <summary>Re-pins the reference window, then the HUD, to HWND_BOTTOM.</summary>
    /// <example>zorder.PinBottom();</example>
    public void PinBottom()
    {
        Pin(reference.Handle);
        Pin(hud);
    }

    /// <summary>Puts the HUD back where the current state wants it (after a restore from minimize).</summary>
    /// <example>zorder.Reapply();</example>
    public void Reapply()
    {
        PinBottom();
        Probe();
    }

    /// <summary>One probe: finds the shell and the icon host, decides the state, moves the HUD on a change.</summary>
    /// <example>zorder.Probe();</example>
    public void Probe()
    {
        IntPtr shell = GetShellWindow();
        long iconHost = 0;
        if (shell != IntPtr.Zero && ClassOf(shell) == "Progman") {
            uint shellPid = ProcessOf(shell);
            iconHost = HostLogic.ChooseIconHost(Facts(shell, shellPid), WorkerWFacts(shellPid));
        }
        DesktopState next = HostLogic.ProbeState(ZOrder(), reference.Handle.ToInt64(), iconHost);
        if (next != DesktopState.ShellAbsent && shell != lastShell) {
            // a new shell window (first probe, or explorer restarted): pin again, then look again
            lastShell = shell;
            PinBottom();
            next = HostLogic.ProbeState(ZOrder(), reference.Handle.ToInt64(), iconHost);
        }
        if (next == DesktopState.ShellAbsent) lastShell = IntPtr.Zero;
        if (next == DesktopState.ShowDesktop) {
            if (state != DesktopState.ShowDesktop) Pin(reference.Handle);
            PlaceAbove(new IntPtr(iconHost));
        } else if (next == DesktopState.Normal && state == DesktopState.ShowDesktop) {
            PinBottom();
        }
        if (next != state || !reported) {
            state = next;
            reported = true;
            timer.Interval = HostLogic.ProbeIntervalMs(next);
            emit(HostLogic.Status("zorder", "state", HostLogic.StateName(next)));
        }
    }

    /// <summary>Stops the timer and the hook and destroys the reference window.</summary>
    public void Dispose()
    {
        timer.Stop();
        timer.Dispose();
        if (foregroundHook != IntPtr.Zero) { UnhookWinEvent(foregroundHook); foregroundHook = IntPtr.Zero; }
        reference.DestroyHandle();
    }

    /// <summary>Probe timer tick.</summary>
    /// <param name="sender">The timer.</param>
    /// <param name="e">Event data.</param>
    void OnTick(object sender, EventArgs e) { Probe(); }

    /// <summary>EVENT_SYSTEM_FOREGROUND: when the shell window comes to the front, probe up to 5 times, 2 ms apart (Progman moves a few ms after the event).</summary>
    /// <param name="hook">The hook.</param>
    /// <param name="evt">The event.</param>
    /// <param name="hwnd">The new foreground window.</param>
    /// <param name="idObject">Object id.</param>
    /// <param name="idChild">Child id.</param>
    /// <param name="thread">Thread id.</param>
    /// <param name="time">Event time.</param>
    void OnForeground(IntPtr hook, uint evt, IntPtr hwnd, int idObject, int idChild, uint thread, uint time)
    {
        if (hwnd != GetShellWindow()) return;
        DesktopState before = state;
        for (int i = 0; i < 5; i++) {
            Probe();
            if (state != before) return;
            Thread.Sleep(2);
        }
    }

    /// <summary>Pins one window to HWND_BOTTOM.</summary>
    /// <param name="window">The window.</param>
    static void Pin(IntPtr window)
    {
        SetWindowPos(window, HWND_BOTTOM, 0, 0, 0, 0, ZPOS_FLAGS);
    }

    /// <summary>Places the HUD directly above the icon host; does nothing when it is already there.</summary>
    /// <param name="iconHost">The icon host window.</param>
    void PlaceAbove(IntPtr iconHost)
    {
        IntPtr prev = GetWindow(iconHost, GW_HWNDPREV);
        if (prev == hud) return;
        SetWindowPos(hud, prev == IntPtr.Zero ? HWND_TOP : prev, 0, 0, 0, 0, ZPOS_FLAGS);
    }

    /// <summary>Every top-level window, top of the z-order first.</summary>
    /// <returns>The handles as numbers.</returns>
    static List<long> ZOrder()
    {
        var list = new List<long>();
        IntPtr h = GetTopWindow(IntPtr.Zero);
        for (int i = 0; h != IntPtr.Zero && i < MaxWalk; i++) {
            list.Add(h.ToInt64());
            h = GetWindow(h, GW_HWNDNEXT);
        }
        return list;
    }

    /// <summary>Facts about Progman or a WorkerW.</summary>
    /// <param name="window">The window.</param>
    /// <param name="shellPid">The shell window's process id.</param>
    /// <returns>The facts.</returns>
    static ShellWindowFacts Facts(IntPtr window, uint shellPid)
    {
        return new ShellWindowFacts {
            Handle = window.ToInt64(),
            Visible = IsWindowVisible(window),
            InShellProcess = ProcessOf(window) == shellPid,
            HasDefView = FindWindowEx(window, IntPtr.Zero, "SHELLDLL_DefView", null) != IntPtr.Zero,
        };
    }

    /// <summary>Facts about every top-level WorkerW.</summary>
    /// <param name="shellPid">The shell window's process id.</param>
    /// <returns>The facts, in FindWindowEx order.</returns>
    static List<ShellWindowFacts> WorkerWFacts(uint shellPid)
    {
        var list = new List<ShellWindowFacts>();
        IntPtr w = IntPtr.Zero;
        for (int i = 0; i < MaxWalk; i++) {
            w = FindWindowEx(IntPtr.Zero, w, "WorkerW", null);
            if (w == IntPtr.Zero) break;
            list.Add(Facts(w, shellPid));
        }
        return list;
    }

    /// <summary>The process that owns a window.</summary>
    /// <param name="window">The window.</param>
    /// <returns>The process id.</returns>
    static uint ProcessOf(IntPtr window)
    {
        uint pid;
        GetWindowThreadProcessId(window, out pid);
        return pid;
    }

    /// <summary>A window's class name.</summary>
    /// <param name="window">The window.</param>
    /// <returns>The class name, e.g. "Progman".</returns>
    static string ClassOf(IntPtr window)
    {
        var name = new StringBuilder(64);
        GetClassName(window, name, name.Capacity);
        return name.ToString();
    }

    /// <summary>The hidden reference window (Rainmeter System.cpp:55-73): WS_POPUP | WS_DISABLED, WS_EX_TOOLWINDOW, never shown.</summary>
    sealed class ReferenceWindow : NativeWindow
    {
        const int WS_POPUP = unchecked((int)0x80000000), WS_DISABLED = 0x08000000, WS_EX_TOOLWINDOW = 0x00000080;

        /// <summary>Creates the window handle.</summary>
        public ReferenceWindow()
        {
            var cp = new CreateParams();
            cp.Caption = "HudHost reference";
            cp.Style = WS_POPUP | WS_DISABLED;
            cp.ExStyle = WS_EX_TOOLWINDOW;
            CreateHandle(cp);
        }
    }
}
