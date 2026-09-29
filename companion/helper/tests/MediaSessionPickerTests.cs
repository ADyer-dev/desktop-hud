// unit tests for MediaSessionPicker (the pure session-picking half of HudHelper's media code).
//   powershell -NoProfile -ExecutionPolicy Bypass -File companion/helper/tests/run-tests.ps1
// exit code 0 = every test passed.

using System;
using System.Collections.Generic;

static class MediaSessionPickerTests
{
    /// <summary>Builds a snapshot for a test fixture.</summary>
    /// <param name="id">Session id.</param>
    /// <param name="status">Playback status name.</param>
    /// <param name="current">True when Windows reports this session as current.</param>
    /// <param name="app">App id; defaults to the session id.</param>
    /// <returns>The snapshot.</returns>
    static MediaSessionSnapshot S(string id, string status, bool current = false, string app = null)
    {
        return new MediaSessionSnapshot { Id = id, App = app ?? id, Title = "", Artist = "", Status = status, IsCurrent = current };
    }

    /// <summary>Wraps snapshots in a list, in enumeration order.</summary>
    /// <param name="s">The snapshots.</param>
    /// <returns>The list.</returns>
    static List<MediaSessionSnapshot> L(params MediaSessionSnapshot[] s) { return new List<MediaSessionSnapshot>(s); }

    /// <summary>Throws when two values differ.</summary>
    /// <param name="expected">The expected value.</param>
    /// <param name="actual">The actual value.</param>
    /// <exception cref="Exception">The values differ.</exception>
    static void Eq(object expected, object actual)
    {
        if (!Equals(expected, actual)) throw new Exception("expected " + Show(expected) + ", got " + Show(actual));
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
            T("AssignIds keeps a unique app id as the session id", () => {
                var ids = MediaSessionPicker.AssignIds(new[] { "Spotify.exe", "chrome" });
                Eq(2, ids.Length); Eq("Spotify.exe", ids[0]); Eq("chrome", ids[1]);
            }),
            T("AssignIds numbers repeated app ids in enumeration order", () => {
                var ids = MediaSessionPicker.AssignIds(new[] { "chrome", "Spotify.exe", "chrome", "chrome" });
                Eq("chrome", ids[0]); Eq("Spotify.exe", ids[1]); Eq("chrome#2", ids[2]); Eq("chrome#3", ids[3]);
            }),
            T("AssignIds turns a null app id into an empty id", () => {
                Eq("", MediaSessionPicker.AssignIds(new string[] { null })[0]);
            }),
            T("no sessions: nothing is followed", () => {
                Eq(null, new MediaSessionPicker().Update(L()));
            }),
            T("one paused session is followed", () => {
                Eq("a", new MediaSessionPicker().Update(L(S("a", "Paused"))));
            }),
            T("two playing: the one that started last wins", () => {
                var p = new MediaSessionPicker();
                p.Update(L(S("a", "Playing"), S("b", "Paused")));
                Eq("b", p.Update(L(S("a", "Playing"), S("b", "Playing"))));
            }),
            T("a paused source that resumes becomes the newest and wins", () => {
                var p = new MediaSessionPicker();
                p.Update(L(S("a", "Playing"), S("b", "Paused")));
                p.Update(L(S("a", "Playing"), S("b", "Playing")));
                p.Update(L(S("a", "Paused"), S("b", "Playing")));
                Eq("a", p.Update(L(S("a", "Playing"), S("b", "Playing"))));
            }),
            T("the newest pauses: the other playing source wins", () => {
                var p = new MediaSessionPicker();
                p.Update(L(S("a", "Playing"), S("b", "Paused")));
                p.Update(L(S("a", "Playing"), S("b", "Playing")));
                Eq("a", p.Update(L(S("a", "Playing"), S("b", "Paused"))));
            }),
            T("both first seen playing: the Windows current session wins", () => {
                Eq("b", new MediaSessionPicker().Update(L(S("a", "Playing"), S("b", "Playing", true))));
            }),
            T("both first seen playing, neither current: enumeration order wins", () => {
                Eq("a", new MediaSessionPicker().Update(L(S("a", "Playing"), S("b", "Playing"))));
            }),
            T("nothing playing: the last followed session stays followed", () => {
                var p = new MediaSessionPicker();
                p.Update(L(S("a", "Paused", true), S("b", "Playing")));
                Eq("b", p.Update(L(S("a", "Paused", true), S("b", "Paused"))));
            }),
            T("nothing playing, no history: the Windows current session", () => {
                Eq("b", new MediaSessionPicker().Update(L(S("a", "Paused"), S("b", "Stopped", true))));
            }),
            T("nothing playing, no history, no current: Spotify", () => {
                Eq("s", new MediaSessionPicker().Update(L(S("a", "Paused"), S("s", "Paused", false, "Spotify.exe"))));
            }),
            T("nothing playing, no history, no current, no Spotify: the first session", () => {
                Eq("a", new MediaSessionPicker().Update(L(S("a", "Paused"), S("b", "Paused"))));
            }),
            T("the last followed session closes while nothing plays: the rule starts over", () => {
                var p = new MediaSessionPicker();
                p.Update(L(S("a", "Playing"), S("b", "Paused", true)));
                Eq("b", p.Update(L(S("b", "Paused", true))));
            }),
            T("a followed session wins over a newer playing one", () => {
                var p = new MediaSessionPicker();
                p.Update(L(S("a", "Paused"), S("b", "Paused")));
                p.Follow("a");
                Eq("a", p.Update(L(S("a", "Paused"), S("b", "Playing"))));
                Eq("a", p.FollowedId);
            }),
            T("the followed session closes: back to the automatic rule", () => {
                var p = new MediaSessionPicker();
                p.Update(L(S("a", "Playing"), S("b", "Playing")));
                p.Follow("a");
                Eq("b", p.Update(L(S("b", "Playing"))));
                Eq(null, p.FollowedId);
            }),
            T("Follow with null or empty goes back to the automatic rule", () => {
                var p = new MediaSessionPicker();
                p.Update(L(S("a", "Paused"), S("b", "Paused")));
                p.Follow("a");
                p.Follow("");
                Eq(null, p.FollowedId);
                Eq("b", p.Update(L(S("a", "Paused"), S("b", "Playing"))));
            }),
            T("following an unknown id is dropped on the next update", () => {
                var p = new MediaSessionPicker();
                p.Follow("gone");
                Eq("a", p.Update(L(S("a", "Playing"))));
                Eq(null, p.FollowedId);
            }),
            T("a session that closes and comes back playing counts as newly started", () => {
                var p = new MediaSessionPicker();
                p.Update(L(S("a", "Playing")));
                p.Update(L(S("a", "Playing"), S("b", "Playing")));
                p.Update(L(S("b", "Playing")));
                Eq("a", p.Update(L(S("a", "Playing"), S("b", "Playing"))));
            }),
            T("SplitId: no id means null", () => {
                string id;
                Eq("next", MediaSessionPicker.SplitId("next", out id)); Eq(null, id);
            }),
            T("SplitId: the rest of the line is the id, spaces included", () => {
                string id;
                Eq("12.5", MediaSessionPicker.SplitId(" 12.5  My Player#2 ", out id)); Eq("My Player#2", id);
            }),
            T("SplitId: a blank id means null", () => {
                string id;
                Eq("prev", MediaSessionPicker.SplitId("prev   ", out id)); Eq(null, id);
            }),
            T("a status other than Playing never counts as playing", () => {
                var p = new MediaSessionPicker();
                p.Update(L(S("a", "Playing"), S("b", "Paused")));
                Eq("a", p.Update(L(S("a", "Playing"), S("b", "Changing"))));
            }),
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
