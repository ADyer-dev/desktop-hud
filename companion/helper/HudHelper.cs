// HudHelper: native side-car for the Desktop HUD companion.
//
// Wallpaper Engine forwards mouse input to web wallpapers but never keyboard
// input. This helper installs a low-level keyboard hook that, ONLY while
// capture is enabled by the companion AND the desktop (Progman/WorkerW) is the
// foreground window, swallows key presses and reports them on stdout so the
// wallpaper can route them into its terminal / text inputs.
//
// It also handles the things a sandboxed web page can't: clipboard access,
// now-playing info + controls (Windows media sessions, e.g. Spotify), and
// foreground-window change notifications.
//
// Protocol: newline-delimited commands on stdin, JSON lines on stdout.
//   stdin : capture 1|0 | media playpause|next|prev | seek <seconds> | clipset <base64 utf8> | clipget
//   stdout: {"t":"key",...} | {"t":"fg","desktop":true} | {"t":"clip","text":"..."} | {"t":"ready"}
//           {"t":"media",...} | {"t":"art","data":"data:image/...;base64,..."}
//
// Build: see install.ps1 (references System32\WinMetadata for the media APIs).

using System;
using System.Collections.Concurrent;
using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using Windows.Foundation;
using Windows.Media.Control;
using Windows.Storage.Streams;

static class HudHelper
{
    const int WH_KEYBOARD_LL = 13;
    const int WM_KEYDOWN = 0x0100, WM_SYSKEYDOWN = 0x0104;
    const uint EVENT_SYSTEM_FOREGROUND = 0x0003, WINEVENT_OUTOFCONTEXT = 0;
    const uint EVENT_SYSTEM_MOVESIZESTART = 0x000A, EVENT_SYSTEM_MOVESIZEEND = 0x000B;
    const uint LLKHF_INJECTED = 0x10;

    [StructLayout(LayoutKind.Sequential)]
    struct KBDLLHOOKSTRUCT { public uint vkCode, scanCode, flags, time; public IntPtr dwExtraInfo; }

    delegate IntPtr LowLevelKeyboardProc(int nCode, IntPtr wParam, IntPtr lParam);
    delegate void WinEventProc(IntPtr hook, uint evt, IntPtr hwnd, int idObject, int idChild, uint thread, uint time);

    [DllImport("user32.dll", SetLastError = true)] static extern IntPtr SetWindowsHookEx(int idHook, LowLevelKeyboardProc fn, IntPtr hMod, uint threadId);
    [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr hhk, int nCode, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll")] static extern IntPtr SetWinEventHook(uint min, uint max, IntPtr hmod, WinEventProc fn, uint pid, uint tid, uint flags);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr hWnd, StringBuilder sb, int max);
    [DllImport("user32.dll")] static extern short GetKeyState(int vk);
    [DllImport("user32.dll")] static extern short GetAsyncKeyState(int vk);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hWnd, IntPtr pid);
    [DllImport("user32.dll")] static extern IntPtr GetKeyboardLayout(uint thread);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int ToUnicodeEx(uint vk, uint scan, byte[] state, StringBuilder buf, int bufSize, uint flags, IntPtr hkl);
    [DllImport("user32.dll")] static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern IntPtr GetModuleHandle(string name);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr hWnd, StringBuilder sb, int max);
    [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT p);
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    [StructLayout(LayoutKind.Sequential)] struct POINT { public int X, Y; }

    static LowLevelKeyboardProc hookProc = HookCallback; // keep delegates alive (GC)
    static WinEventProc fgProc = ForegroundChanged;
    static WinEventProc moveProc = WindowMoved;
    static volatile bool capture = false;
    static readonly bool[] swallowedDown = new bool[256];
    static readonly BlockingCollection<string> outQueue = new BlockingCollection<string>();
    static Control ui; // marshals clipboard work onto the STA UI thread

    [STAThread]
    static void Main()
    {
        SetProcessDPIAware(); // physical pixels, matching the wallpaper's layout
        ui = new Control();
        ui.CreateControl();

        var writer = new Thread(() => {
            var stdout = Console.OpenStandardOutput();
            foreach (var line in outQueue.GetConsumingEnumerable()) {
                var bytes = Encoding.UTF8.GetBytes(line + "\n");
                try { stdout.Write(bytes, 0, bytes.Length); stdout.Flush(); } catch { Environment.Exit(0); }
            }
        });
        writer.IsBackground = true;
        writer.Start();

        var reader = new Thread(ReadCommands);
        reader.IsBackground = true;
        reader.Start();

        var media = new Thread(MediaLoop);
        media.IsBackground = true;
        media.Start();

        using (var proc = Process.GetCurrentProcess())
        using (var mod = proc.MainModule)
            SetWindowsHookEx(WH_KEYBOARD_LL, hookProc, GetModuleHandle(mod.ModuleName), 0);
        SetWinEventHook(EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND, IntPtr.Zero, fgProc, 0, 0, WINEVENT_OUTOFCONTEXT);
        SetWinEventHook(EVENT_SYSTEM_MOVESIZESTART, EVENT_SYSTEM_MOVESIZEEND, IntPtr.Zero, moveProc, 0, 0, WINEVENT_OUTOFCONTEXT);

        Emit("{\"t\":\"ready\",\"desktop\":" + (DesktopIsForeground() ? "true" : "false") + "}");
        Application.Run();
    }

    static void ReadCommands()
    {
        string line;
        while ((line = Console.ReadLine()) != null) {
            line = line.Trim();
            int sp = line.IndexOf(' ');
            string cmd = sp < 0 ? line : line.Substring(0, sp);
            string arg = sp < 0 ? "" : line.Substring(sp + 1);
            try {
                switch (cmd) {
                    case "capture": capture = arg == "1"; break;
                    case "media": Media(arg); break;
                    case "seek": Seek(double.Parse(arg, CultureInfo.InvariantCulture)); break;
                    case "clipset": {
                        string text = Encoding.UTF8.GetString(Convert.FromBase64String(arg));
                        ui.BeginInvoke((MethodInvoker)delegate { try { Clipboard.SetText(text); } catch { } });
                        break;
                    }
                    case "clipget":
                        ui.BeginInvoke((MethodInvoker)delegate {
                            string t = "";
                            try { if (Clipboard.ContainsText()) t = Clipboard.GetText(); } catch { }
                            Emit("{\"t\":\"clip\",\"text\":" + Json(t) + "}");
                        });
                        break;
                }
            } catch (Exception e) {
                Emit("{\"t\":\"error\",\"message\":" + Json(e.Message) + "}");
            }
        }
        Environment.Exit(0); // companion went away
    }

    // ------------------------------------------------------------ now playing
    // Windows media sessions (the volume-flyout player): works for Spotify,
    // browsers, etc. without Wallpaper Engine's media integration.
    static GlobalSystemMediaTransportControlsSessionManager smtc;
    static readonly object smtcLock = new object();
    static string lastKey = "", lastArtKey = null;
    static DateTime lastEmit = DateTime.MinValue;
    // Windows hands long-lived processes stale media properties unless they listen for the
    // change events, so: subscribe to them (they wake the poll loop immediately) and also
    // rebuild the session manager periodically as a safety net.
    static readonly AutoResetEvent mediaChanged = new AutoResetEvent(false);
    static readonly System.Collections.Generic.HashSet<string> subscribed = new System.Collections.Generic.HashSet<string>();
    static DateTime smtcCreated = DateTime.MinValue;
    const int SMTC_REFRESH_SECONDS = 15;

    static void EnsureManager()
    {
        if (smtc != null && (DateTime.Now - smtcCreated).TotalSeconds < SMTC_REFRESH_SECONDS) return;
        var fresh = Wait(GlobalSystemMediaTransportControlsSessionManager.RequestAsync());
        if (fresh == null) return;
        smtc = fresh;
        smtcCreated = DateTime.Now;
        subscribed.Clear();
        // WinRT events need System.Runtime.InteropServices.WindowsRuntime.dll referenced (see install.ps1).
        smtc.CurrentSessionChanged += (m, e) => mediaChanged.Set();
        smtc.SessionsChanged += (m, e) => mediaChanged.Set();
    }

    static void Subscribe(GlobalSystemMediaTransportControlsSession s)
    {
        if (!subscribed.Add(s.SourceAppUserModelId)) return;
        s.MediaPropertiesChanged += (x, e) => mediaChanged.Set();
        s.PlaybackInfoChanged += (x, e) => mediaChanged.Set();
    }

    // Polls instead of AsTask(): AsTask needs the SDK-only unified Windows.winmd.
    static T Wait<T>(IAsyncOperation<T> op)
    {
        for (int i = 0; op.Status == AsyncStatus.Started && i < 600; i++) Thread.Sleep(5);
        return op.Status == AsyncStatus.Completed ? op.GetResults() : default(T);
    }

    static bool IsPlaying(GlobalSystemMediaTransportControlsSession s)
    {
        var pb = s.GetPlaybackInfo();
        return pb != null && pb.PlaybackStatus == GlobalSystemMediaTransportControlsSessionPlaybackStatus.Playing;
    }

    // Prefer whatever is playing (current session first), then Spotify, then the current session.
    static GlobalSystemMediaTransportControlsSession PickSession()
    {
        EnsureManager();
        if (smtc == null) return null;
        var sessions = smtc.GetSessions();
        foreach (var s in sessions) Subscribe(s);
        var current = smtc.GetCurrentSession();
        if (current != null && IsPlaying(current)) return current;
        GlobalSystemMediaTransportControlsSession spotify = null;
        foreach (var s in sessions) {
            if (IsPlaying(s)) return s;
            if (spotify == null && s.SourceAppUserModelId.IndexOf("spotify", StringComparison.OrdinalIgnoreCase) >= 0) spotify = s;
        }
        return spotify ?? current;
    }

    static void MediaLoop()
    {
        while (true) {
            try { lock (smtcLock) PollMedia(); }
            catch { smtc = null; } // session manager can go stale; recreate next tick
            // Wake early on a Windows media event (track/playback/session change), else poll every second.
            if (mediaChanged.WaitOne(1000)) {
                Thread.Sleep(150); // let the player finish publishing title + art together
                lock (smtcLock) lastKey = "";
            }
        }
    }

    static string Num(double d) { return d.ToString("0.###", CultureInfo.InvariantCulture); }

    static void PollMedia()
    {
        var s = PickSession();
        if (s == null) {
            if (lastKey != "none") { lastKey = "none"; lastArtKey = null; Emit("{\"t\":\"media\",\"active\":false}"); }
            return;
        }
        var p = Wait(s.TryGetMediaPropertiesAsync());
        var pb = s.GetPlaybackInfo();
        var tl = s.GetTimelineProperties();
        string title = p != null ? p.Title ?? "" : "", artist = p != null ? p.Artist ?? "" : "", album = p != null ? p.AlbumTitle ?? "" : "";
        string status = pb != null ? pb.PlaybackStatus.ToString() : "Unknown";
        double dur = (tl.EndTime - tl.StartTime).TotalSeconds;
        double pos = (tl.Position - tl.StartTime).TotalSeconds;
        // Players only update the timeline occasionally; extrapolate from its timestamp.
        if (status == "Playing" && tl.LastUpdatedTime.Year > 2000) pos += (DateTimeOffset.Now - tl.LastUpdatedTime).TotalSeconds;
        if (dur > 0) pos = Math.Max(0, Math.Min(pos, dur));

        string key = s.SourceAppUserModelId + "|" + title + "|" + artist + "|" + status + "|" + Math.Round(dur);
        if (key != lastKey || (DateTime.Now - lastEmit).TotalSeconds >= 3) {
            lastKey = key;
            lastEmit = DateTime.Now;
            Emit("{\"t\":\"media\",\"active\":true,\"app\":" + Json(s.SourceAppUserModelId) +
                 ",\"title\":" + Json(title) + ",\"artist\":" + Json(artist) + ",\"album\":" + Json(album) +
                 ",\"status\":" + Json(status) + ",\"position\":" + Num(pos) + ",\"duration\":" + Num(dur) + "}");
        }
        string artKey = title + "|" + artist + "|" + album;
        if (artKey != lastArtKey && p != null) { lastArtKey = artKey; EmitArt(p.Thumbnail); }
    }

    static void EmitArt(IRandomAccessStreamReference thumb)
    {
        string data = "";
        try {
            if (thumb != null) {
                var stream = Wait(thumb.OpenReadAsync());
                if (stream != null && stream.Size > 0 && stream.Size < 8 * 1024 * 1024) {
                    uint size = (uint)stream.Size;
                    var reader = new DataReader(stream.GetInputStreamAt(0));
                    Wait((IAsyncOperation<uint>)reader.LoadAsync(size));
                    var bytes = new byte[size];
                    reader.ReadBytes(bytes);
                    string mime = string.IsNullOrEmpty(stream.ContentType) ? "image/jpeg" : stream.ContentType;
                    data = "data:" + mime + ";base64," + Convert.ToBase64String(bytes);
                }
            }
        } catch { data = ""; }
        Emit("{\"t\":\"art\",\"data\":" + Json(data) + "}");
    }

    static void Media(string action)
    {
        lock (smtcLock) {
            GlobalSystemMediaTransportControlsSession s = null;
            try { s = PickSession(); } catch { smtc = null; }
            bool ok = false;
            if (s != null) {
                try {
                    switch (action) {
                        case "playpause": ok = Wait(s.TryTogglePlayPauseAsync()); break;
                        case "next": ok = Wait(s.TrySkipNextAsync()); break;
                        case "prev": ok = Wait(s.TrySkipPreviousAsync()); break;
                    }
                } catch { ok = false; }
            }
            if (!ok) MediaKey(action);
            lastKey = ""; // push fresh state on the next poll
        }
    }

    static void Seek(double seconds)
    {
        lock (smtcLock) {
            try {
                var s = PickSession();
                if (s != null) Wait(s.TryChangePlaybackPositionAsync((long)(seconds * 10000000)));
            } catch { }
            lastKey = "";
        }
    }

    static void MediaKey(string action)
    {
        byte vk;
        switch (action) {
            case "playpause": vk = 0xB3; break;
            case "next": vk = 0xB0; break;
            case "prev": vk = 0xB1; break;
            default: return;
        }
        keybd_event(vk, 0, 1 /*EXTENDED*/, UIntPtr.Zero);
        keybd_event(vk, 0, 1 | 2 /*KEYUP*/, UIntPtr.Zero);
    }

    static bool DesktopIsForeground()
    {
        var sb = new StringBuilder(64);
        GetClassName(GetForegroundWindow(), sb, sb.Capacity);
        string c = sb.ToString();
        return c == "Progman" || c == "WorkerW";
    }

    static void ForegroundChanged(IntPtr hook, uint evt, IntPtr hwnd, int idObject, int idChild, uint thread, uint time)
    {
        Emit("{\"t\":\"fg\",\"desktop\":" + (DesktopIsForeground() ? "true" : "false") + "}");
    }

    // A window drag started/ended anywhere: report it so the companion can dock terminal
    // windows dropped onto the wallpaper's terminal widget.
    static void WindowMoved(IntPtr hook, uint evt, IntPtr hwnd, int idObject, int idChild, uint thread, uint time)
    {
        if (idObject != 0 || hwnd == IntPtr.Zero) return; // OBJID_WINDOW only
        var title = new StringBuilder(512);
        var cls = new StringBuilder(128);
        GetWindowText(hwnd, title, title.Capacity);
        GetClassName(hwnd, cls, cls.Capacity);
        POINT p;
        GetCursorPos(out p);
        Emit("{\"t\":\"move\",\"phase\":\"" + (evt == EVENT_SYSTEM_MOVESIZESTART ? "start" : "end") +
             "\",\"title\":" + Json(title.ToString()) + ",\"cls\":" + Json(cls.ToString()) +
             ",\"x\":" + p.X + ",\"y\":" + p.Y + "}");
    }

    static bool Down(int vk) { return (GetAsyncKeyState(vk) & 0x8000) != 0; }

    // Keys that must always reach Windows, even while capturing.
    static bool IsPassThrough(uint vk, bool alt, bool win)
    {
        if (win) return true;                                  // Win+anything
        if (vk == 0x5B || vk == 0x5C) return true;             // LWin / RWin
        if (vk >= 0x10 && vk <= 0x12) return true;             // Shift / Ctrl / Alt
        if (vk >= 0xA0 && vk <= 0xA5) return true;             // L/R Shift, Ctrl, Alt
        if (vk == 0x14 || vk == 0x90 || vk == 0x91) return true; // Caps / Num / Scroll lock
        if (vk == 0x2C) return true;                           // PrintScreen
        if (vk >= 0xAD && vk <= 0xB7) return true;             // volume + media keys
        if (alt && (vk == 0x09 || vk == 0x1B)) return true;    // Alt+Tab, Alt+Esc
        if (Down(0x11) && vk == 0x1B) return true;             // Ctrl+Esc (Start)
        return false;
    }

    static IntPtr HookCallback(int nCode, IntPtr wParam, IntPtr lParam)
    {
        if (nCode >= 0) {
            var k = (KBDLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(KBDLLHOOKSTRUCT));
            int msg = (int)wParam;
            bool isDown = msg == WM_KEYDOWN || msg == WM_SYSKEYDOWN;
            uint vk = k.vkCode & 0xFF;
            bool injected = (k.flags & LLKHF_INJECTED) != 0;

            if (!isDown) {
                // Swallow the key-up of anything whose key-down we swallowed.
                if (swallowedDown[vk]) { swallowedDown[vk] = false; return (IntPtr)1; }
            } else if (!injected && (capture || vk == 0xC0)) { // idle typing elsewhere stays on the fast path
                bool shift = Down(0x10), ctrl = Down(0x11), alt = Down(0x12);
                bool win = Down(0x5B) || Down(0x5C);
                // ctrl+` is the wallpaper's "focus next widget" chord. it is relayed even while
                // nothing is captured (flagged hot) so a widget can be reached without a click;
                // still desktop-only, so other apps keep their own ctrl+` binding.
                bool hot = !capture && vk == 0xC0 && ctrl && !alt && !win;
                if ((capture || hot) && !IsPassThrough(vk, alt, win) && DesktopIsForeground()) {
                    swallowedDown[vk] = true;
                    string ch = Translate(vk, k.scanCode, shift);
                    Emit("{\"t\":\"key\",\"vk\":" + vk +
                         ",\"ch\":" + Json(ch) +
                         ",\"shift\":" + B(shift) + ",\"ctrl\":" + B(ctrl) + ",\"alt\":" + B(alt) +
                         (hot ? ",\"hot\":true" : "") + "}");
                    return (IntPtr)1;
                }
            }
        }
        return CallNextHookEx(IntPtr.Zero, nCode, wParam, lParam);
    }

    // Character the key would type with the current layout, ignoring Ctrl/Alt
    // (so Ctrl+C still reports "c"; the wallpaper decides what Ctrl means).
    static string Translate(uint vk, uint scan, bool shift)
    {
        var state = new byte[256];
        if (shift) state[0x10] = 0x80;
        if ((GetKeyState(0x14) & 1) != 0) state[0x14] = 0x01; // caps lock toggle
        // AltGr (Ctrl+Alt) produces characters on many layouts.
        if (Down(0xA5) && Down(0xA2)) { state[0x11] = 0x80; state[0x12] = 0x80; }
        uint thread = GetWindowThreadProcessId(GetForegroundWindow(), IntPtr.Zero);
        var buf = new StringBuilder(8);
        int n = ToUnicodeEx(vk, scan, state, buf, buf.Capacity, 4 /* don't touch kb state */, GetKeyboardLayout(thread));
        if (n <= 0) return "";
        string s = buf.ToString(0, n);
        return (s.Length == 1 && s[0] < 0x20) ? "" : s;
    }

    static string B(bool b) { return b ? "true" : "false"; }

    static void Emit(string json) { outQueue.Add(json); }

    static string Json(string s)
    {
        var sb = new StringBuilder("\"");
        foreach (char c in s) {
            if (c == '"') sb.Append("\\\"");
            else if (c == '\\') sb.Append("\\\\");
            else if (c < 0x20 || c > 0x7E) sb.AppendFormat("\\u{0:x4}", (int)c);
            else sb.Append(c);
        }
        return sb.Append('"').ToString();
    }
}
