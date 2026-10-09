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
// voice notes (issue #5): a push-to-talk chord, configured by the companion and off until
// it sends one, is one more case in the same keyboard hook (never a second hook). held =
// the default microphone is recorded (wasapi, 16 khz mono pcm), released = the take is
// written to a temp wav whose path goes out on stdout; the companion transcribes it.
//
// Protocol: newline-delimited commands on stdin, JSON lines on stdout.
//   stdin : capture 1|0 | media playpause|next|prev [id] | seek <seconds> [id] | follow [id] | sessions
//           clipset <base64 utf8> | clipget
//           ptt <vk> <mods ctrl=1 alt=2 shift=4> <anywhere 0|1> <maxSeconds> | ptt off
//           audio on|off (loopback of the default output device, never the microphone; off by default)
//   stdout: {"t":"key",...} | {"t":"fg","desktop":true} | {"t":"clip","text":"..."} | {"t":"ready"}
//           {"t":"media","active":true,"id":"...",...,"followed":"<id or empty>","sources":[{"id","app","title","artist","status"}]}
//           {"t":"sessions","handlers":n,"sources":[...+ position, duration, lastUpdated]} (debug dump)
//           {"t":"art","data":"data:image/...;base64,..."}
//   media ids: the session's app id, plus "#n" for the nth session of the same app (MediaSessionPicker.cs).
//   a command without an id acts on the followed session; "follow" with no id returns to the automatic pick.
//           {"t":"voice","phase":"start"} | {"t":"voice","phase":"stop","path":"<wav or empty>","ms":n}
//           {"t":"voice","phase":"error","message":"..."}
//           {"t":"audio","active":true,"b":[16 bands 0..1],"bass","mid","treble","lvl","beat"} at ~30 Hz while
//           sound plays | {"t":"audio","active":false} once after 2 s of silence (AudioLoopback.cs)
//
// Build: see install.ps1 (references System32\WinMetadata for the media APIs; compiled together
// with MediaSessionPicker.cs, AudioAnalyzer.cs and AudioLoopback.cs).

using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using Windows.Foundation;
using Windows.Media.Control;
using Windows.Storage.Streams;

static partial class HudHelper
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

        // wasapi objects are created and used on this one mta thread, so no com marshaling
        // through the sta ui thread is involved. it idles on an event until a press
        var voice = new Thread(VoiceLoop);
        voice.SetApartmentState(ApartmentState.MTA);
        voice.IsBackground = true;
        voice.Start();

        // loopback audio feed (AudioLoopback.cs): same mta pattern, idle until "audio on"
        var loopback = new Thread(LoopbackLoop);
        loopback.SetApartmentState(ApartmentState.MTA);
        loopback.IsBackground = true;
        loopback.Start();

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
                    case "ptt": SetPushToTalk(arg); break;
                    case "audio": SetLoopback(arg); break;
                    case "media": { string id; string action = MediaSessionPicker.SplitId(arg, out id); Media(action, id); break; }
                    case "seek": { string id; string sec = MediaSessionPicker.SplitId(arg, out id); Seek(double.Parse(sec, CultureInfo.InvariantCulture), id); break; }
                    case "follow": Follow(arg); break;
                    case "sessions": DumpSessions(); break;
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
    // browsers, etc. without Wallpaper Engine's media integration. every session goes out as a
    // source; which one the HUD follows is MediaSessionPicker's call (newest playing wins, a
    // "follow" pick overrides until that session closes).
    static GlobalSystemMediaTransportControlsSessionManager smtc;
    static readonly object smtcLock = new object();
    static string lastKey = "", lastArtKey = null;
    static DateTime lastEmit = DateTime.MinValue;
    static readonly MediaSessionPicker picker = new MediaSessionPicker();
    // Windows hands long-lived processes stale media properties unless they listen for the
    // change events, so: subscribe to them (they wake the poll loop immediately) and also
    // rebuild the session manager periodically as a safety net.
    static readonly AutoResetEvent mediaChanged = new AutoResetEvent(false);
    static DateTime smtcCreated = DateTime.MinValue;
    const int SMTC_REFRESH_SECONDS = 15;

    // subscriptions: one static handler per event, added to the exact objects kept below so
    // each one can be removed again. the sessions are re-hooked from scratch whenever the set
    // may have changed (manager rebuilt, SessionsChanged), so hooked sessions = live sessions
    // and handlers never pile up. WinRT events need System.Runtime.InteropServices.WindowsRuntime.dll
    // referenced (see install.ps1).
    static GlobalSystemMediaTransportControlsSessionManager hookedManager;
    static readonly List<GlobalSystemMediaTransportControlsSession> hookedSessions = new List<GlobalSystemMediaTransportControlsSession>();
    static volatile bool rehook = true;
    static volatile bool timelineChanged = false;
    static readonly TypedEventHandler<GlobalSystemMediaTransportControlsSessionManager, CurrentSessionChangedEventArgs> onCurrentChanged =
        (m, e) => mediaChanged.Set();
    static readonly TypedEventHandler<GlobalSystemMediaTransportControlsSessionManager, SessionsChangedEventArgs> onSessionsChanged =
        (m, e) => { rehook = true; mediaChanged.Set(); };
    static readonly TypedEventHandler<GlobalSystemMediaTransportControlsSession, MediaPropertiesChangedEventArgs> onPropsChanged =
        (s, e) => mediaChanged.Set();
    static readonly TypedEventHandler<GlobalSystemMediaTransportControlsSession, PlaybackInfoChangedEventArgs> onPlaybackChanged =
        (s, e) => mediaChanged.Set();
    // a seek or a position report goes out with the next poll, without waking the loop: some
    // players report their timeline every second
    static readonly TypedEventHandler<GlobalSystemMediaTransportControlsSession, TimelinePropertiesChangedEventArgs> onTimelineChanged =
        (s, e) => { timelineChanged = true; };

    // one session as seen by the latest Refresh
    sealed class LiveSession
    {
        public GlobalSystemMediaTransportControlsSession Session;
        public GlobalSystemMediaTransportControlsSessionMediaProperties Props; // null when the player gave none
        public MediaSessionSnapshot Snap;
    }

    static void EnsureManager()
    {
        if (smtc != null && (DateTime.Now - smtcCreated).TotalSeconds < SMTC_REFRESH_SECONDS) return;
        var fresh = Wait(GlobalSystemMediaTransportControlsSessionManager.RequestAsync());
        if (fresh == null) return;
        Unhook();
        smtc = fresh;
        smtcCreated = DateTime.Now;
        smtc.CurrentSessionChanged += onCurrentChanged;
        smtc.SessionsChanged += onSessionsChanged;
        hookedManager = smtc;
        rehook = true;
    }

    // removes every handler this helper added: the old manager's and every session's
    static void Unhook()
    {
        if (hookedManager != null) {
            try { hookedManager.CurrentSessionChanged -= onCurrentChanged; } catch { }
            try { hookedManager.SessionsChanged -= onSessionsChanged; } catch { }
            hookedManager = null;
        }
        UnhookSessions();
    }

    static void UnhookSessions()
    {
        foreach (var s in hookedSessions) {
            // a closed session can refuse the removal; its handlers die with it
            try { s.MediaPropertiesChanged -= onPropsChanged; } catch { }
            try { s.PlaybackInfoChanged -= onPlaybackChanged; } catch { }
            try { s.TimelinePropertiesChanged -= onTimelineChanged; } catch { }
        }
        hookedSessions.Clear();
    }

    static void HookSessions(List<GlobalSystemMediaTransportControlsSession> sessions)
    {
        UnhookSessions();
        foreach (var s in sessions) {
            try {
                s.MediaPropertiesChanged += onPropsChanged;
                s.PlaybackInfoChanged += onPlaybackChanged;
                s.TimelinePropertiesChanged += onTimelineChanged;
                hookedSessions.Add(s);
            } catch { } // closed between the enumeration and here; SessionsChanged re-hooks
        }
    }

    // Polls instead of AsTask(): AsTask needs the SDK-only unified Windows.winmd.
    static T Wait<T>(IAsyncOperation<T> op)
    {
        for (int i = 0; op.Status == AsyncStatus.Started && i < 600; i++) Thread.Sleep(5);
        return op.Status == AsyncStatus.Completed ? op.GetResults() : default(T);
    }

    // snapshots every session, keeps the subscriptions in step and runs the picker. active = the
    // session the HUD follows, null only when there are no sessions. call under smtcLock
    static List<LiveSession> Refresh(out LiveSession active)
    {
        active = null;
        var live = new List<LiveSession>();
        EnsureManager();
        if (smtc == null) return live;
        bool hook = rehook;
        rehook = false; // cleared before the enumeration, so a SessionsChanged during it re-hooks next time
        var sessions = new List<GlobalSystemMediaTransportControlsSession>(smtc.GetSessions());
        if (hook) HookSessions(sessions);
        var apps = new List<string>();
        foreach (var s in sessions) apps.Add(s.SourceAppUserModelId);
        var ids = MediaSessionPicker.AssignIds(apps);
        int currentAt = CurrentIndex(sessions, smtc.GetCurrentSession());
        var snaps = new List<MediaSessionSnapshot>();
        for (int i = 0; i < sessions.Count; i++) {
            var s = sessions[i];
            var p = Wait(s.TryGetMediaPropertiesAsync());
            var pb = s.GetPlaybackInfo();
            var snap = new MediaSessionSnapshot {
                Id = ids[i], App = apps[i] ?? "",
                Title = p != null ? p.Title ?? "" : "", Artist = p != null ? p.Artist ?? "" : "",
                Status = pb != null ? pb.PlaybackStatus.ToString() : "Unknown",
                IsCurrent = i == currentAt
            };
            snaps.Add(snap);
            live.Add(new LiveSession { Session = s, Props = p, Snap = snap });
        }
        string pick = picker.Update(snaps);
        foreach (var l in live) if (l.Snap.Id == pick) active = l;
        return live;
    }

    // the Windows current session's index: the same object if the projection hands it back,
    // else the first session of the same app; -1 when there is none
    static int CurrentIndex(List<GlobalSystemMediaTransportControlsSession> sessions, GlobalSystemMediaTransportControlsSession current)
    {
        if (current == null) return -1;
        for (int i = 0; i < sessions.Count; i++) if (ReferenceEquals(sessions[i], current)) return i;
        for (int i = 0; i < sessions.Count; i++) if (sessions[i].SourceAppUserModelId == current.SourceAppUserModelId) return i;
        return -1;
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

    // position and duration in seconds. extrapolate: players only update the timeline
    // occasionally, so while playing add the time since its timestamp
    static void Timeline(GlobalSystemMediaTransportControlsSession s, string status, bool extrapolate,
                         out double pos, out double dur, out DateTimeOffset updated)
    {
        var tl = s.GetTimelineProperties();
        dur = (tl.EndTime - tl.StartTime).TotalSeconds;
        pos = (tl.Position - tl.StartTime).TotalSeconds;
        updated = tl.LastUpdatedTime;
        if (extrapolate && status == "Playing" && updated.Year > 2000) pos += (DateTimeOffset.Now - updated).TotalSeconds;
        if (dur > 0) pos = Math.Max(0, Math.Min(pos, dur));
    }

    // [{"id","app","title","artist","status"}, ...]; timeline adds the raw position, duration and
    // lastUpdated per source (the "sessions" dump)
    static string SourcesJson(List<LiveSession> live, bool timeline)
    {
        var sb = new StringBuilder("[");
        foreach (var l in live) {
            if (sb.Length > 1) sb.Append(',');
            var s = l.Snap;
            sb.Append("{\"id\":").Append(Json(s.Id)).Append(",\"app\":").Append(Json(s.App))
              .Append(",\"title\":").Append(Json(s.Title)).Append(",\"artist\":").Append(Json(s.Artist))
              .Append(",\"status\":").Append(Json(s.Status));
            if (timeline) {
                double pos, dur; DateTimeOffset updated;
                Timeline(l.Session, s.Status, false, out pos, out dur, out updated);
                sb.Append(",\"position\":").Append(Num(pos)).Append(",\"duration\":").Append(Num(dur))
                  .Append(",\"lastUpdated\":").Append(Json(updated.ToString("o", CultureInfo.InvariantCulture)));
            }
            sb.Append('}');
        }
        return sb.Append(']').ToString();
    }

    static void PollMedia()
    {
        LiveSession a;
        var live = Refresh(out a);
        if (a == null) {
            if (lastKey != "none") { lastKey = "none"; lastArtKey = null; Emit("{\"t\":\"media\",\"active\":false,\"followed\":\"\",\"sources\":[]}"); }
            return;
        }
        var p = a.Props;
        var snap = a.Snap;
        string album = p != null ? p.AlbumTitle ?? "" : "";
        double pos, dur; DateTimeOffset updated;
        Timeline(a.Session, snap.Status, true, out pos, out dur, out updated);
        string sources = SourcesJson(live, false);
        string followed = picker.FollowedId ?? "";

        string key = snap.Id + "|" + snap.Title + "|" + snap.Artist + "|" + snap.Status + "|" + Math.Round(dur) + "|" + followed + "|" + sources;
        if (key != lastKey || timelineChanged || (DateTime.Now - lastEmit).TotalSeconds >= 3) {
            lastKey = key;
            lastEmit = DateTime.Now;
            timelineChanged = false;
            Emit("{\"t\":\"media\",\"active\":true,\"id\":" + Json(snap.Id) + ",\"app\":" + Json(snap.App) +
                 ",\"title\":" + Json(snap.Title) + ",\"artist\":" + Json(snap.Artist) + ",\"album\":" + Json(album) +
                 ",\"status\":" + Json(snap.Status) + ",\"position\":" + Num(pos) + ",\"duration\":" + Num(dur) +
                 ",\"followed\":" + Json(followed) + ",\"sources\":" + sources + "}");
        }
        string artKey = snap.Id + "|" + snap.Title + "|" + snap.Artist + "|" + album;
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

    // the session a command acts on: the one with this id, or the followed one when id is null.
    // null when there is no such session. call under smtcLock
    static GlobalSystemMediaTransportControlsSession Target(string id)
    {
        LiveSession a;
        var live = Refresh(out a);
        if (id == null) return a == null ? null : a.Session;
        foreach (var l in live) if (l.Snap.Id == id) return l.Session;
        return null;
    }

    static string NoSession(string id)
    {
        return "no media session with id \"" + id + "\": it closed or the list changed; use an id from the latest sources list";
    }

    // without an id: the followed session, falling back to a global media key (as before ids).
    // with an id: only that session; a missing session or a refused command is an error, never a
    // media key, since the key would reach whichever app Windows picks
    static void Media(string action, string id)
    {
        if (action != "playpause" && action != "next" && action != "prev")
            throw new ArgumentException("media: unknown action \"" + action + "\" (use playpause, next or prev)");
        lock (smtcLock) {
            GlobalSystemMediaTransportControlsSession s = null;
            try { s = Target(id); } catch { smtc = null; }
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
            lastKey = ""; // push fresh state on the next poll
            if (id == null) { if (!ok) MediaKey(action); return; }
            if (s == null) throw new ArgumentException(NoSession(id));
            if (!ok) throw new InvalidOperationException("media " + action + ": " + id + " refused the command (the app may not support it)");
        }
    }

    static void Seek(double seconds, string id)
    {
        lock (smtcLock) {
            GlobalSystemMediaTransportControlsSession s = null;
            try { s = Target(id); } catch { smtc = null; }
            bool ok = false;
            if (s != null) { try { ok = Wait(s.TryChangePlaybackPositionAsync((long)(seconds * 10000000))); } catch { } }
            lastKey = "";
            if (id == null) return; // no id: best effort, as before ids
            if (s == null) throw new ArgumentException(NoSession(id));
            if (!ok) throw new InvalidOperationException("seek: " + id + " refused the new position (the app may not support seeking)");
        }
    }

    // "follow <id>" pins the HUD to that session until it closes; "follow" alone returns to the
    // automatic pick. the new state goes out right away
    static void Follow(string id)
    {
        id = (id ?? "").Trim();
        lock (smtcLock) {
            if (id.Length > 0) {
                LiveSession a;
                bool known = false;
                foreach (var l in Refresh(out a)) if (l.Snap.Id == id) known = true;
                if (!known) throw new ArgumentException(NoSession(id));
            }
            picker.Follow(id);
            lastKey = "";
        }
        mediaChanged.Set();
    }

    // debug dump for checking what Windows exposes: every session with its raw timeline, plus
    // how many sessions carry this helper's handlers (should equal the session count)
    static void DumpSessions()
    {
        lock (smtcLock) {
            LiveSession a;
            var live = Refresh(out a);
            Emit("{\"t\":\"sessions\",\"hookedSessions\":" + hookedSessions.Count + ",\"active\":" + Json(a == null ? "" : a.Snap.Id) +
                 ",\"followed\":" + Json(picker.FollowedId ?? "") + ",\"sources\":" + SourcesJson(live, true) + "}");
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

    // ------------------------------------------------------------ voice notes
    // capture choice: wasapi through hand-written com interop, not waveIn. shared mode with
    // AUTOCONVERTPCM lets the audio engine resample the device's mix format (usually 48 khz
    // float stereo) to the 16 khz mono 16-bit pcm whisper wants, so there is no resampler
    // here. only the vtable prefixes that are called are declared: com dispatch is by slot,
    // so the order below must match the sdk headers (mmdeviceapi.h, audioclient.h) exactly.
    static volatile uint pttVk = 0;           // 0 = push-to-talk off (the default)
    static volatile int pttMods = 0;          // ctrl=1 alt=2 shift=4, matched exactly on press
    static volatile bool pttAnywhere = false; // false = only while the desktop is foreground
    static volatile int pttMaxSeconds = 60;
    static volatile bool pttHeld = false;
    static readonly AutoResetEvent pttSignal = new AutoResetEvent(false);
    const int MIN_TAKE_MS = 300;              // shorter = an accidental tap, nothing is written

    [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IMMDeviceEnumerator {
        void EnumAudioEndpoints(int dataFlow, int stateMask, out IntPtr devices); // unused, keeps the slot
        void GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice device);
    }

    [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IMMDevice {
        void Activate(ref Guid iid, int clsCtx, IntPtr activationParams, [MarshalAs(UnmanagedType.IUnknown)] out object iface);
        void OpenPropertyStore(int access, out IntPtr store); // unused, keeps the slot
        void GetId([MarshalAs(UnmanagedType.LPWStr)] out string id); // AudioLoopback.cs: device-switch check
    }

    [ComImport, Guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAudioClient {
        void Initialize(int shareMode, uint streamFlags, long bufferDuration, long periodicity, IntPtr format, IntPtr sessionGuid);
        void GetBufferSize(out uint frames);
        void GetStreamLatency(out long latency);
        void GetCurrentPadding(out uint padding);
        [PreserveSig] int IsFormatSupported(int shareMode, IntPtr format, IntPtr closest);
        void GetMixFormat(out IntPtr format);
        void GetDevicePeriod(out long defaultPeriod, out long minimumPeriod);
        void Start();
        void Stop();
        void Reset();
        void SetEventHandle(IntPtr handle);
        void GetService(ref Guid iid, [MarshalAs(UnmanagedType.IUnknown)] out object service);
    }

    [ComImport, Guid("C8ADBD64-E71E-48a0-A4DE-185C395CD317"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAudioCaptureClient {
        [PreserveSig] int GetBuffer(out IntPtr data, out uint frames, out uint flags, out ulong devicePosition, out ulong qpcPosition);
        void ReleaseBuffer(uint frames);
        void GetNextPacketSize(out uint frames);
    }

    static readonly Guid CLSID_MMDeviceEnumerator = new Guid("BCDE0395-E52F-467C-8E3D-C4579291692E");
    static Guid IID_IAudioClient = new Guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2");
    static Guid IID_IAudioCaptureClient = new Guid("C8ADBD64-E71E-48a0-A4DE-185C395CD317");
    const int SAMPLE_RATE = 16000;
    const uint AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM = 0x80000000, AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY = 0x08000000;
    const uint AUDCLNT_BUFFERFLAGS_SILENT = 0x2;

    static int Mods() { return (Down(0x11) ? 1 : 0) | (Down(0x12) ? 2 : 0) | (Down(0x10) ? 4 : 0); }

    // "ptt <vk> <mods> <anywhere> <maxSeconds>" arms the chord, "ptt off" disarms it. the vk is
    // written last so the hook never pairs a new key with the old modifiers
    static void SetPushToTalk(string arg)
    {
        var p = arg.Split(' ');
        if (p.Length < 4 || p[0] == "off") { pttVk = 0; pttHeld = false; pttSignal.Set(); return; }
        uint vk = uint.Parse(p[0], CultureInfo.InvariantCulture);
        if (vk == 0 || vk > 0xFE) throw new ArgumentException("ptt: bad virtual key " + p[0]);
        pttMods = int.Parse(p[1], CultureInfo.InvariantCulture) & 7;
        pttAnywhere = p[2] == "1";
        pttMaxSeconds = Math.Max(1, Math.Min(300, int.Parse(p[3], CultureInfo.InvariantCulture)));
        pttVk = vk;
    }

    static void VoiceLoop()
    {
        while (true) {
            pttSignal.WaitOne();
            if (!pttHeld || pttVk == 0) continue; // a release (or a stale signal): nothing to start
            try { Record(); }
            catch (COMException e) { Emit("{\"t\":\"voice\",\"phase\":\"error\",\"message\":" + Json(ComMessage(e)) + "}"); }
            catch (Exception e) { Emit("{\"t\":\"voice\",\"phase\":\"error\",\"message\":" + Json("recording failed: " + e.Message) + "}"); }
        }
    }

    // the hresults a user can act on, in words; anything else keeps its code for the log
    static string ComMessage(COMException e)
    {
        switch ((uint)e.ErrorCode) {
            case 0x80070005: return "microphone access denied: Settings > Privacy & security > Microphone > let desktop apps access your microphone";
            case 0x80070490: return "no microphone found (set a default recording device in Sound settings)";
            case 0x88890004: return "the microphone was unplugged or disabled";
            case 0x8889000A: return "the microphone is in exclusive use by another app";
            default: return "microphone error 0x" + ((uint)e.ErrorCode).ToString("X8") + ": " + e.Message;
        }
    }

    // records the default capture device (the Default Device role Sound settings shows) until
    // the chord is released or pttMaxSeconds pass, then writes the take as a wav. an error
    // before any audio throws (reported as phase "error"); otherwise "stop" is always emitted,
    // so the hud never sits on a "listening" state forever
    static void Record()
    {
        Emit("{\"t\":\"voice\",\"phase\":\"start\"}");
        var pcm = new MemoryStream();
        IMMDeviceEnumerator en = null; IMMDevice dev = null; IAudioClient client = null; IAudioCaptureClient cap = null;
        IntPtr fmt = IntPtr.Zero;
        bool started = false;
        try {
            en = (IMMDeviceEnumerator)Activator.CreateInstance(Type.GetTypeFromCLSID(CLSID_MMDeviceEnumerator));
            en.GetDefaultAudioEndpoint(1 /* eCapture */, 0 /* eConsole */, out dev);
            object o;
            dev.Activate(ref IID_IAudioClient, 0x17 /* CLSCTX_ALL */, IntPtr.Zero, out o);
            client = (IAudioClient)o;

            // WAVEFORMATEX, 18 bytes: pcm, 1 channel, 16 khz, 16-bit
            fmt = Marshal.AllocHGlobal(18);
            Marshal.WriteInt16(fmt, 0, 1);               // wFormatTag = WAVE_FORMAT_PCM
            Marshal.WriteInt16(fmt, 2, 1);               // nChannels
            Marshal.WriteInt32(fmt, 4, SAMPLE_RATE);     // nSamplesPerSec
            Marshal.WriteInt32(fmt, 8, SAMPLE_RATE * 2); // nAvgBytesPerSec
            Marshal.WriteInt16(fmt, 12, 2);              // nBlockAlign
            Marshal.WriteInt16(fmt, 14, 16);             // wBitsPerSample
            Marshal.WriteInt16(fmt, 16, 0);              // cbSize
            // 1 s engine buffer (100 ns units), drained every 20 ms: slack for a busy machine
            client.Initialize(0 /* shared */, AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY, 10000000, 0, fmt, IntPtr.Zero);
            client.GetService(ref IID_IAudioCaptureClient, out o);
            cap = (IAudioCaptureClient)o;
            client.Start();
            started = true;

            var sw = Stopwatch.StartNew();
            var limit = TimeSpan.FromSeconds(pttMaxSeconds);
            while (pttHeld && pttVk != 0 && sw.Elapsed < limit) {
                Thread.Sleep(20);
                Drain(cap, pcm);
            }
            Drain(cap, pcm); // whatever arrived between the last poll and the release
        } finally {
            if (started) { try { client.Stop(); } catch { } }
            if (fmt != IntPtr.Zero) Marshal.FreeHGlobal(fmt);
            foreach (object c in new object[] { cap, client, dev, en }) if (c != null) Marshal.ReleaseComObject(c);
        }

        long ms = pcm.Length * 1000 / (SAMPLE_RATE * 2);
        string path = "";
        if (ms >= MIN_TAKE_MS) {
            path = Path.Combine(Path.GetTempPath(), "hud-voice-" + DateTime.Now.Ticks.ToString(CultureInfo.InvariantCulture) + ".wav");
            WriteWav(path, pcm);
        }
        Emit("{\"t\":\"voice\",\"phase\":\"stop\",\"path\":" + Json(path) + ",\"ms\":" + ms + "}");
    }

    // copies every packet the engine has queued; a silent packet carries no data and is
    // written as zeros so the pauses in the speech are kept
    static void Drain(IAudioCaptureClient cap, MemoryStream pcm)
    {
        uint packet;
        cap.GetNextPacketSize(out packet);
        while (packet > 0) {
            IntPtr data; uint frames, flags; ulong devPos, qpcPos;
            int hr = cap.GetBuffer(out data, out frames, out flags, out devPos, out qpcPos);
            if (hr < 0) Marshal.ThrowExceptionForHR(hr);
            var bytes = new byte[frames * 2];
            if ((flags & AUDCLNT_BUFFERFLAGS_SILENT) == 0 && frames > 0) Marshal.Copy(data, bytes, 0, bytes.Length);
            pcm.Write(bytes, 0, bytes.Length);
            cap.ReleaseBuffer(frames);
            cap.GetNextPacketSize(out packet);
        }
    }

    // canonical 44-byte riff header + the samples: what whisper-server reads without --convert
    static void WriteWav(string path, MemoryStream pcm)
    {
        using (var f = new FileStream(path, FileMode.CreateNew, FileAccess.Write))
        using (var w = new BinaryWriter(f)) {
            int len = (int)pcm.Length;
            w.Write(Encoding.ASCII.GetBytes("RIFF")); w.Write(36 + len); w.Write(Encoding.ASCII.GetBytes("WAVE"));
            w.Write(Encoding.ASCII.GetBytes("fmt ")); w.Write(16); w.Write((short)1); w.Write((short)1);
            w.Write(SAMPLE_RATE); w.Write(SAMPLE_RATE * 2); w.Write((short)2); w.Write((short)16);
            w.Write(Encoding.ASCII.GetBytes("data")); w.Write(len);
            w.Flush();
            pcm.WriteTo(f);
        }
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

            // push-to-talk comes first so the chord is never relayed as a typed key. the hook
            // only flips a flag and signals: recording runs on the voice thread, since a
            // low-level hook that blocks stalls every keyboard on the machine
            if (pttVk != 0 && vk == pttVk && !injected) {
                if (isDown) {
                    if (pttHeld) return (IntPtr)1; // auto-repeat while held
                    if (Mods() == pttMods && (pttAnywhere || DesktopIsForeground())) {
                        pttHeld = true;
                        pttSignal.Set();
                        return (IntPtr)1;
                    }
                } else if (pttHeld) {
                    // released: stop on the key itself, whatever the modifiers did meanwhile
                    pttHeld = false;
                    pttSignal.Set();
                    return (IntPtr)1;
                }
            }

            if (!isDown) {
                // Swallow the key-up of anything whose key-down we swallowed.
                if (swallowedDown[vk]) { swallowedDown[vk] = false; return (IntPtr)1; }
            } else if (!injected && (capture || vk == 0xC0 || vk == 0x27)) { // idle typing elsewhere stays on the fast path
                bool shift = Down(0x10), ctrl = Down(0x11), alt = Down(0x12);
                bool win = Down(0x5B) || Down(0x5C);
                // ctrl+` is the wallpaper's "focus next widget" chord and ctrl+alt+right its "next
                // background picture" (wallpaper-widget.js). both are relayed even while nothing is
                // captured (flagged hot) so they work without a click; still desktop-only, so
                // other apps keep their own bindings.
                bool hot = !capture && !win && ((vk == 0xC0 && ctrl && !alt) || (vk == 0x27 && ctrl && alt && !shift));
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
