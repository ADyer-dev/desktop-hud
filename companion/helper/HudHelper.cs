// HudHelper: native side-car for the Desktop HUD companion.
//
// Wallpaper Engine forwards mouse input to web wallpapers but never keyboard
// input. This helper installs a low-level keyboard hook that, ONLY while
// capture is enabled by the companion AND the desktop (Progman/WorkerW) is the
// foreground window, swallows key presses and reports them on stdout so the
// wallpaper can route them into its terminal / text inputs.
//
// It also handles the things a sandboxed web page can't: clipboard access,
// media keys, and foreground-window change notifications.
//
// Protocol: newline-delimited commands on stdin, JSON lines on stdout.
//   stdin : capture 1|0 | media playpause|next|prev | clipset <base64 utf8> | clipget
//   stdout: {"t":"key",...} | {"t":"fg","desktop":true} | {"t":"clip","text":"..."} | {"t":"ready"}
//
// Build: csc /target:winexe /out:HudHelper.exe HudHelper.cs  (see install.ps1)

using System;
using System.Collections.Concurrent;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

static class HudHelper
{
    const int WH_KEYBOARD_LL = 13;
    const int WM_KEYDOWN = 0x0100, WM_SYSKEYDOWN = 0x0104;
    const uint EVENT_SYSTEM_FOREGROUND = 0x0003, WINEVENT_OUTOFCONTEXT = 0;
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

    static LowLevelKeyboardProc hookProc = HookCallback; // keep delegates alive (GC)
    static WinEventProc fgProc = ForegroundChanged;
    static volatile bool capture = false;
    static readonly bool[] swallowedDown = new bool[256];
    static readonly BlockingCollection<string> outQueue = new BlockingCollection<string>();
    static Control ui; // marshals clipboard work onto the STA UI thread

    [STAThread]
    static void Main()
    {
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

        using (var proc = Process.GetCurrentProcess())
        using (var mod = proc.MainModule)
            SetWindowsHookEx(WH_KEYBOARD_LL, hookProc, GetModuleHandle(mod.ModuleName), 0);
        SetWinEventHook(EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND, IntPtr.Zero, fgProc, 0, 0, WINEVENT_OUTOFCONTEXT);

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

    static void Media(string action)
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
            } else if (capture && !injected) {
                bool shift = Down(0x10), ctrl = Down(0x11), alt = Down(0x12);
                bool win = Down(0x5B) || Down(0x5C);
                if (!IsPassThrough(vk, alt, win) && DesktopIsForeground()) {
                    swallowedDown[vk] = true;
                    string ch = Translate(vk, k.scanCode, shift);
                    Emit("{\"t\":\"key\",\"vk\":" + vk +
                         ",\"ch\":" + Json(ch) +
                         ",\"shift\":" + B(shift) + ",\"ctrl\":" + B(ctrl) + ",\"alt\":" + B(alt) + "}");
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
