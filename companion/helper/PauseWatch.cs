// PauseWatch: decides when the HUD stops drawing (HostLogic.PauseReason): a window covers the HUD
// monitor's work area, the session is locked, or the console display is off. It collects plain
// window facts for the pure rule, re-checks on foreground and window location changes (coalesced
// to one check per 100 ms) and on a 1 s poll, and reports each change once. HostWindow owns the
// session and power notifications and forwards them with SetLocked / SetDisplayOff.
// smoke run: tests/PauseSmoke.cs

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;

/// <summary>Watches for the pause conditions and reports changes. UI thread only.</summary>
sealed class PauseWatch : IDisposable
{
    const uint EVENT_SYSTEM_FOREGROUND = 0x0003, EVENT_OBJECT_LOCATIONCHANGE = 0x800B;
    const uint WINEVENT_OUTOFCONTEXT = 0x0000, WINEVENT_SKIPOWNPROCESS = 0x0002;
    const int GWL_EXSTYLE = -20, DWMWA_CLOAKED = 14, OBJID_WINDOW = 0, CHILDID_SELF = 0;
    const uint LWA_ALPHA = 0x00000002;

    [StructLayout(LayoutKind.Sequential)] struct RECT { public int Left, Top, Right, Bottom; }
    delegate bool EnumWindowsProc(IntPtr hwnd, IntPtr lParam);
    delegate void WinEventProc(IntPtr hook, uint evt, IntPtr hwnd, int idObject, int idChild, uint thread, uint time);

    [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowsProc fn, IntPtr lParam);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);
    [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr hwnd, int index);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr hwnd, StringBuilder name, int max);
    [DllImport("user32.dll")] static extern bool GetLayeredWindowAttributes(IntPtr hwnd, out uint key, out byte alpha, out uint flags);
    [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr hwnd, int attribute, out int value, int size);
    [DllImport("user32.dll")] static extern IntPtr SetWinEventHook(uint min, uint max, IntPtr module, WinEventProc fn, uint pid, uint tid, uint flags);
    [DllImport("user32.dll")] static extern bool UnhookWinEvent(IntPtr hook);

    readonly Action<string> changed;
    readonly uint ownPid;
    readonly WinEventProc eventProc; // kept in a field: the hooks call it for the process lifetime
    readonly Timer poll = new Timer();
    readonly Timer soon = new Timer();
    IntPtr foregroundHook, locationHook;
    ScreenRect workArea;
    bool locked, displayOff, running;
    string reason;

    /// <summary>Prepares a watch; nothing is checked until <see cref="Start"/>.</summary>
    /// <param name="changed">Called with the new reason ("covered", "locked", "display-off") or null when the HUD should draw again.</param>
    /// <example>var pause = new PauseWatch(OnPauseChanged);</example>
    public PauseWatch(Action<string> changed)
    {
        this.changed = changed;
        using (var p = Process.GetCurrentProcess()) ownPid = (uint)p.Id;
        eventProc = OnWinEvent;
        poll.Interval = 1000;
        poll.Tick += OnPoll;
        soon.Interval = 100;
        soon.Tick += OnSoon;
    }

    /// <summary>Starts watching one work area: hooks, the 1 s poll and a first check.</summary>
    /// <param name="work">The HUD monitor's work area.</param>
    /// <example>pause.Start(monitor.Work);</example>
    public void Start(ScreenRect work)
    {
        workArea = work;
        running = true;
        foregroundHook = SetWinEventHook(EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND, IntPtr.Zero, eventProc, 0, 0, WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS);
        locationHook = SetWinEventHook(EVENT_OBJECT_LOCATIONCHANGE, EVENT_OBJECT_LOCATIONCHANGE, IntPtr.Zero, eventProc, 0, 0, WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS);
        poll.Start();
        Check();
    }

    /// <summary>Follows the HUD to another monitor.</summary>
    /// <param name="work">The new work area.</param>
    /// <example>pause.SetWorkArea(monitor.Work);</example>
    public void SetWorkArea(ScreenRect work) { workArea = work; Check(); }

    /// <summary>Session lock state from WM_WTSSESSION_CHANGE.</summary>
    /// <param name="on">True when locked.</param>
    /// <example>pause.SetLocked(true);</example>
    public void SetLocked(bool on) { locked = on; Check(); }

    /// <summary>Console display state from GUID_CONSOLE_DISPLAY_STATE.</summary>
    /// <param name="on">True when the display is off.</param>
    /// <example>pause.SetDisplayOff(false);</example>
    public void SetDisplayOff(bool on) { displayOff = on; Check(); }

    /// <summary>Runs the pause rule now and reports a change.</summary>
    /// <example>pause.Check();</example>
    public void Check()
    {
        if (!running) return;
        string next = HostLogic.PauseReason(Collect(ownPid), workArea, locked, displayOff);
        if (next == reason) return;
        reason = next;
        changed(next);
    }

    /// <summary>Collects facts about every visible top-level window, top of the z-order first.</summary>
    /// <param name="ownPid">HudHost's own process id (its windows never count).</param>
    /// <returns>The facts.</returns>
    /// <example>var facts = PauseWatch.Collect(pid);</example>
    public static List<WindowFacts> Collect(uint ownPid)
    {
        var list = new List<WindowFacts>();
        var name = new StringBuilder(256);
        EnumWindowsProc proc = delegate (IntPtr h, IntPtr l) {
            if (!IsWindowVisible(h)) return true;
            RECT r;
            GetWindowRect(h, out r);
            uint pid;
            GetWindowThreadProcessId(h, out pid);
            name.Length = 0;
            GetClassName(h, name, name.Capacity);
            int cloaked;
            bool isCloaked = DwmGetWindowAttribute(h, DWMWA_CLOAKED, out cloaked, 4) == 0 && cloaked != 0;
            int ex = GetWindowLong(h, GWL_EXSTYLE);
            int alpha = 255;
            uint key, flags;
            byte a;
            if ((ex & HostLogic.WS_EX_LAYERED) != 0 && GetLayeredWindowAttributes(h, out key, out a, out flags) && (flags & LWA_ALPHA) != 0) alpha = a;
            list.Add(new WindowFacts {
                Bounds = new ScreenRect(r.Left, r.Top, r.Right, r.Bottom),
                Visible = true,
                Minimized = IsIconic(h),
                Cloaked = isCloaked,
                Ours = pid == ownPid,
                ClassName = name.ToString(),
                ExStyle = ex,
                LayeredAlpha = alpha,
            });
            return true;
        };
        EnumWindows(proc, IntPtr.Zero);
        GC.KeepAlive(proc);
        return list;
    }

    /// <summary>Stops the hooks and timers.</summary>
    public void Dispose()
    {
        running = false;
        poll.Dispose();
        soon.Dispose();
        if (foregroundHook != IntPtr.Zero) { UnhookWinEvent(foregroundHook); foregroundHook = IntPtr.Zero; }
        if (locationHook != IntPtr.Zero) { UnhookWinEvent(locationHook); locationHook = IntPtr.Zero; }
    }

    /// <summary>WinEvent callback: schedules one check 100 ms out (window moves fire many events).</summary>
    /// <param name="hook">The hook.</param>
    /// <param name="evt">The event.</param>
    /// <param name="hwnd">The window.</param>
    /// <param name="idObject">Object id; only OBJID_WINDOW location changes count.</param>
    /// <param name="idChild">Child id; only CHILDID_SELF counts.</param>
    /// <param name="thread">Thread id.</param>
    /// <param name="time">Event time.</param>
    void OnWinEvent(IntPtr hook, uint evt, IntPtr hwnd, int idObject, int idChild, uint thread, uint time)
    {
        if (evt == EVENT_OBJECT_LOCATIONCHANGE && (idObject != OBJID_WINDOW || idChild != CHILDID_SELF)) return;
        if (!soon.Enabled) soon.Start();
    }

    /// <summary>The 1 s poll.</summary>
    /// <param name="sender">The timer.</param>
    /// <param name="e">Event data.</param>
    void OnPoll(object sender, EventArgs e) { Check(); }

    /// <summary>The coalesced check after window events.</summary>
    /// <param name="sender">The timer.</param>
    /// <param name="e">Event data.</param>
    void OnSoon(object sender, EventArgs e) { soon.Stop(); Check(); }
}
