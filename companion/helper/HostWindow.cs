// HostWindow: the HUD's window. A borderless form that fills one monitor's work area (the
// monitor minus taskbars; HostLogic.Placement), follows taskbar changes, is per-pixel
// transparent (WS_EX_NOREDIRECTIONBITMAP; --dwm-transparency switches to
// DwmExtendFrameIntoClientArea with a black background) and sits at the bottom of the z-order
// (DesktopZOrder.cs). It hosts WebView2 on http://127.0.0.1:<port>/?host=desktop. Every window
// style is set before the handle exists and never changed: a style change recreates the handle
// and blanks WebView2.
//
// the page gets the companion token from an injected script, never from the url. navigation,
// child frames, popups, permissions, downloads and page messages are locked down with the rules
// in HostLogic.cs. pause (PauseWatch.cs) hides the WebView2 control: the page's visibilityState
// goes to "hidden" and drawing stops; the companion keeps running.
// smoke run: tests/host-smoke.ps1

using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

/// <summary>The HUD's borderless, transparent, bottom-pinned window and its WebView2 view. UI thread only.</summary>
sealed class HostWindow : Form
{
    const int WM_SETTINGCHANGE = 0x001A, SPI_SETWORKAREA = 0x002F;
    const int WM_SIZE = 0x0005, WM_DRAWITEM = 0x002B, WM_MEASUREITEM = 0x002C, WM_WINDOWPOSCHANGING = 0x0046,
        WM_DISPLAYCHANGE = 0x007E, WM_SYSCOMMAND = 0x0112, WM_INITMENUPOPUP = 0x0117, WM_MENUCHAR = 0x0120,
        WM_POWERBROADCAST = 0x0218, WM_WTSSESSION_CHANGE = 0x02B1, WM_DPICHANGED = 0x02E0;
    const int SC_MINIMIZE = 0xF020, SC_CLOSE = 0xF060, SIZE_MINIMIZED = 1, SW_SHOWNOACTIVATE = 4;
    const int PBT_APMRESUMEAUTOMATIC = 0x0012, PBT_POWERSETTINGCHANGE = 0x8013;
    const int WTS_SESSION_LOCK = 0x7, WTS_SESSION_UNLOCK = 0x8, NOTIFY_FOR_THIS_SESSION = 0, DEVICE_NOTIFY_WINDOW_HANDLE = 0;
    const int WS_EX_TOOLWINDOW = 0x00000080, WS_EX_NOREDIRECTIONBITMAP = 0x00200000;
    const uint SWP_NOSIZE = 0x0001, SWP_NOMOVE = 0x0002, SWP_NOZORDER = 0x0004, SWP_NOACTIVATE = 0x0010,
        SWP_NOOWNERZORDER = 0x0200, SWP_NOSENDCHANGING = 0x0400;
    const int WM_ACTIVATE = 0x0006, WM_MOUSEACTIVATE = 0x0021, WA_INACTIVE = 0;
    const long UnresponsiveLogGapMs = 60000, ClickActivationGapMs = 1000;
    static readonly IntPtr HWND_BOTTOM = new IntPtr(1);
    static readonly Guid GUID_CONSOLE_DISPLAY_STATE = new Guid("6fe69556-704a-47a0-8f24-c28d936fda47");

    [StructLayout(LayoutKind.Sequential)] struct WINDOWPOS { public IntPtr hwnd, hwndInsertAfter; public int x, y, cx, cy; public uint flags; }
    [StructLayout(LayoutKind.Sequential)] struct POWERBROADCAST_SETTING { public Guid PowerSetting; public uint DataLength; public uint Data; }
    [StructLayout(LayoutKind.Sequential)] struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
    [StructLayout(LayoutKind.Sequential)] struct MARGINS { public int Left, Right, Top, Bottom; }

    [DllImport("user32.dll")] static extern int GetDpiForWindow(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hwnd, int cmd);
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int cx, int cy, uint flags);
    [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LASTINPUTINFO info);
    [DllImport("user32.dll")] static extern IntPtr RegisterPowerSettingNotification(IntPtr recipient, ref Guid setting, int flags);
    [DllImport("user32.dll")] static extern bool UnregisterPowerSettingNotification(IntPtr handle);
    [DllImport("wtsapi32.dll")] static extern bool WTSRegisterSessionNotification(IntPtr hwnd, int flags);
    [DllImport("wtsapi32.dll")] static extern bool WTSUnRegisterSessionNotification(IntPtr hwnd);
    [DllImport("dwmapi.dll")] static extern int DwmExtendFrameIntoClientArea(IntPtr hwnd, ref MARGINS margins);

    readonly HostConfig config;
    readonly HostOptions options;
    readonly string userDataDir;
    readonly Action<string> emit;
    readonly Stopwatch clock = Stopwatch.StartNew();
    readonly MessageGate gate = new MessageGate();
    readonly ReloadCap reloads = new ReloadCap();
    readonly DesktopMenu menu = new DesktopMenu();
    readonly PauseWatch pause;
    readonly MoveDebounce moves;
    readonly Timer navRetry = new Timer();
    readonly Timer moveCheck = new Timer();
    readonly Timer idleCheck = new Timer();
    MonitorInfo monitor;
    WebView2 view;
    DesktopZOrder zorder;
    string lastMonitorLog;
    bool guard, navFailed, paused, ignoredLogged, exiting;
    long lastUnresponsiveLogMs = -UnresponsiveLogGapMs;
    long lastClickMs = -ClickActivationGapMs;
    IntPtr powerNotify;

    /// <summary>Creates the window on the chosen monitor. Nothing is shown until Application.Run.</summary>
    /// <param name="config">The config from stdin.</param>
    /// <param name="options">The command line options.</param>
    /// <param name="choice">The monitor choice; its log line (if any) is emitted here.</param>
    /// <param name="userDataDir">The WebView2 user data folder (companion/data/webview2).</param>
    /// <param name="emit">Writes one JSON status line.</param>
    /// <example>Application.Run(new HostWindow(config, options, choice, folder, HudHost.Emit));</example>
    public HostWindow(HostConfig config, HostOptions options, MonitorChoice choice, string userDataDir, Action<string> emit)
    {
        this.config = config;
        this.options = options;
        this.userDataDir = userDataDir;
        this.emit = emit;
        monitor = choice.Monitor;
        lastMonitorLog = choice.Log;
        if (choice.Log != null) emit(HostLogic.Status("log", "message", choice.Log));
        moves = new MoveDebounce(HostLogic.MonitorKey(monitor));
        pause = new PauseWatch(OnPauseChanged);
        // every style before the handle exists; never changed afterwards
        FormBorderStyle = FormBorderStyle.None;
        ShowInTaskbar = false;
        StartPosition = FormStartPosition.Manual;
        MinimizeBox = false;
        MaximizeBox = false;
        ControlBox = false;
        AutoScaleMode = AutoScaleMode.None;
        Text = "Desktop HUD";
        BackColor = Color.Black;
        // the physical work area before the handle exists, so the window is created at that monitor's DPI
        Bounds = ToRectangle(HostLogic.Placement(monitor));
        view = NewView();
        Controls.Add(view);
        navRetry.Interval = 2000;
        navRetry.Tick += OnNavRetry;
        moveCheck.Interval = 500;
        moveCheck.Tick += OnMoveCheck;
        idleCheck.Interval = 5000;
        idleCheck.Tick += OnIdleCheck;
    }

    /// <summary>The first show neither activates nor raises the window.</summary>
    protected override bool ShowWithoutActivation { get { return true; } }

    /// <summary>WS_EX_TOOLWINDOW (no taskbar button, no Alt+Tab, survives Win+M) and WS_EX_NOREDIRECTIONBITMAP (per-pixel transparency that still takes clicks). Never WS_EX_NOACTIVATE.</summary>
    protected override CreateParams CreateParams
    {
        get {
            CreateParams p = base.CreateParams;
            p.ExStyle |= WS_EX_TOOLWINDOW;
            if (options == null || !options.DwmTransparency) p.ExStyle |= WS_EX_NOREDIRECTIONBITMAP;
            return p;
        }
    }

    /// <summary>Pins the still hidden window to the bottom with the guard on, registers for session and display notifications, applies the DWM fallback when asked.</summary>
    /// <param name="e">Event data.</param>
    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        // a new window sits at the top of the z-order and SW_SHOWNOACTIVATE shows it there, over a
        // fullscreen app on that monitor (which can drop out of fullscreen and minimize). pin the
        // hidden window to the bottom and turn the guard on, so the first show keeps that position
        SetWindowPos(Handle, HWND_BOTTOM, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOOWNERZORDER | SWP_NOSENDCHANGING);
        guard = true;
        if (options.DwmTransparency) {
            var m = new MARGINS { Left = -1, Right = -1, Top = -1, Bottom = -1 };
            DwmExtendFrameIntoClientArea(Handle, ref m);
        }
        WTSRegisterSessionNotification(Handle, NOTIFY_FOR_THIS_SESSION);
        Guid display = GUID_CONSOLE_DISPLAY_STATE;
        powerNotify = RegisterPowerSettingNotification(Handle, ref display, DEVICE_NOTIFY_WINDOW_HANDLE);
    }

    /// <summary>Starts WebView2: checks the runtime, creates the environment (3 tries), locks it down, injects the config and navigates.</summary>
    /// <param name="e">Event data.</param>
    protected override async void OnLoad(EventArgs e)
    {
        base.OnLoad(e);
        string runtime = null;
        try { runtime = CoreWebView2Environment.GetAvailableBrowserVersionString(null); }
        catch (WebView2RuntimeNotFoundException) { }
        if (string.IsNullOrEmpty(runtime)) {
            ExitHost(3, "the WebView2 runtime is missing: install the Evergreen WebView2 Runtime (https://go.microsoft.com/fwlink/p/?LinkId=2124703), then restart the companion");
            return;
        }
        CoreWebView2Environment env = await StartWebView();
        if (env == null) {
            ExitHost(1, "WebView2 did not start after 3 tries (an old browser process may still hold " + userDataDir + "); the companion restarts the host");
            return;
        }
        emit(HostLogic.Status("webview", "runtime", runtime));
        env.NewBrowserVersionAvailable += OnNewBrowserVersion;
        CoreWebView2 core = view.CoreWebView2;
        Lockdown(core);
        await core.AddScriptToExecuteOnDocumentCreatedAsync(HostLogic.ConfigScript(config.Port, config.Token));
        core.Navigate(HostLogic.HudUrl(config.Port));
    }

    /// <summary>Pins the window to the bottom, turns the z-order guard on, starts the pause watch and the smoke timer.</summary>
    /// <param name="e">Event data.</param>
    protected override void OnShown(EventArgs e)
    {
        base.OnShown(e);
        zorder = new DesktopZOrder(Handle, emit);
        zorder.Start();
        guard = true;
        EmitPlacement();
        pause.Start(monitor.Work);
        if (options.ExitAfterMs > 0) {
            var stop = new Timer();
            stop.Interval = (int)Math.Min(int.MaxValue, options.ExitAfterMs);
            stop.Tick += OnExitAfter;
            stop.Start();
        }
    }

    /// <summary>Unregisters notifications and stops the helpers (reached when the window is closed with WM_CLOSE).</summary>
    /// <param name="e">Event data.</param>
    protected override void OnFormClosed(FormClosedEventArgs e)
    {
        WTSUnRegisterSessionNotification(Handle);
        if (powerNotify != IntPtr.Zero) UnregisterPowerSettingNotification(powerNotify);
        pause.Dispose();
        if (zorder != null) zorder.Dispose();
        menu.Release();
        base.OnFormClosed(e);
    }

    /// <summary>The z-order guard, minimize and close refusal, menu forwarding, activation report, session, power, DPI, display and work area changes.</summary>
    /// <param name="m">The message.</param>
    protected override void WndProc(ref Message m)
    {
        switch (m.Msg) {
            case WM_WINDOWPOSCHANGING:
                if (guard) BlockZChange(m.LParam);
                break;
            case WM_SYSCOMMAND: {
                long cmd = m.WParam.ToInt64() & 0xFFF0;
                // Win+Down and Alt+F4 while the HUD has focus: the HUD only ends with the companion
                if (cmd == SC_MINIMIZE || cmd == SC_CLOSE) return;
                break;
            }
            case WM_INITMENUPOPUP:
            case WM_DRAWITEM:
            case WM_MEASUREITEM:
            case WM_MENUCHAR:
                if (menu.HandleMenuMessage(ref m)) return;
                break;
            case WM_MOUSEACTIVATE:
                lastClickMs = clock.ElapsedMilliseconds;
                break;
            case WM_ACTIVATE:
                // the HUD may only become active from a click on it (or the menu that click opens);
                // any other activation is a bug that steals the foreground from the user's app
                if ((m.WParam.ToInt64() & 0xFFFF) != WA_INACTIVE) {
                    emit(HostLogic.Status("activated", "click", clock.ElapsedMilliseconds - lastClickMs <= ClickActivationGapMs));
                }
                break;
            case WM_WTSSESSION_CHANGE:
                if (m.WParam.ToInt64() == WTS_SESSION_LOCK) pause.SetLocked(true);
                else if (m.WParam.ToInt64() == WTS_SESSION_UNLOCK) pause.SetLocked(false);
                break;
        }
        base.WndProc(ref m);
        switch (m.Msg) {
            case WM_SIZE:
                if (m.WParam.ToInt64() == SIZE_MINIMIZED) BeginInvoke(new MethodInvoker(RestoreFromMinimize));
                break;
            case WM_DPICHANGED:
                FitToMonitor();
                break;
            case WM_DISPLAYCHANGE:
                RecheckMonitor();
                break;
            case WM_SETTINGCHANGE:
                // Explorer broadcasts SPI_SETWORKAREA when a taskbar moves, resizes, toggles auto-hide or restarts
                if (m.WParam.ToInt64() == SPI_SETWORKAREA) RecheckMonitor();
                break;
            case WM_POWERBROADCAST:
                OnPowerBroadcast(m.WParam.ToInt64(), m.LParam);
                break;
        }
    }

    /// <summary>WM_WINDOWPOSCHANGING guard (Rainmeter Skin.cpp:4678-4682): adds SWP_NOZORDER to every change that lacks it, whatever hwndInsertAfter is.</summary>
    /// <param name="lParam">The WINDOWPOS pointer.</param>
    /// <remarks>A click-activation arrives with hwndInsertAfter set to an IME window and flags 0x3, not HWND_TOP. Our own moves use SWP_NOSENDCHANGING and never get here.</remarks>
    static void BlockZChange(IntPtr lParam)
    {
        var wp = (WINDOWPOS)Marshal.PtrToStructure(lParam, typeof(WINDOWPOS));
        if ((wp.flags & SWP_NOZORDER) != 0) return;
        wp.flags |= SWP_NOZORDER;
        Marshal.StructureToPtr(wp, lParam, false);
    }

    /// <summary>Handles WM_POWERBROADCAST: resume re-checks the monitors; GUID_CONSOLE_DISPLAY_STATE sets the display-off pause.</summary>
    /// <param name="kind">wParam: the PBT_ event.</param>
    /// <param name="data">lParam: POWERBROADCAST_SETTING for PBT_POWERSETTINGCHANGE.</param>
    void OnPowerBroadcast(long kind, IntPtr data)
    {
        if (kind == PBT_APMRESUMEAUTOMATIC) { RecheckMonitor(); return; }
        if (kind != PBT_POWERSETTINGCHANGE || data == IntPtr.Zero) return;
        var s = (POWERBROADCAST_SETTING)Marshal.PtrToStructure(data, typeof(POWERBROADCAST_SETTING));
        if (s.PowerSetting == GUID_CONSOLE_DISPLAY_STATE) pause.SetDisplayOff(s.Data == 0); // 0 off, 1 on, 2 dimmed
    }

    /// <summary>Undoes a minimize (the WS_EX_TOOLWINDOW style is the main Win+M protection; this is the fallback).</summary>
    void RestoreFromMinimize()
    {
        ShowWindow(Handle, SW_SHOWNOACTIVATE);
        FitToMonitor();
        if (zorder != null) zorder.Reapply();
    }

    /// <summary>Sets the window to the monitor's physical work area (HostLogic.Placement) and lays WebView2 out again.</summary>
    void FitToMonitor()
    {
        Bounds = ToRectangle(HostLogic.Placement(monitor));
        PerformLayout();
    }

    /// <summary>Re-evaluates the monitor choice. A work area change on the same monitor re-places at once; a move to another monitor waits until the target held for 2 s (HostLogic.MoveDebounceMs).</summary>
    void RecheckMonitor()
    {
        MonitorChoice choice = HostLogic.ChooseMonitor(DisplayMonitors.List(), config.Monitor);
        if (choice.Log != null && choice.Log != lastMonitorLog) emit(HostLogic.Status("log", "message", choice.Log));
        lastMonitorLog = choice.Log;
        if (choice.Monitor == null) { moveCheck.Stop(); return; }
        if (HostLogic.WorkAreaChanged(monitor, choice.Monitor)) Place(choice.Monitor);
        if (moves.Update(HostLogic.MonitorKey(choice.Monitor), clock.ElapsedMilliseconds)) Place(choice.Monitor);
        moveCheck.Enabled = moves.Pending;
    }

    /// <summary>Puts the HUD on a monitor reading: fits the window, gives the pause watch the new work area, writes the placement line.</summary>
    /// <param name="m">The monitor, read after the change.</param>
    void Place(MonitorInfo m)
    {
        monitor = m;
        FitToMonitor();
        pause.SetWorkArea(monitor.Work);
        EmitPlacement();
    }

    /// <summary>Re-check tick while a monitor move is pending.</summary>
    /// <param name="sender">The timer.</param>
    /// <param name="e">Event data.</param>
    void OnMoveCheck(object sender, EventArgs e) { RecheckMonitor(); }

    /// <summary>Writes the placement status line: monitor, monitor rectangle, the rectangle the window fills, and the DPI read after placement.</summary>
    void EmitPlacement()
    {
        emit(HostLogic.Status("monitor", "name", HostLogic.DisplayName(monitor), "rect", monitor.Bounds.ToString(),
            "placed", HostLogic.Placement(monitor).ToString(), "dpi", GetDpiForWindow(Handle)));
    }

    /// <summary>Creates the environment and the controller, up to 3 tries 1 s apart (after a runtime update the old browser process may still hold the user data folder).</summary>
    /// <returns>The environment, or null after 3 failures.</returns>
    async Task<CoreWebView2Environment> StartWebView()
    {
        for (int attempt = 1; attempt <= 3; attempt++) {
            string error = null;
            try {
                CoreWebView2Environment env = await CoreWebView2Environment.CreateAsync(null, userDataDir, null);
                await view.EnsureCoreWebView2Async(env);
                return env;
            }
            catch (COMException ex) { error = ex.Message; }
            catch (InvalidOperationException ex) { error = ex.Message; }
            catch (UnauthorizedAccessException ex) { error = ex.Message; }
            emit(HostLogic.Status("log", "message", "WebView2 start try " + attempt + " of 3 failed: " + error));
            if (attempt < 3) {
                RecreateView();
                await Task.Delay(1000);
            }
        }
        return null;
    }

    /// <summary>Turns off every browser feature the HUD does not need and wires the lockdown handlers.</summary>
    /// <param name="core">The ready CoreWebView2.</param>
    void Lockdown(CoreWebView2 core)
    {
        CoreWebView2Settings s = core.Settings;
        s.AreDevToolsEnabled = false;
        s.AreDefaultContextMenusEnabled = false;
        s.AreBrowserAcceleratorKeysEnabled = false; // no Ctrl+R, F5, Ctrl+P, Ctrl+F; copy, paste, undo, select-all stay
        s.IsZoomControlEnabled = false;
        s.IsPinchZoomEnabled = false;
        s.IsSwipeNavigationEnabled = false;
        s.IsStatusBarEnabled = false;
        s.IsGeneralAutofillEnabled = false;
        s.IsPasswordAutosaveEnabled = false;
        s.IsReputationCheckingRequired = false;
        core.NavigationStarting += OnNavigationStarting;
        core.FrameNavigationStarting += OnFrameNavigationStarting;
        core.NavigationCompleted += OnNavigationCompleted;
        core.NewWindowRequested += OnNewWindowRequested;
        core.PermissionRequested += OnPermissionRequested;
        core.DownloadStarting += OnDownloadStarting;
        core.WebMessageReceived += OnWebMessageReceived;
        core.ProcessFailed += OnProcessFailed;
    }

    /// <summary>Cancels every navigation that fails the allow rule; same-window navigations away from the HUD are cancelled, not opened.</summary>
    /// <param name="sender">The CoreWebView2.</param>
    /// <param name="e">Event data.</param>
    void OnNavigationStarting(object sender, CoreWebView2NavigationStartingEventArgs e)
    {
        if (HostLogic.IsAllowedNavigation(e.Uri, config.Port)) return;
        e.Cancel = true;
        emit(HostLogic.Status("blocked", "what", "navigation"));
    }

    /// <summary>Cancels every child-frame navigation (the HUD has no iframes).</summary>
    /// <param name="sender">The CoreWebView2.</param>
    /// <param name="e">Event data.</param>
    void OnFrameNavigationStarting(object sender, CoreWebView2NavigationStartingEventArgs e) { e.Cancel = true; }

    /// <summary>Shows the view after a successful load; hides it and retries every 2 s while the page cannot load.</summary>
    /// <param name="sender">The CoreWebView2.</param>
    /// <param name="e">Event data.</param>
    void OnNavigationCompleted(object sender, CoreWebView2NavigationCompletedEventArgs e)
    {
        // a navigation the allow rule cancelled also ends here; it says nothing about the HUD page
        if (!e.IsSuccess && e.WebErrorStatus == CoreWebView2WebErrorStatus.OperationCanceled) return;
        emit(HostLogic.Status("nav", "ok", e.IsSuccess, "status", e.HttpStatusCode, "error", e.IsSuccess ? "" : e.WebErrorStatus.ToString()));
        navFailed = !e.IsSuccess;
        ApplyVisibility();
        if (navFailed) navRetry.Start(); else navRetry.Stop();
    }

    /// <summary>Retries the HUD page after a failed load.</summary>
    /// <param name="sender">The timer.</param>
    /// <param name="e">Event data.</param>
    void OnNavRetry(object sender, EventArgs e)
    {
        navRetry.Stop();
        if (view.CoreWebView2 != null) view.CoreWebView2.Navigate(HostLogic.HudUrl(config.Port));
    }

    /// <summary>Never a popup. http(s) links (xterm turns printed URLs into window.open) go to the default browser as the parsed AbsoluteUri; everything else is dropped.</summary>
    /// <param name="sender">The CoreWebView2.</param>
    /// <param name="e">Event data.</param>
    void OnNewWindowRequested(object sender, CoreWebView2NewWindowRequestedEventArgs e)
    {
        e.Handled = true;
        string link = HostLogic.ExternalLink(e.Uri);
        if (link == null) { emit(HostLogic.Status("blocked", "what", "window")); return; }
        try {
            using (Process.Start(new ProcessStartInfo(link) { UseShellExecute = true })) { }
            emit(HostLogic.Status("link", "opened", true));
        }
        catch (Win32Exception ex) { emit(HostLogic.Status("log", "message", "could not open a link: " + ex.Message)); }
    }

    /// <summary>Denies every permission (microphone, camera, notifications, clipboard read).</summary>
    /// <param name="sender">The CoreWebView2.</param>
    /// <param name="e">Event data.</param>
    void OnPermissionRequested(object sender, CoreWebView2PermissionRequestedEventArgs e) { e.State = CoreWebView2PermissionState.Deny; }

    /// <summary>Cancels every download.</summary>
    /// <param name="sender">The CoreWebView2.</param>
    /// <param name="e">Event data.</param>
    void OnDownloadStarting(object sender, CoreWebView2DownloadStartingEventArgs e) { e.Cancel = true; }

    /// <summary>Accepts only a valid desktop menu request (MessageGate) and opens the menu after this handler returns.</summary>
    /// <param name="sender">The CoreWebView2.</param>
    /// <param name="e">Event data.</param>
    void OnWebMessageReceived(object sender, CoreWebView2WebMessageReceivedEventArgs e)
    {
        int dpi = GetDpiForWindow(Handle);
        if (dpi <= 0) dpi = 96;
        Size client = view.ClientSize;
        MenuRequest request = gate.Accept(e.Source, e.WebMessageAsJson, config.Port,
            HostLogic.CssPixels(client.Width, dpi), HostLogic.CssPixels(client.Height, dpi), clock.ElapsedMilliseconds);
        if (request == null) {
            if (!ignoredLogged) { ignoredLogged = true; emit(HostLogic.Status("ignored", "what", "page message")); }
            return;
        }
        Point origin = view.PointToScreen(Point.Empty);
        int x, y;
        HostLogic.CssToScreen(request.X, request.Y, dpi, origin.X, origin.Y, out x, out y);
        // the menu runs a modal loop; WebView2 event handlers must not, so it opens after this returns
        BeginInvoke(new Action<int, int>(ShowMenu), x, y);
    }

    /// <summary>Shows the desktop menu at a screen point and logs a shell failure.</summary>
    /// <param name="x">Screen X in physical pixels.</param>
    /// <param name="y">Screen Y in physical pixels.</param>
    void ShowMenu(int x, int y)
    {
        emit(HostLogic.Status("menu", "x", x, "y", y));
        string error = menu.Show(Handle, x, y);
        if (error != null) emit(HostLogic.Status("log", "message", error));
    }

    /// <summary>Render exit: reload, at most 5 per 60 s, then exit for a respawn. Browser exit: exit. Unresponsive: log once per minute. Others: WebView2 recovers.</summary>
    /// <param name="sender">The CoreWebView2.</param>
    /// <param name="e">Event data.</param>
    void OnProcessFailed(object sender, CoreWebView2ProcessFailedEventArgs e)
    {
        long now = clock.ElapsedMilliseconds;
        switch (e.ProcessFailedKind) {
            case CoreWebView2ProcessFailedKind.RenderProcessExited:
                if (!reloads.TryReload(now)) { ExitHost(1, "the render process exited 6 times within 60 s"); return; }
                emit(HostLogic.Status("log", "message", "render process exited (" + e.Reason + "); reloading"));
                view.CoreWebView2.Reload();
                break;
            case CoreWebView2ProcessFailedKind.BrowserProcessExited:
                ExitHost(1, "the WebView2 browser process exited");
                break;
            case CoreWebView2ProcessFailedKind.RenderProcessUnresponsive:
                if (now - lastUnresponsiveLogMs >= UnresponsiveLogGapMs) {
                    lastUnresponsiveLogMs = now;
                    emit(HostLogic.Status("log", "message", "render process unresponsive"));
                }
                break;
            default:
                break; // gpu, utility, sandbox helper and frame processes: WebView2 recovers by itself
        }
    }

    /// <summary>A WebView2 runtime update is ready: exit once the user has been idle for 60 s, so the respawn uses it without cutting off typing.</summary>
    /// <param name="sender">The environment.</param>
    /// <param name="e">Event data.</param>
    void OnNewBrowserVersion(object sender, object e)
    {
        emit(HostLogic.Status("log", "message", "a WebView2 runtime update is ready; the host restarts after 60 s without input"));
        idleCheck.Start();
    }

    /// <summary>Idle gate tick for the runtime update restart.</summary>
    /// <param name="sender">The timer.</param>
    /// <param name="e">Event data.</param>
    void OnIdleCheck(object sender, EventArgs e)
    {
        var info = new LASTINPUTINFO();
        info.cbSize = (uint)Marshal.SizeOf(typeof(LASTINPUTINFO));
        if (!GetLastInputInfo(ref info)) return;
        if (HostLogic.IdleLongEnough(HostLogic.IdleMs(unchecked((uint)Environment.TickCount), info.dwTime))) ExitHost(0, "restarting on the updated WebView2 runtime");
    }

    /// <summary>Pause changes from PauseWatch: hiding the WebView2 control stops drawing; showing it resumes at once.</summary>
    /// <param name="reason">"covered", "locked", "display-off", or null to resume.</param>
    void OnPauseChanged(string reason)
    {
        paused = reason != null;
        ApplyVisibility();
        emit(HostLogic.Status("pause", "paused", paused, "why", reason ?? ""));
    }

    /// <summary>The view is visible only while not paused and the page loaded.</summary>
    void ApplyVisibility()
    {
        view.Visible = !paused && !navFailed;
    }

    /// <summary>The smoke timer (--exit-after-ms).</summary>
    /// <param name="sender">The timer.</param>
    /// <param name="e">Event data.</param>
    void OnExitAfter(object sender, EventArgs e) { ExitHost(0, "exit-after-ms elapsed"); }

    /// <summary>Writes the exit status line and ends the process; the companion respawns the host.</summary>
    /// <param name="code">Process exit code.</param>
    /// <param name="reason">Why, for the companion log.</param>
    /// <remarks>Environment.Exit runs on a worker thread, as in the pid and stdin watchers: called inside a
    /// window-procedure callback (a timer tick, a WebView2 event) the WebView2 teardown can fault there
    /// and the process ends with 0xC000041D instead of <paramref name="code"/>.</remarks>
    void ExitHost(int code, string reason)
    {
        if (exiting) return;
        exiting = true;
        emit(HostLogic.Status("exit", "code", code, "reason", reason));
        var worker = new System.Threading.Thread(delegate () { Environment.Exit(code); });
        worker.IsBackground = true;
        worker.Start();
    }

    /// <summary>Replaces the WebView2 control after a failed start.</summary>
    void RecreateView()
    {
        Controls.Remove(view);
        view.Dispose();
        view = NewView();
        Controls.Add(view);
        ApplyVisibility();
    }

    /// <summary>A WebView2 control with a transparent default background and no external drops.</summary>
    /// <returns>The control, docked to fill the window.</returns>
    static WebView2 NewView()
    {
        var v = new WebView2();
        v.DefaultBackgroundColor = Color.Transparent;
        v.AllowExternalDrop = false;
        v.Dock = DockStyle.Fill;
        return v;
    }

    /// <summary>Converts a screen rectangle to a WinForms rectangle.</summary>
    /// <param name="r">The rectangle.</param>
    /// <returns>The same rectangle as x, y, width, height.</returns>
    static Rectangle ToRectangle(ScreenRect r)
    {
        return new Rectangle(r.Left, r.Top, r.Width, r.Height);
    }
}
