// smoke run for DesktopMenu.cs: builds the desktop background menu (never shows it), prints its
// top-level labels as JSON and releases it. Own items are added only when the shell menu has no
// item with the same text; the output lists which were added and which were skipped. Exits 0 when
// the added own items and one separator come first and at least one shell item follows.
//   compiled and run by the commands in the implementation plan (Task 2.7), exe in %TEMP%

using System;
using System.Collections.Generic;

/// <summary>Entry point of the menu smoke run.</summary>
static class MenuSmoke
{
    /// <summary>Builds, prints and releases the menu.</summary>
    /// <returns>0 when the menu has the expected shape, else 1.</returns>
    [STAThread]
    static int Main()
    {
        var menu = new DesktopMenu();
        try {
            List<string> labels = menu.Prepare(IntPtr.Zero);
            Console.WriteLine(HostLogic.Status("menu", "count", labels.Count, "labels", string.Join(" | ", labels)));
            Console.WriteLine(HostLogic.Status("own", "added", string.Join(" | ", menu.AddedItems), "skipped", string.Join(" | ", menu.SkippedItems)));
            int lead = menu.AddedItems.Count;
            bool ok = labels.Count > lead + 1;
            for (int i = 0; ok && i < lead; i++) ok = labels[i] == menu.AddedItems[i];
            if (ok && lead > 0) ok = labels[lead] == "-";
            return ok ? 0 : 1;
        } finally {
            menu.Release();
        }
    }
}
