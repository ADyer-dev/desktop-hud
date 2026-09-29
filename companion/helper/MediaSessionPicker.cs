// MediaSessionPicker: the pure half of HudHelper's now-playing code. It sees plain session
// snapshots (no WinRT types), so it compiles and runs in the unit tests without Windows media.
//
// the rule, in order:
//   1. a session the user picked (Follow) wins until that session is gone
//   2. among playing sessions, the one that started playing last wins. "started" = the update
//      that first saw it Playing after it was not (or was absent). ties: the Windows current
//      session, then enumeration order
//   3. nothing playing: stay on the session followed last time, so a pause never jumps away
//   4. no history: the Windows current session, then Spotify, then the first session
//
// tests: companion/helper/tests/run-tests.ps1

using System;
using System.Collections.Generic;

/// <summary>One media session as plain data, copied out of the WinRT session by HudHelper.</summary>
sealed class MediaSessionSnapshot
{
    /// <summary>Stable session id from <see cref="MediaSessionPicker.AssignIds"/>.</summary>
    public string Id;
    /// <summary>The session's SourceAppUserModelId.</summary>
    public string App;
    /// <summary>Track title, empty when the player publishes none.</summary>
    public string Title;
    /// <summary>Track artist, empty when the player publishes none.</summary>
    public string Artist;
    /// <summary>Playback status name, e.g. "Playing", "Paused", "Stopped".</summary>
    public string Status;
    /// <summary>True for the session Windows reports as current.</summary>
    public bool IsCurrent;

    /// <summary>True when <see cref="Status"/> is exactly "Playing".</summary>
    public bool IsPlaying { get { return Status == "Playing"; } }
}

/// <summary>Chooses which media session the HUD follows. Not thread safe: HudHelper calls it under its media lock.</summary>
sealed class MediaSessionPicker
{
    // per session id: the update number at which it last started playing, or -1 while not playing
    readonly Dictionary<string, long> startedAt = new Dictionary<string, long>();
    long tick = 0;
    string followed = null;
    string last = null;

    /// <summary>Gives each session an id: its app id, plus "#n" for the nth session of the same app.</summary>
    /// <param name="apps">The SourceAppUserModelId of every session, in enumeration order. A null entry counts as "".</param>
    /// <returns>One id per input, in the same order.</returns>
    /// <remarks>
    /// Windows exposes no per-session id, so two sessions of one app (e.g. two browser windows) are told
    /// apart by position. The ids stay stable while the enumeration order does.
    /// </remarks>
    /// <example>AssignIds(new[] { "chrome", "chrome" }) returns { "chrome", "chrome#2" }.</example>
    public static string[] AssignIds(IList<string> apps)
    {
        var ids = new string[apps.Count];
        var seen = new Dictionary<string, int>(StringComparer.Ordinal);
        for (int i = 0; i < apps.Count; i++) {
            string app = apps[i] ?? "";
            int n;
            seen.TryGetValue(app, out n);
            seen[app] = ++n;
            ids[i] = n == 1 ? app : app + "#" + n;
        }
        return ids;
    }

    /// <summary>Splits a command argument into its first word and an optional session id (the rest of the line).</summary>
    /// <param name="arg">The argument after the command name, e.g. "next chrome#2" or "12.5".</param>
    /// <param name="id">The session id, or null when none is given.</param>
    /// <returns>The first word, e.g. "next" or "12.5".</returns>
    /// <example>SplitId("next chrome#2", out id) returns "next" and sets id to "chrome#2".</example>
    public static string SplitId(string arg, out string id)
    {
        arg = (arg ?? "").Trim();
        int sp = arg.IndexOf(' ');
        if (sp < 0) { id = null; return arg; }
        id = arg.Substring(sp + 1).Trim();
        if (id.Length == 0) id = null;
        return arg.Substring(0, sp);
    }

    /// <summary>The id set by <see cref="Follow"/>, or null while the automatic rule applies.</summary>
    public string FollowedId { get { return followed; } }

    /// <summary>Pins the HUD to one session until that session is gone.</summary>
    /// <param name="id">A session id, or null or empty to go back to the automatic rule.</param>
    /// <remarks>An id that is not in the next <see cref="Update"/> is dropped there.</remarks>
    /// <example>picker.Follow("chrome#2"); picker.Follow(null);</example>
    public void Follow(string id)
    {
        followed = string.IsNullOrEmpty(id) ? null : id;
    }

    /// <summary>Records the new session list and returns the id the HUD follows.</summary>
    /// <param name="sessions">Every current session, in enumeration order, with ids from <see cref="AssignIds"/>.</param>
    /// <returns>The followed session id, or null when there are no sessions.</returns>
    /// <example>string id = picker.Update(snapshots);</example>
    public string Update(IList<MediaSessionSnapshot> sessions)
    {
        tick++;
        var present = new HashSet<string>(StringComparer.Ordinal);
        foreach (var s in sessions) {
            present.Add(s.Id);
            long prev;
            bool known = startedAt.TryGetValue(s.Id, out prev);
            if (!s.IsPlaying) startedAt[s.Id] = -1;
            else if (!known || prev < 0) startedAt[s.Id] = tick;
        }
        foreach (var id in new List<string>(startedAt.Keys)) if (!present.Contains(id)) startedAt.Remove(id);
        if (followed != null && !present.Contains(followed)) followed = null;

        last = followed ?? NewestPlaying(sessions) ?? Fallback(sessions, present);
        return last;
    }

    /// <summary>The playing session that started last; ties go to the current session, then enumeration order.</summary>
    /// <param name="sessions">The sessions of this update.</param>
    /// <returns>Its id, or null when nothing plays.</returns>
    string NewestPlaying(IList<MediaSessionSnapshot> sessions)
    {
        MediaSessionSnapshot best = null;
        long bestAt = -1;
        foreach (var s in sessions) {
            if (!s.IsPlaying) continue;
            long at = startedAt[s.Id];
            if (best == null || at > bestAt || (at == bestAt && s.IsCurrent && !best.IsCurrent)) { best = s; bestAt = at; }
        }
        return best == null ? null : best.Id;
    }

    /// <summary>The session to show while nothing plays.</summary>
    /// <param name="sessions">The sessions of this update.</param>
    /// <param name="present">Their ids.</param>
    /// <returns>The last followed id if still present, else current, else Spotify, else the first; null when empty.</returns>
    string Fallback(IList<MediaSessionSnapshot> sessions, HashSet<string> present)
    {
        if (last != null && present.Contains(last)) return last;
        foreach (var s in sessions) if (s.IsCurrent) return s.Id;
        foreach (var s in sessions) if (s.App != null && s.App.IndexOf("spotify", StringComparison.OrdinalIgnoreCase) >= 0) return s.Id;
        return sessions.Count > 0 ? sessions[0].Id : null;
    }
}
