// DisplayMonitors: lists the connected monitors for HudHost, in QueryDisplayConfig path order,
// with the friendly name Windows shows in Settings (the identity desktopHost.monitor matches),
// the PnP id from the device path (printed when the friendly name is empty) and the current
// physical rectangle and work area. The GDI name (\\.\DISPLAYn) only maps a path to its
// rectangle: it renumbers after sleep, hotplug and RDP. The process must be per-monitor DPI
// aware (HudHost.cs sets that first), so every rectangle is in physical pixels.
// smoke run: tests/MonitorSmoke.cs

using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

/// <summary>Reads the live display configuration into <see cref="MonitorInfo"/> objects.</summary>
static class DisplayMonitors
{
    const uint QDC_ONLY_ACTIVE_PATHS = 0x00000002;
    const int ERROR_SUCCESS = 0, ERROR_INSUFFICIENT_BUFFER = 122;
    const int DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME = 1, DISPLAYCONFIG_DEVICE_INFO_GET_TARGET_NAME = 2;
    const uint MONITORINFOF_PRIMARY = 0x00000001;

    [StructLayout(LayoutKind.Sequential)] struct LUID { public uint LowPart; public int HighPart; }
    [StructLayout(LayoutKind.Sequential)] struct PathSourceInfo { public LUID adapterId; public uint id; public uint modeInfoIdx; public uint statusFlags; }
    [StructLayout(LayoutKind.Sequential)] struct Rational { public uint Numerator; public uint Denominator; }
    [StructLayout(LayoutKind.Sequential)]
    struct PathTargetInfo
    {
        public LUID adapterId; public uint id; public uint modeInfoIdx; public uint outputTechnology; public uint rotation;
        public uint scaling; public Rational refreshRate; public uint scanLineOrdering; public int targetAvailable; public uint statusFlags;
    }
    [StructLayout(LayoutKind.Sequential)] struct PathInfo { public PathSourceInfo sourceInfo; public PathTargetInfo targetInfo; public uint flags; }
    // DISPLAYCONFIG_MODE_INFO is 64 bytes; only its size matters here
    [StructLayout(LayoutKind.Sequential, Size = 64)] struct ModeInfo { public uint infoType; public uint id; public LUID adapterId; }
    [StructLayout(LayoutKind.Sequential)] struct DeviceInfoHeader { public int type; public int size; public LUID adapterId; public uint id; }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct TargetDeviceName
    {
        public DeviceInfoHeader header; public uint flags; public uint outputTechnology;
        public ushort edidManufactureId; public ushort edidProductCodeId; public uint connectorInstance;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] public string monitorFriendlyDeviceName;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string monitorDevicePath;
    }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct SourceDeviceName
    {
        public DeviceInfoHeader header;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string viewGdiDeviceName;
    }
    [StructLayout(LayoutKind.Sequential)] struct RECT { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct MONITORINFOEX
    {
        public int cbSize; public RECT rcMonitor; public RECT rcWork; public uint dwFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string szDevice;
    }
    delegate bool MonitorEnumProc(IntPtr monitor, IntPtr hdc, IntPtr clip, IntPtr data);

    [DllImport("user32.dll")] static extern int GetDisplayConfigBufferSizes(uint flags, out uint numPaths, out uint numModes);
    [DllImport("user32.dll")] static extern int QueryDisplayConfig(uint flags, ref uint numPaths, [Out] PathInfo[] paths, ref uint numModes, [Out] ModeInfo[] modes, IntPtr topologyId);
    [DllImport("user32.dll")] static extern int DisplayConfigGetDeviceInfo(ref TargetDeviceName info);
    [DllImport("user32.dll")] static extern int DisplayConfigGetDeviceInfo(ref SourceDeviceName info);
    [DllImport("user32.dll")] static extern bool EnumDisplayMonitors(IntPtr hdc, IntPtr clip, MonitorEnumProc proc, IntPtr data);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool GetMonitorInfo(IntPtr monitor, ref MONITORINFOEX info);

    /// <summary>Lists the connected monitors.</summary>
    /// <returns>One entry per monitor, in QueryDisplayConfig path order; clones of one source count once.</returns>
    /// <example>On this PC (2026-09-30): the built-in panel (no name, SDC420A), then "MSI MP165 E6".</example>
    public static List<MonitorInfo> List()
    {
        Dictionary<string, MonitorInfo> byGdi = GdiMonitors();
        var result = new List<MonitorInfo>();
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (PathInfo p in QueryPaths()) {
            string gdi = SourceName(p.sourceInfo);
            MonitorInfo m;
            if (gdi == null || seen.Contains(gdi) || !byGdi.TryGetValue(gdi, out m)) continue;
            seen.Add(gdi);
            string friendly, devicePath;
            TargetName(p.targetInfo, out friendly, out devicePath);
            m.Name = friendly ?? "";
            m.PnpId = HostLogic.PnpIdFromDevicePath(devicePath);
            result.Add(m);
        }
        // a monitor QueryDisplayConfig did not report still counts, after the others
        foreach (var kv in byGdi) if (!seen.Contains(kv.Key)) result.Add(kv.Value);
        return result;
    }

    /// <summary>Reads the active display paths, retrying when the configuration changes mid-call.</summary>
    /// <returns>The paths; empty when the query fails.</returns>
    static PathInfo[] QueryPaths()
    {
        for (int attempt = 0; attempt < 3; attempt++) {
            uint numPaths, numModes;
            if (GetDisplayConfigBufferSizes(QDC_ONLY_ACTIVE_PATHS, out numPaths, out numModes) != ERROR_SUCCESS) return new PathInfo[0];
            var paths = new PathInfo[numPaths];
            var modes = new ModeInfo[numModes];
            int rc = QueryDisplayConfig(QDC_ONLY_ACTIVE_PATHS, ref numPaths, paths, ref numModes, modes, IntPtr.Zero);
            if (rc == ERROR_SUCCESS) { Array.Resize(ref paths, (int)numPaths); return paths; }
            if (rc != ERROR_INSUFFICIENT_BUFFER) return new PathInfo[0];
        }
        return new PathInfo[0];
    }

    /// <summary>Reads the GDI device name of a path's source.</summary>
    /// <param name="source">The path's source info.</param>
    /// <returns>e.g. \\.\DISPLAY5; null when Windows does not answer.</returns>
    static string SourceName(PathSourceInfo source)
    {
        var info = new SourceDeviceName();
        info.header.type = DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME;
        info.header.size = Marshal.SizeOf(typeof(SourceDeviceName));
        info.header.adapterId = source.adapterId;
        info.header.id = source.id;
        return DisplayConfigGetDeviceInfo(ref info) == ERROR_SUCCESS ? info.viewGdiDeviceName : null;
    }

    /// <summary>Reads the friendly name and device path of a path's target (the monitor).</summary>
    /// <param name="target">The path's target info.</param>
    /// <param name="friendly">The friendly name; "" when the monitor reports none.</param>
    /// <param name="devicePath">The monitor device path; "" when Windows does not answer.</param>
    static void TargetName(PathTargetInfo target, out string friendly, out string devicePath)
    {
        var info = new TargetDeviceName();
        info.header.type = DISPLAYCONFIG_DEVICE_INFO_GET_TARGET_NAME;
        info.header.size = Marshal.SizeOf(typeof(TargetDeviceName));
        info.header.adapterId = target.adapterId;
        info.header.id = target.id;
        if (DisplayConfigGetDeviceInfo(ref info) == ERROR_SUCCESS) { friendly = info.monitorFriendlyDeviceName; devicePath = info.monitorDevicePath; }
        else { friendly = ""; devicePath = ""; }
    }

    /// <summary>Reads every monitor's rectangle, work area and primary flag, keyed by GDI name.</summary>
    /// <returns>GDI name to monitor (Name and PnpId still empty).</returns>
    static Dictionary<string, MonitorInfo> GdiMonitors()
    {
        var result = new Dictionary<string, MonitorInfo>(StringComparer.OrdinalIgnoreCase);
        MonitorEnumProc proc = delegate (IntPtr monitor, IntPtr hdc, IntPtr clip, IntPtr data) {
            var mi = new MONITORINFOEX();
            mi.cbSize = Marshal.SizeOf(typeof(MONITORINFOEX));
            if (GetMonitorInfo(monitor, ref mi)) {
                result[mi.szDevice] = new MonitorInfo {
                    GdiName = mi.szDevice,
                    IsPrimary = (mi.dwFlags & MONITORINFOF_PRIMARY) != 0,
                    Bounds = new ScreenRect(mi.rcMonitor.Left, mi.rcMonitor.Top, mi.rcMonitor.Right, mi.rcMonitor.Bottom),
                    Work = new ScreenRect(mi.rcWork.Left, mi.rcWork.Top, mi.rcWork.Right, mi.rcWork.Bottom),
                };
            }
            return true;
        };
        EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, proc, IntPtr.Zero);
        GC.KeepAlive(proc);
        return result;
    }
}
