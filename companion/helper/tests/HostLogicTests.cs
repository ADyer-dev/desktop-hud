// unit tests for HostLogic (the pure rules of HudHost.exe, the desktop layer host).
//   powershell -NoProfile -ExecutionPolicy Bypass -File companion/helper/tests/run-tests.ps1 -Suite HostLogic
// exit code 0 = every test passed.

using System;
using System.Collections.Generic;

static class HostLogicTests
{
    /// <summary>The page source every accepted message comes from.</summary>
    const string Src = "http://127.0.0.1:17865/?host=desktop";
    /// <summary>A valid menu message.</summary>
    const string Menu = "{\"t\":\"desktopMenu\",\"x\":10,\"y\":10}";

    /// <summary>The primary monitor on this PC: no friendly name, PnP id SDC420A, 2560x1600 at 200 %.</summary>
    /// <returns>A new MonitorInfo.</returns>
    static MonitorInfo Primary() { return M("", "SDC420A", @"\\.\DISPLAY1", true, new ScreenRect(0, 0, 2560, 1600)); }

    /// <summary>The HUD monitor on this PC: "MSI MP165 E6", 1920x1080 at (2560,811), 150 %.</summary>
    /// <returns>A new MonitorInfo.</returns>
    static MonitorInfo Msi() { return M("MSI MP165 E6", "MSI3CB0", @"\\.\DISPLAY5", false, new ScreenRect(2560, 811, 4480, 1891)); }

    /// <summary>A monitor left of the primary (negative X).</summary>
    /// <returns>A new MonitorInfo.</returns>
    static MonitorInfo LeftOfPrimary() { return M("DELL U2419H", "DELA0B1", @"\\.\DISPLAY2", false, new ScreenRect(-1920, 0, 0, 1080)); }

    /// <summary>Builds a monitor fixture whose work area equals its bounds.</summary>
    /// <param name="name">Friendly name.</param>
    /// <param name="pnp">PnP id.</param>
    /// <param name="gdi">GDI device name.</param>
    /// <param name="primary">True for the primary monitor.</param>
    /// <param name="bounds">Monitor rectangle.</param>
    /// <returns>The fixture.</returns>
    static MonitorInfo M(string name, string pnp, string gdi, bool primary, ScreenRect bounds)
    {
        return new MonitorInfo { Name = name, PnpId = pnp, GdiName = gdi, IsPrimary = primary, Bounds = bounds, Work = bounds };
    }

    /// <summary>Wraps monitors in a list, in QueryDisplayConfig path order.</summary>
    /// <param name="m">The monitors.</param>
    /// <returns>The list.</returns>
    static List<MonitorInfo> L(params MonitorInfo[] m) { return new List<MonitorInfo>(m); }

    /// <summary>Builds shell window facts.</summary>
    /// <param name="handle">Window handle.</param>
    /// <param name="visible">IsWindowVisible.</param>
    /// <param name="inShell">True when the window belongs to the shell's process.</param>
    /// <param name="hasDefView">True when SHELLDLL_DefView is its child.</param>
    /// <returns>The facts.</returns>
    static ShellWindowFacts S(long handle, bool visible, bool inShell, bool hasDefView)
    {
        return new ShellWindowFacts { Handle = handle, Visible = visible, InShellProcess = inShell, HasDefView = hasDefView };
    }

    /// <summary>A z-order list, top first.</summary>
    /// <param name="handles">Window handles, top first.</param>
    /// <returns>The list.</returns>
    static List<long> Z(params long[] handles) { return new List<long>(handles); }

    /// <summary>The HUD monitor's work area on this PC.</summary>
    static readonly ScreenRect Hud = new ScreenRect(2560, 811, 4480, 1891);

    /// <summary>A plain visible app window with the given rectangle.</summary>
    /// <param name="l">Left.</param>
    /// <param name="t">Top.</param>
    /// <param name="r">Right.</param>
    /// <param name="b">Bottom.</param>
    /// <returns>The facts.</returns>
    static WindowFacts W(int l, int t, int r, int b)
    {
        return new WindowFacts { Bounds = new ScreenRect(l, t, r, b), Visible = true, ClassName = "Chrome_WidgetWin_1", ExStyle = 0, LayeredAlpha = 255 };
    }

    /// <summary>Wraps window facts in a list, top of the z-order first.</summary>
    /// <param name="w">The windows.</param>
    /// <returns>The list.</returns>
    static List<WindowFacts> Ws(params WindowFacts[] w) { return new List<WindowFacts>(w); }

    /// <summary>Sets a monitor fixture's work area.</summary>
    /// <param name="m">The monitor.</param>
    /// <param name="work">The work area (the monitor minus taskbars).</param>
    /// <returns>The same monitor, for chaining.</returns>
    static MonitorInfo WithWork(MonitorInfo m, ScreenRect work) { m.Work = work; return m; }

    // more fixtures are added above this line

    /// <summary>Throws when two values differ.</summary>
    /// <param name="expected">The expected value.</param>
    /// <param name="actual">The actual value.</param>
    /// <exception cref="Exception">The values differ.</exception>
    static void Eq(object expected, object actual)
    {
        if (!Equals(expected, actual)) throw new Exception("expected " + Show(expected) + ", got " + Show(actual));
    }

    /// <summary>Throws when a condition is false.</summary>
    /// <param name="condition">The condition.</param>
    /// <param name="what">What was expected, for the failure message.</param>
    /// <exception cref="Exception">The condition is false.</exception>
    static void True(bool condition, string what)
    {
        if (!condition) throw new Exception("expected: " + what);
    }

    /// <summary>Throws unless the body throws an exception of type T.</summary>
    /// <typeparam name="T">The expected exception type.</typeparam>
    /// <param name="body">The code under test.</param>
    /// <exception cref="Exception">The body did not throw.</exception>
    static void Throws<T>(Action body) where T : Exception
    {
        try { body(); }
        catch (T) { return; }
        throw new Exception("expected " + typeof(T).Name);
    }

    /// <summary>Formats a value for a failure message.</summary>
    /// <param name="o">The value.</param>
    /// <returns>The value in quotes, or "null".</returns>
    static string Show(object o) { return o == null ? "null" : "\"" + o + "\""; }

    /// <summary>Runs every test and prints one line per test.</summary>
    /// <returns>0 when every test passes, else 1.</returns>
    static int Main()
    {
        var tests = new List<KeyValuePair<string, Action>> {
            T("primary picks the primary monitor", () => {
                var c = HostLogic.ChooseMonitor(L(Msi(), Primary()), "primary");
                Eq("SDC420A", HostLogic.DisplayName(c.Monitor)); Eq(null, c.Log);
            }),
            T("secondary with one non-primary monitor picks it", () => {
                var c = HostLogic.ChooseMonitor(L(Primary(), Msi()), "secondary");
                Eq("MSI MP165 E6", HostLogic.DisplayName(c.Monitor)); Eq(null, c.Log);
            }),
            T("secondary with two non-primary monitors falls back to the primary and names both", () => {
                var c = HostLogic.ChooseMonitor(L(Primary(), Msi(), LeftOfPrimary()), "secondary");
                Eq("SDC420A", HostLogic.DisplayName(c.Monitor));
                True(c.Log.Contains("\"MSI MP165 E6\"") && c.Log.Contains("\"DELL U2419H\""), "log names both: " + c.Log);
            }),
            T("a monitor left of the primary keeps its negative X", () => {
                var c = HostLogic.ChooseMonitor(L(Primary(), LeftOfPrimary()), "secondary");
                Eq("DELL U2419H", HostLogic.DisplayName(c.Monitor)); Eq(-1920, c.Monitor.Bounds.Left);
            }),
            T("one monitor connected: secondary falls back to the primary with a log line", () => {
                var c = HostLogic.ChooseMonitor(L(Primary()), "secondary");
                Eq("SDC420A", HostLogic.DisplayName(c.Monitor)); True(c.Log.Contains("only one monitor"), c.Log);
            }),
            T("a missing named monitor falls back to the primary and lists what is connected", () => {
                var c = HostLogic.ChooseMonitor(L(Primary(), Msi()), "LG 27GL850");
                Eq("SDC420A", HostLogic.DisplayName(c.Monitor));
                True(c.Log.Contains("not found") && c.Log.Contains("\"SDC420A\"") && c.Log.Contains("\"MSI MP165 E6\""), c.Log);
            }),
            T("a named monitor is found by its friendly name", () => {
                Eq("MSI MP165 E6", HostLogic.DisplayName(HostLogic.ChooseMonitor(L(Primary(), Msi()), "MSI MP165 E6").Monitor));
            }),
            T("no monitors: nothing is chosen and the log says so", () => {
                var c = HostLogic.ChooseMonitor(L(), "primary");
                Eq(null, c.Monitor); True(c.Log.Contains("no monitor"), c.Log);
            }),
            T("NameMatches trims and ignores case, but is exact", () => {
                True(HostLogic.NameMatches("  msi mp165 e6 ", "MSI MP165 E6"), "trim + case");
                True(!HostLogic.NameMatches("MSI", "MSI MP165 E6"), "a prefix is not a match");
            }),
            T("an empty setting and an empty monitor name never match", () => {
                True(!HostLogic.NameMatches("", ""), "both empty");
                True(!HostLogic.NameMatches("  ", " "), "both blank");
                True(!HostLogic.NameMatches("", "MSI MP165 E6"), "empty setting");
                True(!HostLogic.NameMatches("MSI MP165 E6", ""), "empty name");
                True(!HostLogic.NameMatches(null, null), "nulls");
            }),
            T("duplicate names pick the first in path order and log", () => {
                var a = M("DELL U2419H", "DELA0B1", @"\\.\DISPLAY2", false, new ScreenRect(-1920, 0, 0, 1080));
                var b = M("DELL U2419H", "DELA0B1", @"\\.\DISPLAY3", false, new ScreenRect(4480, 0, 6400, 1080));
                var c = HostLogic.ChooseMonitor(L(Primary(), a, b), "dell u2419h");
                Eq(-1920, c.Monitor.Bounds.Left); True(c.Log.Contains("2 monitors"), c.Log);
            }),
            T("PnpIdFromDevicePath reads the second segment of the device path", () => {
                Eq("SDC420A", HostLogic.PnpIdFromDevicePath(@"\\?\DISPLAY#SDC420A#5&1f4a2b3c&0&UID8388688#{e6f07b5f-ee97-4a90-b076-33f57bf4eaa7}"));
                Eq("", HostLogic.PnpIdFromDevicePath(""));
                Eq("", HostLogic.PnpIdFromDevicePath(null));
            }),
            T("DisplayName prints an empty friendly name as the PnP id", () => {
                Eq("SDC420A", HostLogic.DisplayName(Primary())); Eq("MSI MP165 E6", HostLogic.DisplayName(Msi()));
            }),
            T("MonitorKey changes when the same monitor changes size", () => {
                var a = Msi(); var b = Msi(); b.Bounds = new ScreenRect(2560, 811, 5120, 2251);
                True(HostLogic.MonitorKey(a) != HostLogic.MonitorKey(b), "keys differ");
                Eq(HostLogic.MonitorKey(Msi()), HostLogic.MonitorKey(a));
            }),
            T("a move is applied after 2000 ms, not at 1999 ms", () => {
                var d = new MoveDebounce("A");
                Eq(false, d.Update("B", 0)); Eq(false, d.Update("B", 1999)); Eq(true, d.Update("B", 2000));
                Eq("B", d.Current); Eq(false, d.Pending);
            }),
            T("a flap back to the current monitor resets the wait", () => {
                var d = new MoveDebounce("A");
                d.Update("B", 0); Eq(false, d.Update("A", 1000)); Eq(false, d.Pending);
                Eq(false, d.Update("B", 1500)); Eq(false, d.Update("B", 3000)); Eq(true, d.Update("B", 3500));
            }),
            T("the current monitor is never a pending move", () => {
                var d = new MoveDebounce("A");
                Eq(false, d.Update("A", 5000)); Eq(false, d.Pending); Eq("A", d.Current);
            }),
            T("a different target restarts the wait", () => {
                var d = new MoveDebounce("A");
                d.Update("B", 0); Eq(false, d.Update("C", 1500)); Eq(false, d.Update("C", 3000)); Eq(true, d.Update("C", 3500));
                Eq("C", d.Current);
            }),
            T("the allow rule accepts the HUD page and its own files", () => {
                True(HostLogic.IsAllowedNavigation("http://127.0.0.1:17865/?host=desktop", 17865), "hud page");
                True(HostLogic.IsAllowedNavigation("http://127.0.0.1:17865/js/core.js", 17865), "same origin");
            }),
            T("the allow rule rejects user info, bad ports, other hosts and other schemes", () => {
                foreach (var u in new[] { "http://127.0.0.1:17865@evil.example/", "http://127.0.0.1:178650/", "http://localhost:17865/",
                                          "https://127.0.0.1:17865/", "http://127.0.0.1:17866/", "http://127.0.0.1/", "file:///C:/x", "", null, "not a uri" })
                    True(!HostLogic.IsAllowedNavigation(u, 17865), "must reject: " + (u ?? "null"));
            }),
            T("the link rule opens http and https as the parsed absolute uri", () => {
                Eq("https://github.com/isruDev/desktop-hud/issues/1", HostLogic.ExternalLink("https://github.com/isruDev/desktop-hud/issues/1"));
                Eq("http://example.com/a", HostLogic.ExternalLink("HTTP://Example.com/a"));
            }),
            T("the link rule drops every other scheme, UNC paths and scheme-less text", () => {
                foreach (var u in new[] { "javascript:alert(1)", "file:///C:/Windows/notepad.exe", "ms-settings:display", @"\\server\share\x.exe", "example.com", "", null })
                    Eq(null, HostLogic.ExternalLink(u));
            }),
            T("odd http spellings are dropped or come back as http(s)://", () => {
                foreach (var u in new[] { "HTTP:", "http:evil", @"https://\\evil" }) {
                    string r = HostLogic.ExternalLink(u);
                    True(r == null || r.StartsWith("http://") || r.StartsWith("https://"), u + " gave " + (r ?? "null"));
                }
            }),
            T("HudUrl carries the port and the desktop flag, never the token", () => {
                Eq("http://127.0.0.1:17865/?host=desktop", HostLogic.HudUrl(17865));
            }),
            T("ConfigScript gates on the top window and the HUD origin", () => {
                string s = HostLogic.ConfigScript(17865, "abc");
                True(s.StartsWith("if (window === window.top && location.origin === \"http://127.0.0.1:17865\")"), s);
                True(s.Contains("window.HUD_CONFIG = { port: 17865, token: \"abc\" };"), s);
            }),
            T("a well-formed menu message from the HUD page is accepted", () => {
                var r = new MessageGate().Accept(Src, "{\"t\":\"desktopMenu\",\"x\":12,\"y\":34.5}", 17865, 1280, 720, 0);
                Eq(12.0, r.X); Eq(34.5, r.Y);
            }),
            T("a message from another origin is ignored", () => {
                Eq(null, new MessageGate().Accept("http://localhost:17865/", Menu, 17865, 1280, 720, 0));
                Eq(null, new MessageGate().Accept("http://127.0.0.1:9999/", Menu, 17865, 1280, 720, 0));
            }),
            T("string messages, arrays, numbers and broken JSON are ignored", () => {
                foreach (var j in new[] { "\"desktopMenu\"", "[1,2]", "12", "{bad", "", null })
                    Eq(null, new MessageGate().Accept(Src, j, 17865, 1280, 720, 0));
            }),
            T("only the exact desktopMenu shape is accepted", () => {
                foreach (var j in new[] { "{\"t\":\"other\",\"x\":1,\"y\":1}", "{\"t\":\"desktopMenu\",\"x\":\"1\",\"y\":1}", "{\"t\":\"desktopMenu\",\"x\":1}",
                                          "{\"t\":\"desktopMenu\",\"x\":1,\"y\":1,\"cmd\":\"calc\"}", "{\"t\":\"desktopMenu\",\"x\":true,\"y\":1}" })
                    Eq(null, new MessageGate().Accept(Src, j, 17865, 1280, 720, 0));
            }),
            T("x,y must lie inside the view", () => {
                foreach (var j in new[] { "{\"t\":\"desktopMenu\",\"x\":-1,\"y\":1}", "{\"t\":\"desktopMenu\",\"x\":1280,\"y\":1}", "{\"t\":\"desktopMenu\",\"x\":1,\"y\":720}" })
                    Eq(null, new MessageGate().Accept(Src, j, 17865, 1280, 720, 0));
            }),
            T("at most one menu per 300 ms: 299 ms later is ignored, 300 ms later is accepted", () => {
                var g = new MessageGate();
                True(g.Accept(Src, Menu, 17865, 1280, 720, 1000) != null, "first");
                Eq(null, g.Accept(Src, Menu, 17865, 1280, 720, 1299));
                True(g.Accept(Src, Menu, 17865, 1280, 720, 1300) != null, "300 ms later");
            }),
            T("css to screen at 100 %", () => {
                int x, y; HostLogic.CssToScreen(10, 20, 96, 0, 0, out x, out y); Eq(10, x); Eq(20, y);
            }),
            T("css to screen at 150 % on the MSI monitor (origin 2560,811)", () => {
                int x, y; HostLogic.CssToScreen(100, 50, 144, 2560, 811, out x, out y); Eq(2710, x); Eq(886, y);
            }),
            T("css to screen at 200 %", () => {
                int x, y; HostLogic.CssToScreen(100, 50, 192, 0, 0, out x, out y); Eq(200, x); Eq(100, y);
            }),
            T("CssPixels turns physical pixels into css pixels", () => {
                Eq(1280.0, HostLogic.CssPixels(1920, 144)); Eq(1920.0, HostLogic.CssPixels(1920, 96));
            }),
            T("icon host: Progman when it holds SHELLDLL_DefView", () => {
                Eq(100L, HostLogic.ChooseIconHost(S(100, true, true, true), new List<ShellWindowFacts> { S(200, true, true, true) }));
            }),
            T("icon host: the visible WorkerW of the shell process that holds SHELLDLL_DefView", () => {
                var workers = new List<ShellWindowFacts> { S(201, false, true, true), S(202, true, false, true), S(203, true, true, false), S(204, true, true, true) };
                Eq(204L, HostLogic.ChooseIconHost(S(100, true, true, false), workers));
            }),
            T("icon host: none when the shell is absent or nothing holds the icon view", () => {
                Eq(0L, HostLogic.ChooseIconHost(null, new List<ShellWindowFacts>()));
                Eq(0L, HostLogic.ChooseIconHost(S(100, true, true, false), new List<ShellWindowFacts> { S(201, true, true, false) }));
            }),
            T("state: normal while the reference window is above the icon host", () => {
                Eq(DesktopState.Normal, HostLogic.ProbeState(Z(900, 500, 1, 2, 100), 1, 100));
            }),
            T("state: show-desktop while the icon host is above the reference window", () => {
                Eq(DesktopState.ShowDesktop, HostLogic.ProbeState(Z(100, 900, 500, 1, 2), 1, 100));
            }),
            T("state: shell absent without an icon host, or when it is not in the z-order", () => {
                Eq(DesktopState.ShellAbsent, HostLogic.ProbeState(Z(900, 1, 2), 1, 0));
                Eq(DesktopState.ShellAbsent, HostLogic.ProbeState(Z(900, 1, 2), 1, 100));
            }),
            T("state names and probe intervals", () => {
                Eq("normal", HostLogic.StateName(DesktopState.Normal));
                Eq("show-desktop", HostLogic.StateName(DesktopState.ShowDesktop));
                Eq("shell-absent", HostLogic.StateName(DesktopState.ShellAbsent));
                Eq(250, HostLogic.ProbeIntervalMs(DesktopState.Normal));
                Eq(100, HostLogic.ProbeIntervalMs(DesktopState.ShowDesktop));
                Eq(250, HostLogic.ProbeIntervalMs(DesktopState.ShellAbsent));
            }),
            T("a maximized window with the 8 px overhang pauses", () => {
                Eq("covered", HostLogic.PauseReason(Ws(W(2552, 803, 4488, 1899)), Hud, false, false));
            }),
            T("a window smaller than the work area does not pause", () => {
                Eq(null, HostLogic.PauseReason(Ws(W(2560, 811, 4480, 1800)), Hud, false, false));
            }),
            T("click-through overlays spanning the monitor do not pause", () => {
                var transparent = W(2560, 811, 4480, 1891); transparent.ExStyle = HostLogic.WS_EX_TRANSPARENT;
                var invisibleLayer = W(2560, 811, 4480, 1891); invisibleLayer.ExStyle = HostLogic.WS_EX_LAYERED; invisibleLayer.LayeredAlpha = 0;
                var toolOverlay = W(2560, 811, 4480, 1891); toolOverlay.ExStyle = HostLogic.WS_EX_NOACTIVATE | HostLogic.WS_EX_TOOLWINDOW;
                Eq(null, HostLogic.PauseReason(Ws(transparent, invisibleLayer, toolOverlay), Hud, false, false));
            }),
            T("an opaque layered window and a no-activate window without the tool style still pause", () => {
                var layered = W(2560, 811, 4480, 1891); layered.ExStyle = HostLogic.WS_EX_LAYERED; layered.LayeredAlpha = 255;
                Eq("covered", HostLogic.PauseReason(Ws(layered), Hud, false, false));
                var noActivate = W(2560, 811, 4480, 1891); noActivate.ExStyle = HostLogic.WS_EX_NOACTIVATE;
                Eq("covered", HostLogic.PauseReason(Ws(noActivate), Hud, false, false));
            }),
            T("cloaked, minimized, hidden, own and shell desktop windows do not pause", () => {
                var cloaked = W(2560, 811, 4480, 1891); cloaked.Cloaked = true;
                var minimized = W(2560, 811, 4480, 1891); minimized.Minimized = true;
                var hidden = W(2560, 811, 4480, 1891); hidden.Visible = false;
                var ours = W(2560, 811, 4480, 1891); ours.Ours = true;
                var progman = W(0, 0, 4480, 1891); progman.ClassName = "Progman";
                var worker = W(0, 0, 4480, 1891); worker.ClassName = "WorkerW";
                Eq(null, HostLogic.PauseReason(Ws(cloaked, minimized, hidden, ours, progman, worker), Hud, false, false));
            }),
            T("full screen on the main monitor never pauses the HUD monitor", () => {
                Eq(null, HostLogic.PauseReason(Ws(W(0, 0, 2560, 1600)), Hud, false, false));
            }),
            T("a locked session pauses", () => {
                Eq("locked", HostLogic.PauseReason(Ws(), Hud, true, false));
            }),
            T("the console display turned off pauses", () => {
                Eq("display-off", HostLogic.PauseReason(Ws(), Hud, false, true));
            }),
            T("idle gate: 59 999 ms is not idle enough, 60 000 ms is", () => {
                Eq(false, HostLogic.IdleLongEnough(59999)); Eq(true, HostLogic.IdleLongEnough(60000));
            }),
            T("IdleMs survives the 49-day tick wrap", () => {
                Eq(10L, HostLogic.IdleMs(5, uint.MaxValue - 4)); Eq(1000L, HostLogic.IdleMs(5000, 4000));
            }),
            T("reload cap: 5 reloads within 60 s, the 6th is refused, allowed again once the window passes", () => {
                var cap = new ReloadCap();
                for (int i = 0; i < 5; i++) Eq(true, cap.TryReload(i * 1000));
                Eq(false, cap.TryReload(5000));
                Eq(true, cap.TryReload(60000));
            }),
            T("ParseConfig reads port, token, monitor and pid", () => {
                var c = HostLogic.ParseConfig("{\"port\":17865,\"token\":\"ab12_-\",\"monitor\":\" MSI MP165 E6 \",\"pid\":4242}");
                Eq(17865, c.Port); Eq("ab12_-", c.Token); Eq("MSI MP165 E6", c.Monitor); Eq(4242, c.Pid);
            }),
            T("ParseConfig uses secondary when the monitor is missing or blank", () => {
                Eq("secondary", HostLogic.ParseConfig("{\"port\":1,\"token\":\"t\",\"pid\":1}").Monitor);
                Eq("secondary", HostLogic.ParseConfig("{\"port\":1,\"token\":\"t\",\"monitor\":\"  \",\"pid\":1}").Monitor);
            }),
            T("ParseConfig rejects bad ports, tokens, pids and non-objects", () => {
                foreach (var line in new[] {
                    "{\"port\":0,\"token\":\"t\",\"pid\":1}", "{\"port\":70000,\"token\":\"t\",\"pid\":1}", "{\"port\":1.5,\"token\":\"t\",\"pid\":1}",
                    "{\"port\":\"17865\",\"token\":\"t\",\"pid\":1}", "{\"port\":1,\"token\":\"\",\"pid\":1}", "{\"port\":1,\"token\":\"a'b\",\"pid\":1}",
                    "{\"port\":1,\"token\":\"ab\\n\",\"pid\":1}", "{\"port\":1,\"pid\":1}", "{\"port\":1,\"token\":\"t\",\"pid\":0}",
                    "{\"port\":1,\"token\":\"t\"}", "[]", "nope", "" })
                    Throws<FormatException>(() => HostLogic.ParseConfig(line));
            }),
            T("ParseArgs: no arguments, the smoke timer and the dwm fallback", () => {
                var none = HostLogic.ParseArgs(new string[0]);
                Eq(0L, none.ExitAfterMs); Eq(false, none.DwmTransparency);
                Eq(12000L, HostLogic.ParseArgs(new[] { "--exit-after-ms", "12000" }).ExitAfterMs);
                Eq(true, HostLogic.ParseArgs(new[] { "--dwm-transparency" }).DwmTransparency);
            }),
            T("ParseArgs rejects unknown arguments and bad numbers", () => {
                Throws<FormatException>(() => HostLogic.ParseArgs(new[] { "--devtools" }));
                Throws<FormatException>(() => HostLogic.ParseArgs(new[] { "--exit-after-ms", "-5" }));
                Throws<FormatException>(() => HostLogic.ParseArgs(new[] { "--exit-after-ms" }));
            }),
            T("Status writes one JSON object with t first", () => {
                Eq("{\"t\":\"fatal\",\"message\":\"a\\\"b\"}", HostLogic.Status("fatal", "message", "a\"b"));
                Eq("{\"t\":\"nav\",\"ok\":true,\"status\":200}", HostLogic.Status("nav", "ok", true, "status", 200));
            }),
            T("Status refuses an odd number of name/value items", () => {
                Throws<ArgumentException>(() => HostLogic.Status("x", "lonely"));
            }),
            T("placement: the HUD fills the work area above a bottom taskbar", () => {
                var work = new ScreenRect(2560, 811, 4480, 1819);
                Eq(work, HostLogic.Placement(WithWork(Msi(), work)));
            }),
            T("placement: a taskbar on the top, left or right edge leaves that edge free", () => {
                foreach (var work in new[] { new ScreenRect(2560, 883, 4480, 1891), new ScreenRect(2632, 811, 4480, 1891), new ScreenRect(2560, 811, 4408, 1891) })
                    Eq(work, HostLogic.Placement(WithWork(Msi(), work)));
            }),
            T("placement: an auto-hide taskbar leaves the full monitor", () => {
                Eq(new ScreenRect(2560, 811, 4480, 1891), HostLogic.Placement(Msi()));
            }),
            T("placement: a monitor left of the primary keeps its negative coordinates", () => {
                var work = new ScreenRect(-1872, 0, 0, 1080);
                ScreenRect r = HostLogic.Placement(WithWork(LeftOfPrimary(), work));
                Eq(work, r); Eq(-1872, r.Left); Eq(1872, r.Width);
            }),
            T("placement at 150 %: a 72 px taskbar leaves 1920x1008 physical, 1280x672 css", () => {
                ScreenRect r = HostLogic.Placement(WithWork(Msi(), new ScreenRect(2560, 811, 4480, 1819)));
                Eq(1920, r.Width); Eq(1008, r.Height);
                Eq(1280.0, HostLogic.CssPixels(r.Width, 144)); Eq(672.0, HostLogic.CssPixels(r.Height, 144));
            }),
            T("placement: an empty work area or one outside the monitor falls back to the monitor rectangle", () => {
                var bounds = new ScreenRect(2560, 811, 4480, 1891);
                foreach (var work in new[] { new ScreenRect(0, 0, 0, 0), new ScreenRect(2560, 811, 2560, 1891), new ScreenRect(0, 0, 1920, 1080), new ScreenRect(2500, 811, 4480, 1891) })
                    Eq(bounds, HostLogic.Placement(WithWork(Msi(), work)));
            }),
            T("a new work area on the same monitor re-places at once", () => {
                var bottom = WithWork(Msi(), new ScreenRect(2560, 811, 4480, 1819));
                Eq(true, HostLogic.WorkAreaChanged(Msi(), bottom));
                Eq(true, HostLogic.WorkAreaChanged(bottom, Msi()));
            }),
            T("the same work area, another monitor or a resized monitor is not a work area change", () => {
                var bottom = WithWork(Msi(), new ScreenRect(2560, 811, 4480, 1819));
                Eq(false, HostLogic.WorkAreaChanged(bottom, WithWork(Msi(), new ScreenRect(2560, 811, 4480, 1819))));
                Eq(false, HostLogic.WorkAreaChanged(Msi(), Primary()));
                var resized = Msi(); resized.Bounds = new ScreenRect(2560, 811, 5120, 2251); resized.Work = new ScreenRect(2560, 811, 5120, 2179);
                Eq(false, HostLogic.WorkAreaChanged(Msi(), resized));
                Eq(false, HostLogic.WorkAreaChanged(null, Msi())); Eq(false, HostLogic.WorkAreaChanged(Msi(), null));
            }),
            // more tests are added above this line
        };

        int failed = 0;
        foreach (var t in tests) {
            try { t.Value(); Console.WriteLine("ok   " + t.Key); }
            catch (Exception e) { failed++; Console.WriteLine("FAIL " + t.Key + ": " + e.Message); }
        }
        Console.WriteLine((tests.Count - failed) + "/" + tests.Count + " passed");
        return failed == 0 ? 0 : 1;
    }

    /// <summary>Pairs a test name with its body.</summary>
    /// <param name="name">What the test checks.</param>
    /// <param name="body">Throws on failure.</param>
    /// <returns>The pair.</returns>
    static KeyValuePair<string, Action> T(string name, Action body) { return new KeyValuePair<string, Action>(name, body); }
}
