// HudHost: shows the Desktop HUD page as a layer at the back of the desktop on one monitor,
// without Wallpaper Engine (issue #1). The companion (src/host.js) starts it, sends one JSON
// config line on stdin and logs the JSON status lines it prints on stdout.
//
// protocol
//   stdin : one line {"port":17865,"token":"...","monitor":"secondary","pid":1234}; later lines are ignored
//   stdout: {"t":"config"} {"t":"monitor","name","rect","placed","dpi"} {"t":"webview","runtime"} {"t":"nav","ok","status","error"}
//           {"t":"zorder","state":"normal|show-desktop|shell-absent"} {"t":"pause","paused","why"}
//           {"t":"menu","x","y"} {"t":"link","opened"} {"t":"blocked","what"} {"t":"ignored","what"}
//           {"t":"activated","click"} (click false = the HUD took the foreground without a click: a bug)
//           {"t":"log","message"} {"t":"exit","code","reason"} {"t":"fatal","message"}
//   stderr: the stack trace of a fatal exception
//   argv  : --exit-after-ms <ms> (smoke runs), --dwm-transparency (fallback transparency method)
// lifetime: exits when the companion process exits (pid watch) or stdin reaches EOF. The pid
// watch is needed: libuv spawns with handle inheritance, so another child can hold the write end
// of our stdin (libuv #1490). An unhandled exception prints one fatal line and exits 1, never a
// dialog: a dialog at the bottom of the z-order is invisible and blocks the exit.
//
// build: install.ps1 (with HostWindow.cs, DesktopZOrder.cs, DesktopMenu.cs, DisplayMonitors.cs,
// PauseWatch.cs and HostLogic.cs, against the pinned WebView2 SDK DLLs next to this file).
// smoke run: tests/host-smoke.ps1

using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

/// <summary>Entry point and stdout writer of HudHost.exe.</summary>
static class HudHost
{
    static readonly object outLock = new object();
    static TextWriter stdout = TextWriter.Null;

    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr context);

    /// <summary>Starts the host: DPI, exception policy, config from stdin, the exit watchers, the window.</summary>
    /// <param name="args">--exit-after-ms and --dwm-transparency (see HostLogic.ParseArgs).</param>
    /// <returns>0 on a normal end, 1 without any monitor, 2 for a bad argument or config line.</returns>
    [STAThread]
    static int Main(string[] args)
    {
        // first: without it the exe is dpi-unaware, WebView2 renders blurry and monitor bounds are
        // wrong above 100 % scaling
        SetProcessDpiAwarenessContext(new IntPtr(-4)); // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2
        stdout = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)) { AutoFlush = true };
        Application.SetUnhandledExceptionMode(UnhandledExceptionMode.ThrowException);
        AppDomain.CurrentDomain.UnhandledException += OnUnhandledException;
        Environment.SetEnvironmentVariable("WEBVIEW2_DEFAULT_BACKGROUND_COLOR", "0");

        HostOptions options;
        try { options = HostLogic.ParseArgs(args); }
        catch (FormatException e) { Emit(HostLogic.Status("fatal", "message", e.Message)); return 2; }

        var stdin = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));
        string line = stdin.ReadLine();
        if (line == null) { Emit(HostLogic.Status("exit", "code", 0, "reason", "stdin closed before the config line")); return 0; }
        HostConfig config;
        try { config = HostLogic.ParseConfig(line); }
        catch (FormatException e) { Emit(HostLogic.Status("fatal", "message", e.Message)); return 2; }
        Emit(HostLogic.Status("config", "port", config.Port, "monitor", config.Monitor, "pid", config.Pid));

        StartBackground(WaitForCompanion, config.Pid);
        StartBackground(WaitForStdinEnd, stdin);

        MonitorChoice choice = HostLogic.ChooseMonitor(DisplayMonitors.List(), config.Monitor);
        if (choice.Monitor == null) { Emit(HostLogic.Status("fatal", "message", "no monitor found")); return 1; }
        Application.EnableVisualStyles();
        Application.Run(new HostWindow(config, options, choice, UserDataFolder(), Emit));
        return 0;
    }

    /// <summary>Writes one JSON status line to stdout. Thread safe; a closed pipe is ignored.</summary>
    /// <param name="json">One line of JSON, from HostLogic.Status.</param>
    /// <example>HudHost.Emit(HostLogic.Status("log", "message", "hello"));</example>
    public static void Emit(string json)
    {
        lock (outLock) {
            try { stdout.WriteLine(json); }
            catch (IOException) { } // the companion closed the pipe: the exit watchers end the process
            catch (ObjectDisposedException) { }
        }
    }

    /// <summary>Last resort for any exception: one fatal line, the stack on stderr, exit 1. Never a dialog.</summary>
    /// <param name="sender">The app domain.</param>
    /// <param name="e">The exception.</param>
    static void OnUnhandledException(object sender, UnhandledExceptionEventArgs e)
    {
        var ex = e.ExceptionObject as Exception;
        Emit(HostLogic.Status("fatal", "message", ex == null ? "unknown error" : ex.GetType().Name + ": " + ex.Message));
        try { Console.Error.WriteLine(ex); } catch (IOException) { }
        Environment.Exit(1);
    }

    /// <summary>Starts a background thread.</summary>
    /// <param name="body">The thread body.</param>
    /// <param name="state">Its argument.</param>
    static void StartBackground(ParameterizedThreadStart body, object state)
    {
        var t = new Thread(body);
        t.IsBackground = true;
        t.Start(state);
    }

    /// <summary>Exits when the companion process exits.</summary>
    /// <param name="state">The companion pid (int).</param>
    static void WaitForCompanion(object state)
    {
        int pid = (int)state;
        try {
            using (Process p = Process.GetProcessById(pid)) p.WaitForExit();
        }
        catch (ArgumentException) { } // already gone
        catch (Win32Exception e) {
            Emit(HostLogic.Status("log", "message", "cannot watch the companion process (" + e.Message + "); stdin EOF still ends the host"));
            return;
        }
        Emit(HostLogic.Status("exit", "code", 0, "reason", "companion exited"));
        Environment.Exit(0);
    }

    /// <summary>Exits when stdin reaches EOF (the companion closed it).</summary>
    /// <param name="state">The stdin reader (TextReader).</param>
    static void WaitForStdinEnd(object state)
    {
        var stdin = (TextReader)state;
        try { while (stdin.ReadLine() != null) { } }
        catch (IOException) { }
        Emit(HostLogic.Status("exit", "code", 0, "reason", "stdin closed"));
        Environment.Exit(0);
    }

    /// <summary>The WebView2 user data folder: companion/data/webview2 (gitignored), never the default next to the exe.</summary>
    /// <returns>The absolute folder path; created when missing.</returns>
    static string UserDataFolder()
    {
        string dir = Path.GetFullPath(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "..", "data", "webview2"));
        Directory.CreateDirectory(dir);
        return dir;
    }
}
