// HostLogic: the pure decisions of HudHost.exe, the desktop layer host (issue #1). BCL types
// only, no Win32 calls and no clock reads: every time-based rule takes nowMs, so the unit tests
// (tests/HostLogicTests.cs, run by tests/run-tests.ps1) drive every rule without Windows state.
//
// covered here: monitor choice and name match, work area placement, move debounce, the navigation allow rule, the
// external link rule, page message validation, css-to-screen conversion, icon host and
// show-desktop state, the pause rule, the idle gate, the render reload cap, and the formats of
// the stdin config line, the argv and the stdout status lines.

using System;
using System.Collections.Generic;
using System.Globalization;
using System.Text.RegularExpressions;
using System.Web.Script.Serialization;

// the data classes in this file (MonitorInfo, ShellWindowFacts, WindowFacts, ...) are filled by
// DisplayMonitors.cs, DesktopZOrder.cs and PauseWatch.cs. a smoke build compiles only some of
// those files, and -warnaserror+ would then fail on CS0649 (field never assigned)
#pragma warning disable 649

/// <summary>A rectangle in physical screen pixels. Right and Bottom are exclusive.</summary>
struct ScreenRect
{
    /// <summary>Left edge.</summary>
    public int Left;
    /// <summary>Top edge.</summary>
    public int Top;
    /// <summary>Right edge (exclusive).</summary>
    public int Right;
    /// <summary>Bottom edge (exclusive).</summary>
    public int Bottom;

    /// <summary>Creates a rectangle from its four edges.</summary>
    /// <param name="left">Left edge.</param>
    /// <param name="top">Top edge.</param>
    /// <param name="right">Right edge (exclusive).</param>
    /// <param name="bottom">Bottom edge (exclusive).</param>
    /// <example>new ScreenRect(2560, 811, 4480, 1891) is the MSI monitor on this PC.</example>
    public ScreenRect(int left, int top, int right, int bottom) { Left = left; Top = top; Right = right; Bottom = bottom; }

    /// <summary>Width in pixels.</summary>
    public int Width { get { return Right - Left; } }

    /// <summary>Height in pixels.</summary>
    public int Height { get { return Bottom - Top; } }

    /// <summary>True when this rectangle covers all of <paramref name="inner"/>; edges may touch.</summary>
    /// <param name="inner">The rectangle that must fit inside.</param>
    /// <returns>True when inner lies fully inside this rectangle.</returns>
    /// <example>new ScreenRect(-8, -8, 1928, 1088).Contains(new ScreenRect(0, 0, 1920, 1080)) is true.</example>
    public bool Contains(ScreenRect inner) { return Left <= inner.Left && Top <= inner.Top && Right >= inner.Right && Bottom >= inner.Bottom; }

    /// <summary>Formats the rectangle for status lines.</summary>
    /// <returns>"left,top,right,bottom".</returns>
    public override string ToString()
    {
        return string.Format(CultureInfo.InvariantCulture, "{0},{1},{2},{3}", Left, Top, Right, Bottom);
    }
}

/// <summary>One connected monitor as plain data, filled by DisplayMonitors.cs.</summary>
sealed class MonitorInfo
{
    /// <summary>Friendly name as Windows shows it in Settings, e.g. "MSI MP165 E6"; "" when Windows reports none.</summary>
    public string Name = "";
    /// <summary>PnP id from the monitor device path, e.g. "SDC420A"; logs print it when Name is empty.</summary>
    public string PnpId = "";
    /// <summary>GDI device name, e.g. \\.\DISPLAY5. Maps a path to its rectangle only: it renumbers after sleep and hotplug.</summary>
    public string GdiName = "";
    /// <summary>True for the primary monitor.</summary>
    public bool IsPrimary;
    /// <summary>The monitor rectangle in physical pixels.</summary>
    public ScreenRect Bounds;
    /// <summary>The work area (the monitor minus taskbars) in physical pixels.</summary>
    public ScreenRect Work;
}

/// <summary>The result of <see cref="HostLogic.ChooseMonitor"/>.</summary>
sealed class MonitorChoice
{
    /// <summary>The monitor the HUD goes on; null only when no monitor is connected.</summary>
    public MonitorInfo Monitor;
    /// <summary>A line for the log when the setting could not be followed exactly; null otherwise.</summary>
    public string Log;
}

/// <summary>The pure rules of HudHost. Same inputs, same result; nothing here touches Windows or a clock.</summary>
static class HostLogic
{
    /// <summary>
    /// Picks the monitor the HUD goes on.
    /// </summary>
    /// <param name="monitors">Connected monitors in QueryDisplayConfig path order.</param>
    /// <param name="setting">desktopHost.monitor: "primary", "secondary" or a friendly name.</param>
    /// <returns>The chosen monitor and an optional log line.</returns>
    /// <remarks>
    /// "secondary" is the single non-primary monitor; with none or several it falls back to the
    /// primary and logs. A name matches trimmed and case-insensitively, but exactly; duplicates pick
    /// the first in path order and log; a missing name falls back to the primary and logs what is
    /// connected (an empty friendly name is printed as the PnP id).
    /// </remarks>
    /// <example>ChooseMonitor(monitors, "MSI MP165 E6").Monitor.Bounds is 2560,811,4480,1891 on this PC.</example>
    public static MonitorChoice ChooseMonitor(IList<MonitorInfo> monitors, string setting)
    {
        var result = new MonitorChoice();
        if (monitors == null || monitors.Count == 0) { result.Log = "no monitor found"; return result; }
        MonitorInfo primary = null;
        foreach (var m in monitors) { if (m.IsPrimary) { primary = m; break; } }
        if (primary == null) primary = monitors[0];
        var others = new List<MonitorInfo>();
        foreach (var m in monitors) if (m != primary) others.Add(m);

        string want = (setting ?? "").Trim();
        if (string.Equals(want, "primary", StringComparison.OrdinalIgnoreCase)) { result.Monitor = primary; return result; }
        if (string.Equals(want, "secondary", StringComparison.OrdinalIgnoreCase)) {
            result.Monitor = others.Count == 1 ? others[0] : primary;
            if (others.Count == 0) result.Log = "monitor \"secondary\": only one monitor is connected; using the primary";
            else if (others.Count > 1) result.Log = "monitor \"secondary\": " + others.Count + " non-primary monitors are connected (" + Names(others) + "); using the primary until desktopHost.monitor names one";
            return result;
        }
        var hits = new List<MonitorInfo>();
        foreach (var m in monitors) if (NameMatches(want, m.Name)) hits.Add(m);
        if (hits.Count == 0) {
            result.Monitor = primary;
            result.Log = "monitor \"" + want + "\" not found; using the primary. Connected: " + Names(monitors);
            return result;
        }
        result.Monitor = hits[0];
        if (hits.Count > 1) result.Log = "monitor \"" + want + "\" matches " + hits.Count + " monitors; using the first in display order (" + hits[0].GdiName + ")";
        return result;
    }

    /// <summary>Compares the monitor setting with a monitor's friendly name.</summary>
    /// <param name="setting">desktopHost.monitor.</param>
    /// <param name="name">A monitor's friendly name.</param>
    /// <returns>True when both are non-empty and equal after trimming, ignoring case.</returns>
    /// <example>NameMatches(" msi mp165 e6", "MSI MP165 E6") is true; NameMatches("", "") is false.</example>
    public static bool NameMatches(string setting, string name)
    {
        if (setting == null || name == null) return false;
        string a = setting.Trim(), b = name.Trim();
        return a.Length > 0 && b.Length > 0 && string.Equals(a, b, StringComparison.OrdinalIgnoreCase);
    }

    /// <summary>Reads the PnP id out of a monitor device path.</summary>
    /// <param name="devicePath">DISPLAYCONFIG_TARGET_DEVICE_NAME.monitorDevicePath.</param>
    /// <returns>The second '#' segment, e.g. "SDC420A"; "" when the path has none.</returns>
    /// <example>PnpIdFromDevicePath(@"\\?\DISPLAY#SDC420A#5&amp;1f4a#{e6f0}") returns "SDC420A".</example>
    public static string PnpIdFromDevicePath(string devicePath)
    {
        if (string.IsNullOrEmpty(devicePath)) return "";
        string[] parts = devicePath.Split('#');
        return parts.Length > 1 ? parts[1] : "";
    }

    /// <summary>The name a log line uses for a monitor.</summary>
    /// <param name="m">The monitor.</param>
    /// <returns>The trimmed friendly name, or the PnP id when the name is empty.</returns>
    /// <example>DisplayName of this PC's built-in panel is "SDC420A".</example>
    public static string DisplayName(MonitorInfo m)
    {
        return string.IsNullOrWhiteSpace(m.Name) ? (m.PnpId ?? "") : m.Name.Trim();
    }

    /// <summary>Identity of a placement for the move debounce: the display name plus the rectangle.</summary>
    /// <param name="m">The monitor.</param>
    /// <returns>A key that changes when the monitor or its rectangle changes.</returns>
    /// <example>MonitorKey(msi) is "MSI MP165 E6@2560,811,4480,1891".</example>
    public static string MonitorKey(MonitorInfo m)
    {
        return DisplayName(m) + "@" + m.Bounds;
    }

    /// <summary>The rectangle the HUD window fills on a monitor: its work area, so taskbars stay uncovered.</summary>
    /// <param name="m">The monitor.</param>
    /// <returns>The work area; the monitor rectangle when the work area is empty or not inside the monitor.</returns>
    /// <remarks>
    /// Physical pixels, so 150 % scaling needs no conversion here (the page sees CssPixels of the size).
    /// A taskbar on any edge only moves that edge; an auto-hide taskbar reserves nothing, so the work
    /// area is the whole monitor. Coordinates left of the primary stay negative.
    /// </remarks>
    /// <example>Placement(msi with a 72 px bottom taskbar) is 2560,811,4480,1819.</example>
    public static ScreenRect Placement(MonitorInfo m)
    {
        ScreenRect w = m.Work;
        return w.Width > 0 && w.Height > 0 && m.Bounds.Contains(w) ? w : m.Bounds;
    }

    /// <summary>Decides whether a fresh reading of the placed monitor only moved its work area (taskbar moved, resized or auto-hide toggled).</summary>
    /// <param name="placed">The monitor the HUD is on now.</param>
    /// <param name="fresh">The monitor the rules pick right now, read after the change.</param>
    /// <returns>True when both are the same placement (<see cref="MonitorKey"/>) and their <see cref="Placement"/> differs.</returns>
    /// <remarks>Such a change re-places at once; a different monitor or monitor rectangle still goes through <see cref="MoveDebounce"/>.</remarks>
    /// <example>WorkAreaChanged(msi, msi with a bottom taskbar) is true; WorkAreaChanged(msi, primary) is false.</example>
    public static bool WorkAreaChanged(MonitorInfo placed, MonitorInfo fresh)
    {
        if (placed == null || fresh == null || MonitorKey(placed) != MonitorKey(fresh)) return false;
        return !Placement(placed).Equals(Placement(fresh));
    }

    /// <summary>Lists monitors for a log line.</summary>
    /// <param name="monitors">The monitors.</param>
    /// <returns>Their display names, quoted and comma separated.</returns>
    static string Names(IEnumerable<MonitorInfo> monitors)
    {
        var parts = new List<string>();
        foreach (var m in monitors) parts.Add("\"" + DisplayName(m) + "\"");
        return string.Join(", ", parts);
    }

    /// <summary>How long a new target monitor must hold before the HUD moves there.</summary>
    public const long MoveDebounceMs = 2000;

    /// <summary>The navigation allow rule: only the HUD's own origin, parsed, never compared by prefix.</summary>
    /// <param name="uri">The navigation target or a message source (the full document URI).</param>
    /// <param name="port">The companion port.</param>
    /// <returns>True only for http, host 127.0.0.1, that port, and no user info.</returns>
    /// <example>IsAllowedNavigation("http://127.0.0.1:17865@evil.example/", 17865) is false.</example>
    public static bool IsAllowedNavigation(string uri, int port)
    {
        Uri u;
        if (string.IsNullOrEmpty(uri) || !Uri.TryCreate(uri, UriKind.Absolute, out u)) return false;
        return u.Scheme == "http" && u.Host == "127.0.0.1" && u.Port == port && u.UserInfo == "";
    }

    /// <summary>The link scheme rule for window.open and target=_blank (xterm turns printed URLs into these).</summary>
    /// <param name="raw">The URI the page asked to open. Untrusted: it may come from terminal output.</param>
    /// <returns>The parsed AbsoluteUri for http and https with a host; null for everything else.</returns>
    /// <remarks>The raw string never reaches ShellExecute; only this parsed form does.</remarks>
    /// <example>ExternalLink("javascript:alert(1)") is null; ExternalLink("HTTP://Example.com/a") is "http://example.com/a".</example>
    public static string ExternalLink(string raw)
    {
        Uri u;
        if (string.IsNullOrWhiteSpace(raw) || !Uri.TryCreate(raw, UriKind.Absolute, out u)) return null;
        if (u.Scheme != "http" && u.Scheme != "https") return null;
        if (u.IsUnc || u.IsFile || u.Host.Length == 0) return null;
        return u.AbsoluteUri;
    }

    /// <summary>The page HudHost opens. The token never goes in the URL.</summary>
    /// <param name="port">The companion port.</param>
    /// <returns>http://127.0.0.1:port/?host=desktop.</returns>
    /// <example>HudUrl(17865) is "http://127.0.0.1:17865/?host=desktop".</example>
    public static string HudUrl(int port)
    {
        return "http://127.0.0.1:" + port.ToString(CultureInfo.InvariantCulture) + "/?host=desktop";
    }

    /// <summary>The script injected into every document: gives the HUD page its port and token.</summary>
    /// <param name="port">The companion port.</param>
    /// <param name="token">The companion token (already checked by <see cref="ParseConfig"/>).</param>
    /// <returns>JavaScript that sets window.HUD_CONFIG only in the top window of the HUD origin.</returns>
    /// <remarks>The script also runs in child frames, so it gates itself. Strings are JSON-encoded.</remarks>
    /// <example>ConfigScript(17865, "abc") sets window.HUD_CONFIG = { port: 17865, token: "abc" } on http://127.0.0.1:17865.</example>
    public static string ConfigScript(int port, string token)
    {
        var json = new JavaScriptSerializer();
        string p = port.ToString(CultureInfo.InvariantCulture);
        return "if (window === window.top && location.origin === " + json.Serialize("http://127.0.0.1:" + p)
            + ") window.HUD_CONFIG = { port: " + p + ", token: " + json.Serialize(token) + " };";
    }

    /// <summary>Minimum gap between two accepted menu messages.</summary>
    public const long MenuGapMs = 300;
    /// <summary>Longest JSON text any parser here reads.</summary>
    public const int MaxJsonChars = 4096;

    /// <summary>Parses a JSON object with the in-box serializer.</summary>
    /// <param name="json">Untrusted JSON text.</param>
    /// <returns>The object's members, or null for anything that is not a JSON object (strings, arrays, numbers, bad JSON, over 4096 chars).</returns>
    /// <example>ParseObject("{\"a\":1}")["a"] is 1; ParseObject("\"x\"") is null.</example>
    public static IDictionary<string, object> ParseObject(string json)
    {
        if (string.IsNullOrEmpty(json) || json.Length > MaxJsonChars) return null;
        try { return new JavaScriptSerializer().DeserializeObject(json) as IDictionary<string, object>; }
        catch (ArgumentException) { return null; }
        catch (InvalidOperationException) { return null; }
        catch (OverflowException) { return null; }
        catch (FormatException) { return null; }
    }

    /// <summary>Reads a JSON number as produced by JavaScriptSerializer (int, long, decimal or double).</summary>
    /// <param name="o">A parsed JSON value.</param>
    /// <param name="value">The number, or 0.</param>
    /// <returns>True for a finite number; false for strings, booleans, null, NaN and infinity.</returns>
    /// <example>TryNumber(12, out v) is true with v = 12.0; TryNumber("12", out v) is false.</example>
    public static bool TryNumber(object o, out double value)
    {
        value = 0;
        if (!(o is int || o is long || o is decimal || o is double)) return false;
        value = Convert.ToDouble(o, CultureInfo.InvariantCulture);
        return !double.IsNaN(value) && !double.IsInfinity(value);
    }

    /// <summary>Converts a point in CSS pixels of the page to screen pixels.</summary>
    /// <param name="cssX">X in CSS pixels, from the page.</param>
    /// <param name="cssY">Y in CSS pixels, from the page.</param>
    /// <param name="dpi">GetDpiForWindow of the host after placement (96 = 100 %).</param>
    /// <param name="originX">Screen X of the view's top-left corner.</param>
    /// <param name="originY">Screen Y of the view's top-left corner.</param>
    /// <param name="screenX">Screen X in physical pixels.</param>
    /// <param name="screenY">Screen Y in physical pixels.</param>
    /// <example>CssToScreen(100, 50, 144, 2560, 811, out x, out y) gives 2710, 886.</example>
    public static void CssToScreen(double cssX, double cssY, int dpi, int originX, int originY, out int screenX, out int screenY)
    {
        double scale = dpi / 96.0;
        screenX = originX + (int)Math.Round(cssX * scale, MidpointRounding.AwayFromZero);
        screenY = originY + (int)Math.Round(cssY * scale, MidpointRounding.AwayFromZero);
    }

    /// <summary>Converts a length in physical pixels to CSS pixels.</summary>
    /// <param name="physical">Length in physical pixels.</param>
    /// <param name="dpi">The window DPI (96 = 100 %).</param>
    /// <returns>The length in CSS pixels.</returns>
    /// <example>CssPixels(1920, 144) is 1280.</example>
    public static double CssPixels(int physical, int dpi)
    {
        return physical * 96.0 / dpi;
    }

    /// <summary>Finds the window that hosts the desktop icons (Rainmeter System.cpp:274-328, without its OS version gate).</summary>
    /// <param name="progman">Facts of GetShellWindow() when its class is Progman; null when the shell is absent.</param>
    /// <param name="workerWs">Facts of every top-level WorkerW.</param>
    /// <returns>Progman's handle when it holds SHELLDLL_DefView; else the first visible WorkerW of the shell process that holds it; else 0.</returns>
    /// <example>On build 26200 SHELLDLL_DefView is a child of Progman, so the result is Progman.</example>
    public static long ChooseIconHost(ShellWindowFacts progman, IList<ShellWindowFacts> workerWs)
    {
        if (progman == null || progman.Handle == 0) return 0;
        if (progman.HasDefView) return progman.Handle;
        if (workerWs != null) foreach (var w in workerWs) if (w.Visible && w.InShellProcess && w.HasDefView) return w.Handle;
        return 0;
    }

    /// <summary>The show-desktop probe (Rainmeter System.cpp:522-531).</summary>
    /// <param name="zOrderTopFirst">Every top-level window handle, top of the z-order first.</param>
    /// <param name="reference">The hidden reference window pinned at HWND_BOTTOM.</param>
    /// <param name="iconHost">The result of <see cref="ChooseIconHost"/>.</param>
    /// <returns>ShowDesktop when the icon host is above the reference window, Normal when below, ShellAbsent without an icon host.</returns>
    /// <example>ProbeState([progman, app, reference, hud], reference, progman) is ShowDesktop.</example>
    public static DesktopState ProbeState(IList<long> zOrderTopFirst, long reference, long iconHost)
    {
        if (iconHost == 0) return DesktopState.ShellAbsent;
        int icon = zOrderTopFirst.IndexOf(iconHost);
        if (icon < 0) return DesktopState.ShellAbsent;
        int refIndex = zOrderTopFirst.IndexOf(reference);
        if (refIndex < 0) return DesktopState.Normal;
        return icon < refIndex ? DesktopState.ShowDesktop : DesktopState.Normal;
    }

    /// <summary>The name a status line uses for a state.</summary>
    /// <param name="s">The state.</param>
    /// <returns>"normal", "show-desktop" or "shell-absent".</returns>
    /// <example>StateName(DesktopState.ShowDesktop) is "show-desktop".</example>
    public static string StateName(DesktopState s)
    {
        return s == DesktopState.ShowDesktop ? "show-desktop" : s == DesktopState.Normal ? "normal" : "shell-absent";
    }

    /// <summary>The probe timer period (Rainmeter System.cpp:34-35).</summary>
    /// <param name="s">The current state.</param>
    /// <returns>100 ms while in show-desktop, else 250 ms.</returns>
    /// <example>ProbeIntervalMs(DesktopState.Normal) is 250.</example>
    public static int ProbeIntervalMs(DesktopState s)
    {
        return s == DesktopState.ShowDesktop ? 100 : 250;
    }

    /// <summary>Extended style: click-through.</summary>
    public const int WS_EX_TRANSPARENT = 0x00000020;
    /// <summary>Extended style: tool window (no taskbar button, no Alt+Tab).</summary>
    public const int WS_EX_TOOLWINDOW = 0x00000080;
    /// <summary>Extended style: layered window.</summary>
    public const int WS_EX_LAYERED = 0x00080000;
    /// <summary>Extended style: never activated by a click.</summary>
    public const int WS_EX_NOACTIVATE = 0x08000000;

    /// <summary>Decides whether a window can hide the HUD.</summary>
    /// <param name="w">The window's facts.</param>
    /// <returns>True for a visible, not minimized, not cloaked window of another process that is not the shell desktop and not a click-through overlay.</returns>
    /// <example>A WS_EX_TRANSPARENT overlay is not counted.</example>
    public static bool IsCounted(WindowFacts w)
    {
        if (!w.Visible || w.Minimized || w.Cloaked || w.Ours) return false;
        if (w.ClassName == "Progman" || w.ClassName == "WorkerW") return false;
        if ((w.ExStyle & WS_EX_TRANSPARENT) != 0) return false;
        if ((w.ExStyle & WS_EX_LAYERED) != 0 && w.LayeredAlpha == 0) return false;
        if ((w.ExStyle & WS_EX_NOACTIVATE) != 0 && (w.ExStyle & WS_EX_TOOLWINDOW) != 0) return false;
        return true;
    }

    /// <summary>The pause rule: why the HUD should stop drawing, if at all.</summary>
    /// <param name="windows">Every top-level window's facts.</param>
    /// <param name="workArea">The HUD monitor's work area.</param>
    /// <param name="locked">True while the session is locked.</param>
    /// <param name="displayOff">True while the console display state is off.</param>
    /// <returns>"locked", "display-off" or "covered"; null when the HUD should draw.</returns>
    /// <remarks>Containment, not equality: a maximized window overhangs its monitor by 8 px. A full-screen app on another monitor never pauses the HUD.</remarks>
    /// <example>PauseReason([maximized window on the HUD monitor], work, false, false) is "covered".</example>
    public static string PauseReason(IList<WindowFacts> windows, ScreenRect workArea, bool locked, bool displayOff)
    {
        if (locked) return "locked";
        if (displayOff) return "display-off";
        foreach (var w in windows) if (IsCounted(w) && w.Bounds.Contains(workArea)) return "covered";
        return null;
    }

    /// <summary>Idle time before HudHost exits to move onto a new WebView2 runtime.</summary>
    public const long IdleExitMs = 60000;
    /// <summary>Render process reloads allowed per window.</summary>
    public const int MaxReloads = 5;
    /// <summary>The reload window.</summary>
    public const long ReloadWindowMs = 60000;

    /// <summary>Time since the last input, from GetTickCount and LASTINPUTINFO.dwTime.</summary>
    /// <param name="nowTick">(uint)Environment.TickCount.</param>
    /// <param name="lastInputTick">LASTINPUTINFO.dwTime.</param>
    /// <returns>Idle ms; correct across the 49-day wrap of the tick counter.</returns>
    /// <example>IdleMs(5, uint.MaxValue - 4) is 10.</example>
    public static long IdleMs(uint nowTick, uint lastInputTick)
    {
        return unchecked(nowTick - lastInputTick);
    }

    /// <summary>The idle gate for a runtime update restart.</summary>
    /// <param name="idleMs">Idle time in ms.</param>
    /// <returns>True from 60 000 ms on.</returns>
    /// <example>IdleLongEnough(59999) is false.</example>
    public static bool IdleLongEnough(long idleMs)
    {
        return idleMs >= IdleExitMs;
    }

    /// <summary>Allowed token characters. \z, not $: $ also matches before a final newline.</summary>
    static readonly Regex TokenPattern = new Regex("^[A-Za-z0-9_-]{1,512}\\z");

    /// <summary>Parses the one config line the companion writes on stdin.</summary>
    /// <param name="line">{"port":17865,"token":"...","monitor":"secondary","pid":1234}.</param>
    /// <returns>The config; a missing or blank monitor becomes "secondary".</returns>
    /// <exception cref="FormatException">The line is not a JSON object, or port, token or pid is invalid. The message says which and what is expected.</exception>
    /// <example>ParseConfig("{\"port\":17865,\"token\":\"ab\",\"pid\":7}").Monitor is "secondary".</example>
    public static HostConfig ParseConfig(string line)
    {
        IDictionary<string, object> o = ParseObject(line);
        if (o == null) throw new FormatException("the stdin config line is not a JSON object; the companion sends {\"port\":17865,\"token\":\"...\",\"monitor\":\"secondary\",\"pid\":1234}");
        var c = new HostConfig();
        c.Port = WholeNumber(o, "port", 1, 65535, "config port must be a whole number from 1 to 65535");
        c.Pid = WholeNumber(o, "pid", 1, int.MaxValue, "config pid must be the companion's process id (a whole number above 0)");
        object token;
        if (!o.TryGetValue("token", out token) || !(token is string) || !TokenPattern.IsMatch((string)token)) {
            throw new FormatException("config token must be 1 to 512 letters, digits, '-' or '_' (install.ps1 generates one)");
        }
        c.Token = (string)token;
        object monitor;
        string m = o.TryGetValue("monitor", out monitor) ? monitor as string : null;
        c.Monitor = m != null && m.Trim().Length > 0 ? m.Trim() : "secondary";
        return c;
    }

    /// <summary>Reads a whole number member inside a range.</summary>
    /// <param name="o">The parsed object.</param>
    /// <param name="key">The member name.</param>
    /// <param name="min">Smallest allowed value.</param>
    /// <param name="max">Largest allowed value.</param>
    /// <param name="error">The message when the member is missing or invalid.</param>
    /// <returns>The value.</returns>
    /// <exception cref="FormatException">The member is missing, not a number, not whole, or out of range.</exception>
    static int WholeNumber(IDictionary<string, object> o, string key, int min, int max, string error)
    {
        object v;
        double d;
        if (!o.TryGetValue(key, out v) || !TryNumber(v, out d) || d != Math.Floor(d) || d < min || d > max) throw new FormatException(error);
        return (int)d;
    }

    /// <summary>Parses HudHost's command line.</summary>
    /// <param name="args">The argv. The companion passes none; smoke runs pass --exit-after-ms.</param>
    /// <returns>The options.</returns>
    /// <exception cref="FormatException">An unknown argument, or --exit-after-ms without a positive whole number.</exception>
    /// <example>ParseArgs(new[] { "--exit-after-ms", "12000" }).ExitAfterMs is 12000.</example>
    public static HostOptions ParseArgs(string[] args)
    {
        var o = new HostOptions();
        for (int i = 0; i < args.Length; i++) {
            if (args[i] == "--dwm-transparency") { o.DwmTransparency = true; continue; }
            if (args[i] != "--exit-after-ms") throw new FormatException("unknown argument \"" + args[i] + "\"; HudHost takes --exit-after-ms <ms> and --dwm-transparency");
            long ms;
            if (i + 1 >= args.Length || !long.TryParse(args[i + 1], NumberStyles.None, CultureInfo.InvariantCulture, out ms) || ms <= 0) {
                throw new FormatException("--exit-after-ms needs a positive whole number of milliseconds");
            }
            o.ExitAfterMs = ms;
            i++;
        }
        return o;
    }

    /// <summary>Builds one stdout status line.</summary>
    /// <param name="t">The status type, e.g. "nav".</param>
    /// <param name="pairs">Name/value items: name, value, name, value.</param>
    /// <returns>Compact JSON with "t" first, e.g. {"t":"nav","ok":true}.</returns>
    /// <exception cref="ArgumentException">An odd number of items.</exception>
    /// <example>Status("exit", "code", 0, "reason", "stdin closed").</example>
    public static string Status(string t, params object[] pairs)
    {
        if (pairs.Length % 2 != 0) throw new ArgumentException("Status takes name/value pairs");
        var d = new Dictionary<string, object>();
        d["t"] = t;
        for (int i = 0; i < pairs.Length; i += 2) d[(string)pairs[i]] = pairs[i + 1];
        return new JavaScriptSerializer().Serialize(d);
    }

    // more rules are added above this line
}

// more types are added below this line

/// <summary>Delays monitor moves by <see cref="HostLogic.MoveDebounceMs"/>, so sleep, hotplug and RDP flaps do not bounce the HUD.</summary>
sealed class MoveDebounce
{
    string current;
    string pending;
    long pendingSince;

    /// <summary>Starts with the placement the HUD already has.</summary>
    /// <param name="currentKey">The <see cref="HostLogic.MonitorKey"/> of the current placement.</param>
    /// <example>var moves = new MoveDebounce(HostLogic.MonitorKey(monitor));</example>
    public MoveDebounce(string currentKey) { current = currentKey; }

    /// <summary>The applied placement key.</summary>
    public string Current { get { return current; } }

    /// <summary>True while a different target waits for its 2 s.</summary>
    public bool Pending { get { return pending != null; } }

    /// <summary>Feeds the latest target and says whether to move now.</summary>
    /// <param name="targetKey">The key of the monitor the rules pick right now.</param>
    /// <param name="nowMs">A monotonic time in ms.</param>
    /// <returns>True exactly once, when the same new target has held for 2000 ms.</returns>
    /// <example>Update("B", 0) is false; Update("B", 2000) is true.</example>
    public bool Update(string targetKey, long nowMs)
    {
        if (targetKey == current) { pending = null; return false; }
        if (targetKey != pending) { pending = targetKey; pendingSince = nowMs; return false; }
        if (nowMs - pendingSince < HostLogic.MoveDebounceMs) return false;
        current = targetKey;
        pending = null;
        return true;
    }
}

/// <summary>A validated request to open the desktop menu, in CSS pixels of the page.</summary>
sealed class MenuRequest
{
    /// <summary>X in CSS pixels.</summary>
    public double X;
    /// <summary>Y in CSS pixels.</summary>
    public double Y;
}

/// <summary>Validates WebMessageReceived messages. Holds the rate limit state, so one instance per host window.</summary>
sealed class MessageGate
{
    bool accepted;
    long lastMs;

    /// <summary>Accepts only { "t": "desktopMenu", "x": number, "y": number } from the HUD page, inside the view, at most one per 300 ms.</summary>
    /// <param name="source">e.Source: the full URI of the sending document.</param>
    /// <param name="json">e.WebMessageAsJson.</param>
    /// <param name="port">The companion port.</param>
    /// <param name="viewWidth">View width in CSS pixels.</param>
    /// <param name="viewHeight">View height in CSS pixels.</param>
    /// <param name="nowMs">A monotonic time in ms.</param>
    /// <returns>The request, or null when the message must be ignored.</returns>
    /// <example>Accept("http://127.0.0.1:17865/?host=desktop", "{\"t\":\"desktopMenu\",\"x\":1,\"y\":2}", 17865, 1280, 720, 0) returns X=1, Y=2.</example>
    public MenuRequest Accept(string source, string json, int port, double viewWidth, double viewHeight, long nowMs)
    {
        if (!HostLogic.IsAllowedNavigation(source, port)) return null;
        IDictionary<string, object> o = HostLogic.ParseObject(json);
        if (o == null || o.Count != 3) return null;
        object t, ox, oy;
        if (!o.TryGetValue("t", out t) || !"desktopMenu".Equals(t)) return null;
        double x, y;
        if (!o.TryGetValue("x", out ox) || !o.TryGetValue("y", out oy) || !HostLogic.TryNumber(ox, out x) || !HostLogic.TryNumber(oy, out y)) return null;
        if (x < 0 || y < 0 || x >= viewWidth || y >= viewHeight) return null;
        if (accepted && nowMs - lastMs < HostLogic.MenuGapMs) return null;
        accepted = true;
        lastMs = nowMs;
        return new MenuRequest { X = x, Y = y };
    }
}

/// <summary>Where the desktop stands in the z-order relative to the HUD's reference window.</summary>
enum DesktopState
{
    /// <summary>No shell window or no icon host (Explorer is restarting or absent).</summary>
    ShellAbsent,
    /// <summary>The icon host is below the reference window: the HUD sits pinned at the bottom.</summary>
    Normal,
    /// <summary>The icon host is above the reference window (Win+D, the show-desktop corner).</summary>
    ShowDesktop,
}

/// <summary>Plain facts about Progman or a WorkerW, for <see cref="HostLogic.ChooseIconHost"/>.</summary>
sealed class ShellWindowFacts
{
    /// <summary>The window handle as a number.</summary>
    public long Handle;
    /// <summary>IsWindowVisible.</summary>
    public bool Visible;
    /// <summary>True when the window belongs to the shell window's process (Explorer).</summary>
    public bool InShellProcess;
    /// <summary>True when SHELLDLL_DefView is a direct child.</summary>
    public bool HasDefView;
}

/// <summary>Plain facts about one top-level window, for the pause rule. Filled by PauseWatch.cs.</summary>
sealed class WindowFacts
{
    /// <summary>GetWindowRect in physical pixels.</summary>
    public ScreenRect Bounds;
    /// <summary>IsWindowVisible.</summary>
    public bool Visible;
    /// <summary>IsIconic.</summary>
    public bool Minimized;
    /// <summary>DWMWA_CLOAKED is non-zero (e.g. on another virtual desktop).</summary>
    public bool Cloaked;
    /// <summary>The window belongs to HudHost itself.</summary>
    public bool Ours;
    /// <summary>The window class name.</summary>
    public string ClassName = "";
    /// <summary>GWL_EXSTYLE.</summary>
    public int ExStyle;
    /// <summary>Layered alpha from GetLayeredWindowAttributes; 255 when unknown or not layered.</summary>
    public int LayeredAlpha = 255;
}

/// <summary>Caps reloads after render process exits: 5 per 60 s, then the host exits for a respawn.</summary>
sealed class ReloadCap
{
    readonly Queue<long> times = new Queue<long>();

    /// <summary>Asks for one reload now.</summary>
    /// <param name="nowMs">A monotonic time in ms.</param>
    /// <returns>True when the reload may happen; false when 5 already happened in the last 60 s.</returns>
    /// <example>Five calls within a minute return true; the sixth returns false.</example>
    public bool TryReload(long nowMs)
    {
        while (times.Count > 0 && nowMs - times.Peek() >= HostLogic.ReloadWindowMs) times.Dequeue();
        if (times.Count >= HostLogic.MaxReloads) return false;
        times.Enqueue(nowMs);
        return true;
    }
}

/// <summary>The config the companion sends on stdin.</summary>
sealed class HostConfig
{
    /// <summary>The companion port.</summary>
    public int Port;
    /// <summary>The companion token; only ever put into the injected script.</summary>
    public string Token;
    /// <summary>desktopHost.monitor.</summary>
    public string Monitor;
    /// <summary>The companion's process id; HudHost exits when it exits.</summary>
    public int Pid;
}

/// <summary>HudHost's command line options.</summary>
sealed class HostOptions
{
    /// <summary>Exit by itself after this many ms (smoke runs); 0 = never.</summary>
    public long ExitAfterMs;
    /// <summary>Use DwmExtendFrameIntoClientArea instead of WS_EX_NOREDIRECTIONBITMAP for transparency.</summary>
    public bool DwmTransparency;
}
