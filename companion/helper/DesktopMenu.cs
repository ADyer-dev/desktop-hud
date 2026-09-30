// DesktopMenu: the Windows desktop background menu for a right-click on empty HUD space. It is
// the classic shell menu, IShellFolder::CreateViewObject(IID_IContextMenu) on the desktop folder,
// with "Display settings" and "Personalize" added at the top when the shell lacks them, shown with TrackPopupMenuEx. The
// standard quirks: SetForegroundWindow on the owner before the menu and PostMessage(WM_NULL)
// after it, so a click outside dismisses it; menu messages go to IContextMenu2/3 HandleMenuMsg
// (HostWindow forwards them), so the "New" submenu fills in.
//
// known limit: "View", "Sort by" and "Refresh" belong to Explorer's own view and may be missing
// or grayed. Third-party menu handlers (GPU vendors) load in this process, as they do in
// Explorer; a crash there is a fatal exit and the companion respawns the host.
// smoke run: tests/MenuSmoke.cs

using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;

/// <summary>Builds, shows and runs the desktop background menu. UI (STA) thread only.</summary>
sealed class DesktopMenu
{
    const uint ID_DISPLAY = 1, ID_PERSONALIZE = 2, SHELL_FIRST = 0x0100, SHELL_LAST = 0x7FFF;
    const uint MF_STRING = 0x0000, MF_SEPARATOR = 0x0800, MF_BYPOSITION = 0x0400;
    const uint CMF_NORMAL = 0x0000;
    const uint TPM_RIGHTBUTTON = 0x0002, TPM_RETURNCMD = 0x0100;
    const uint CMIC_MASK_UNICODE = 0x00004000, CMIC_MASK_PTINVOKE = 0x20000000;
    const int SW_SHOWNORMAL = 1, WM_NULL = 0x0000, WM_MENUCHAR = 0x0120;
    static readonly Guid IID_IContextMenu = new Guid("000214e4-0000-0000-c000-000000000046");

    [StructLayout(LayoutKind.Sequential)] struct POINT { public int X, Y; }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct CMINVOKECOMMANDINFOEX
    {
        public int cbSize;
        public uint fMask;
        public IntPtr hwnd;
        public IntPtr lpVerb;
        [MarshalAs(UnmanagedType.LPStr)] public string lpParameters;
        [MarshalAs(UnmanagedType.LPStr)] public string lpDirectory;
        public int nShow;
        public uint dwHotKey;
        public IntPtr hIcon;
        [MarshalAs(UnmanagedType.LPStr)] public string lpTitle;
        public IntPtr lpVerbW;
        [MarshalAs(UnmanagedType.LPWStr)] public string lpParametersW;
        [MarshalAs(UnmanagedType.LPWStr)] public string lpDirectoryW;
        [MarshalAs(UnmanagedType.LPWStr)] public string lpTitleW;
        public POINT ptInvoke;
    }

    [ComImport, Guid("000214E6-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IShellFolder
    {
        [PreserveSig] int ParseDisplayName(IntPtr hwnd, IntPtr bindCtx, [MarshalAs(UnmanagedType.LPWStr)] string name, IntPtr eaten, out IntPtr pidl, IntPtr attributes);
        [PreserveSig] int EnumObjects(IntPtr hwnd, int flags, out IntPtr enumList);
        [PreserveSig] int BindToObject(IntPtr pidl, IntPtr bindCtx, ref Guid riid, out IntPtr result);
        [PreserveSig] int BindToStorage(IntPtr pidl, IntPtr bindCtx, ref Guid riid, out IntPtr result);
        [PreserveSig] int CompareIDs(IntPtr lParam, IntPtr pidl1, IntPtr pidl2);
        [PreserveSig] int CreateViewObject(IntPtr owner, ref Guid riid, out IntPtr result);
        [PreserveSig] int GetAttributesOf(uint count, IntPtr pidls, ref uint attributes);
        [PreserveSig] int GetUIObjectOf(IntPtr owner, uint count, IntPtr pidls, ref Guid riid, IntPtr reserved, out IntPtr result);
        [PreserveSig] int GetDisplayNameOf(IntPtr pidl, uint flags, IntPtr name);
        [PreserveSig] int SetNameOf(IntPtr hwnd, IntPtr pidl, [MarshalAs(UnmanagedType.LPWStr)] string name, uint flags, out IntPtr newPidl);
    }

    [ComImport, Guid("000214e4-0000-0000-c000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IContextMenu
    {
        [PreserveSig] int QueryContextMenu(IntPtr menu, uint index, uint idCmdFirst, uint idCmdLast, uint flags);
        [PreserveSig] int InvokeCommand(ref CMINVOKECOMMANDINFOEX info);
        [PreserveSig] int GetCommandString(UIntPtr idCmd, uint type, IntPtr reserved, IntPtr name, uint max);
    }

    [ComImport, Guid("000214f4-0000-0000-c000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IContextMenu2
    {
        [PreserveSig] int QueryContextMenu(IntPtr menu, uint index, uint idCmdFirst, uint idCmdLast, uint flags);
        [PreserveSig] int InvokeCommand(ref CMINVOKECOMMANDINFOEX info);
        [PreserveSig] int GetCommandString(UIntPtr idCmd, uint type, IntPtr reserved, IntPtr name, uint max);
        [PreserveSig] int HandleMenuMsg(uint msg, IntPtr wParam, IntPtr lParam);
    }

    [ComImport, Guid("bcfce0a0-ec17-11d0-8d10-00a0c90f2719"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IContextMenu3
    {
        [PreserveSig] int QueryContextMenu(IntPtr menu, uint index, uint idCmdFirst, uint idCmdLast, uint flags);
        [PreserveSig] int InvokeCommand(ref CMINVOKECOMMANDINFOEX info);
        [PreserveSig] int GetCommandString(UIntPtr idCmd, uint type, IntPtr reserved, IntPtr name, uint max);
        [PreserveSig] int HandleMenuMsg(uint msg, IntPtr wParam, IntPtr lParam);
        [PreserveSig] int HandleMenuMsg2(uint msg, IntPtr wParam, IntPtr lParam, out IntPtr result);
    }

    [DllImport("shell32.dll")] static extern int SHGetDesktopFolder(out IShellFolder folder);
    [DllImport("user32.dll")] static extern IntPtr CreatePopupMenu();
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool InsertMenu(IntPtr menu, uint position, uint flags, UIntPtr id, string item);
    [DllImport("user32.dll")] static extern bool DestroyMenu(IntPtr menu);
    [DllImport("user32.dll")] static extern int GetMenuItemCount(IntPtr menu);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetMenuString(IntPtr menu, uint item, StringBuilder text, int max, uint flags);
    [DllImport("user32.dll")] static extern uint TrackPopupMenuEx(IntPtr menu, uint flags, int x, int y, IntPtr hwnd, IntPtr tpm);
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool PostMessage(IntPtr hwnd, int msg, IntPtr wParam, IntPtr lParam);

    IntPtr menu;
    IContextMenu shellMenu;
    IContextMenu2 shellMenu2;
    IContextMenu3 shellMenu3;

    /// <summary>Own items added by the last Prepare (absent from the shell menu), in menu order.</summary>
    public readonly List<string> AddedItems = new List<string>();

    /// <summary>Own items skipped by the last Prepare because the shell menu already has one.</summary>
    public readonly List<string> SkippedItems = new List<string>();

    /// <summary>Builds the menu: the shell's background items, with each own item and a separator on top unless the shell already has an item of that text.</summary>
    /// <param name="owner">The window that will own the menu (IntPtr.Zero in the smoke run).</param>
    /// <returns>The top-level labels in order; "-" for a separator.</returns>
    /// <exception cref="COMException">The shell refused the desktop folder or its menu.</exception>
    /// <example>Prepare(hwnd) returns ["Display settings", "Personalize", "-", ...shell items] when the shell has neither.</example>
    public List<string> Prepare(IntPtr owner)
    {
        Release();
        AddedItems.Clear();
        SkippedItems.Clear();
        menu = CreatePopupMenu();
        IShellFolder desktop;
        Marshal.ThrowExceptionForHR(SHGetDesktopFolder(out desktop));
        try {
            Guid iid = IID_IContextMenu;
            IntPtr unknown;
            Marshal.ThrowExceptionForHR(desktop.CreateViewObject(owner, ref iid, out unknown));
            try { shellMenu = (IContextMenu)Marshal.GetObjectForIUnknown(unknown); }
            finally { Marshal.Release(unknown); }
        } finally {
            Marshal.ReleaseComObject(desktop);
        }
        shellMenu2 = shellMenu as IContextMenu2;
        shellMenu3 = shellMenu as IContextMenu3;
        Marshal.ThrowExceptionForHR(shellMenu.QueryContextMenu(menu, 0, SHELL_FIRST, SHELL_LAST, CMF_NORMAL));
        var shellKeys = new List<string>();
        foreach (string label in Labels(menu)) shellKeys.Add(Normalize(label));
        uint position = 0;
        AddOwn(ID_DISPLAY, "Display settings", shellKeys, ref position);
        AddOwn(ID_PERSONALIZE, "Personalize", shellKeys, ref position);
        if (position > 0) InsertMenu(menu, position, MF_SEPARATOR | MF_BYPOSITION, UIntPtr.Zero, null);
        return Labels(menu);
    }

    /// <summary>Inserts one own item at the next top position unless the shell menu has the same text.</summary>
    /// <param name="id">The command id of the own item.</param>
    /// <param name="text">The item text.</param>
    /// <param name="shellKeys">Normalized texts of the shell's top-level items.</param>
    /// <param name="position">Next insert position; advanced when the item is added.</param>
    void AddOwn(uint id, string text, List<string> shellKeys, ref uint position)
    {
        if (shellKeys.Contains(Normalize(text))) { SkippedItems.Add(text); return; }
        InsertMenu(menu, position, MF_STRING | MF_BYPOSITION, new UIntPtr(id), text);
        position++;
        AddedItems.Add(text);
    }

    /// <summary>Normalizes a menu item text for comparison: no "&amp;" accelerator marks, no tab suffix, trimmed, lower case.</summary>
    /// <param name="label">The item text.</param>
    /// <returns>The comparison key.</returns>
    static string Normalize(string label)
    {
        int tab = label.IndexOf('\t');
        if (tab >= 0) label = label.Substring(0, tab);
        return label.Replace("&", "").Trim().ToLowerInvariant();
    }

    /// <summary>Shows the menu at a screen point, runs the chosen command, then releases everything.</summary>
    /// <param name="owner">The HUD window; it receives the menu messages.</param>
    /// <param name="x">Screen X in physical pixels.</param>
    /// <param name="y">Screen Y in physical pixels.</param>
    /// <returns>null on success; an error text for the log when the shell failed.</returns>
    /// <example>string error = menu.Show(Handle, 2710, 886);</example>
    public string Show(IntPtr owner, int x, int y)
    {
        try {
            Prepare(owner);
            SetForegroundWindow(owner);
            uint cmd = TrackPopupMenuEx(menu, TPM_RETURNCMD | TPM_RIGHTBUTTON, x, y, owner, IntPtr.Zero);
            PostMessage(owner, WM_NULL, IntPtr.Zero, IntPtr.Zero);
            if (cmd == ID_DISPLAY) Launch("ms-settings:display");
            else if (cmd == ID_PERSONALIZE) Launch("ms-settings:personalization-background");
            else if (cmd >= SHELL_FIRST && cmd <= SHELL_LAST) Invoke(owner, cmd - SHELL_FIRST, x, y);
            return null;
        }
        catch (COMException e) { return "desktop menu: " + e.Message; }
        catch (Win32Exception e) { return "desktop menu: " + e.Message; }
        finally { Release(); }
    }

    /// <summary>Forwards a menu message to the shell menu while it is open.</summary>
    /// <param name="m">WM_INITMENUPOPUP, WM_DRAWITEM, WM_MEASUREITEM or WM_MENUCHAR.</param>
    /// <returns>True when the shell handled it (m.Result is set); false to let the window handle it.</returns>
    /// <example>if (menu.HandleMenuMessage(ref m)) return; // in WndProc</example>
    public bool HandleMenuMessage(ref Message m)
    {
        if (shellMenu3 != null) {
            IntPtr result;
            if (shellMenu3.HandleMenuMsg2((uint)m.Msg, m.WParam, m.LParam, out result) != 0) return false;
            m.Result = result;
            return true;
        }
        if (shellMenu2 != null && m.Msg != WM_MENUCHAR) {
            if (shellMenu2.HandleMenuMsg((uint)m.Msg, m.WParam, m.LParam) != 0) return false;
            m.Result = IntPtr.Zero;
            return true;
        }
        return false;
    }

    /// <summary>Releases the shell menu and destroys the popup menu. Safe to call twice.</summary>
    /// <example>menu.Release();</example>
    public void Release()
    {
        if (shellMenu != null) Marshal.ReleaseComObject(shellMenu);
        shellMenu = null;
        shellMenu2 = null;
        shellMenu3 = null;
        if (menu != IntPtr.Zero) { DestroyMenu(menu); menu = IntPtr.Zero; }
    }

    /// <summary>Runs a shell menu command by its offset.</summary>
    /// <param name="owner">The HUD window.</param>
    /// <param name="offset">The command id minus SHELL_FIRST.</param>
    /// <param name="x">Screen X of the click.</param>
    /// <param name="y">Screen Y of the click.</param>
    /// <exception cref="COMException">The shell failed to run the command.</exception>
    void Invoke(IntPtr owner, uint offset, int x, int y)
    {
        string desktopDir = Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory);
        var info = new CMINVOKECOMMANDINFOEX();
        info.cbSize = Marshal.SizeOf(typeof(CMINVOKECOMMANDINFOEX));
        info.fMask = CMIC_MASK_UNICODE | CMIC_MASK_PTINVOKE;
        info.hwnd = owner;
        info.lpVerb = new IntPtr(offset);
        info.lpVerbW = new IntPtr(offset);
        info.lpDirectory = desktopDir;
        info.lpDirectoryW = desktopDir;
        info.nShow = SW_SHOWNORMAL;
        info.ptInvoke = new POINT { X = x, Y = y };
        Marshal.ThrowExceptionForHR(shellMenu.InvokeCommand(ref info));
    }

    /// <summary>Opens a settings page with the shell.</summary>
    /// <param name="target">An ms-settings: URI (a constant, never page input).</param>
    /// <exception cref="Win32Exception">The shell could not open it.</exception>
    static void Launch(string target)
    {
        using (Process.Start(new ProcessStartInfo(target) { UseShellExecute = true })) { }
    }

    /// <summary>Reads the top-level labels of a menu.</summary>
    /// <param name="popup">The menu.</param>
    /// <returns>The labels in order; "-" for a separator.</returns>
    static List<string> Labels(IntPtr popup)
    {
        var labels = new List<string>();
        int count = GetMenuItemCount(popup);
        var text = new StringBuilder(256);
        for (int i = 0; i < count; i++) {
            text.Length = 0;
            int n = GetMenuString(popup, (uint)i, text, text.Capacity, MF_BYPOSITION);
            labels.Add(n > 0 ? text.ToString() : "-");
        }
        return labels;
    }
}
