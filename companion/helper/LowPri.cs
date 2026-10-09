// LowPri: marks another process as background work so it never competes with what the user
// is doing. Called once by the companion right after it spawns llama-server (src/yield.js):
//
//   LowPri.exe <pid>   EcoQoS (execution speed throttling: e-cores first on hybrid intel,
//                      lower clocks), MEMORY_PRIORITY_LOW (its pages are evicted first) and
//                      WDDM scheduling class IDLE (its gpu work packets go last). Prints one
//                      line per setting: ok or the win32 error.
//   LowPri.exe quns    prints the shell's user-notification state as a number; 3 means a
//                      direct3d full-screen app owns the display (a game), 2 busy, 4
//                      presentation mode. The companion refuses to wake the model then.
//
// The cpu priority class itself is set by node (os.setPriority, IDLE_PRIORITY_CLASS) and
// llama-server's own --prio -1, so it is not repeated here. Compiled by install.ps1 with the
// framework csc.exe next to HudHelper.exe; no package references.
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;

static class LowPri
{
    const int PROCESS_SET_INFORMATION = 0x0200;
    const int PROCESS_QUERY_INFORMATION = 0x0400;
    // PROCESS_INFORMATION_CLASS
    const int ProcessMemoryPriority = 0;
    const int ProcessPowerThrottling = 4;
    // MEMORY_PRIORITY_INFORMATION.MemoryPriority (processthreadsapi.h): VERY_LOW 1, LOW 2, MEDIUM 3, BELOW_NORMAL 4, NORMAL 5
    const uint MEMORY_PRIORITY_LOW = 2;
    const uint PROCESS_POWER_THROTTLING_CURRENT_VERSION = 1;
    const uint PROCESS_POWER_THROTTLING_EXECUTION_SPEED = 0x1;
    // D3DKMT_SCHEDULINGPRIORITYCLASS
    const int D3DKMT_SCHEDULINGPRIORITYCLASS_IDLE = 0;

    [StructLayout(LayoutKind.Sequential)] struct MEMORY_PRIORITY_INFORMATION { public uint MemoryPriority; }
    [StructLayout(LayoutKind.Sequential)] struct PROCESS_POWER_THROTTLING_STATE { public uint Version; public uint ControlMask; public uint StateMask; }

    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(int access, bool inherit, int pid);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr h);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetProcessInformation(IntPtr h, int cls, ref MEMORY_PRIORITY_INFORMATION info, int size);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetProcessInformation(IntPtr h, int cls, ref PROCESS_POWER_THROTTLING_STATE info, int size);
    [DllImport("gdi32.dll")] static extern int D3DKMTSetProcessSchedulingPriorityClass(IntPtr h, int priority);
    [DllImport("shell32.dll")] static extern int SHQueryUserNotificationState(out int state);

    static int Main(string[] args)
    {
        if (args.Length == 1 && args[0] == "quns")
        {
            int state;
            int hr = SHQueryUserNotificationState(out state);
            Console.WriteLine(hr == 0 ? state.ToString() : "0");
            return hr == 0 ? 0 : 1;
        }
        int pid;
        if (args.Length != 1 || !int.TryParse(args[0], out pid)) { Console.Error.WriteLine("usage: LowPri.exe <pid> | quns"); return 2; }
        IntPtr h = OpenProcess(PROCESS_SET_INFORMATION | PROCESS_QUERY_INFORMATION, false, pid);
        if (h == IntPtr.Zero) { Console.Error.WriteLine("OpenProcess failed: " + Marshal.GetLastWin32Error()); return 1; }
        int failures = 0;
        try
        {
            var mem = new MEMORY_PRIORITY_INFORMATION { MemoryPriority = MEMORY_PRIORITY_LOW };
            failures += Report("memory-priority", SetProcessInformation(h, ProcessMemoryPriority, ref mem, Marshal.SizeOf(mem)));
            var eco = new PROCESS_POWER_THROTTLING_STATE { Version = PROCESS_POWER_THROTTLING_CURRENT_VERSION, ControlMask = PROCESS_POWER_THROTTLING_EXECUTION_SPEED, StateMask = PROCESS_POWER_THROTTLING_EXECUTION_SPEED };
            failures += Report("ecoqos", SetProcessInformation(h, ProcessPowerThrottling, ref eco, Marshal.SizeOf(eco)));
            int nt = D3DKMTSetProcessSchedulingPriorityClass(h, D3DKMT_SCHEDULINGPRIORITYCLASS_IDLE);
            Console.WriteLine(nt == 0 ? "gpu-priority ok" : "gpu-priority ntstatus 0x" + nt.ToString("x"));
            if (nt != 0) failures++;
        }
        finally { CloseHandle(h); }
        return failures == 0 ? 0 : 1;
    }

    static int Report(string what, bool ok)
    {
        Console.WriteLine(ok ? what + " ok" : what + " error " + Marshal.GetLastWin32Error());
        return ok ? 0 : 1;
    }
}
