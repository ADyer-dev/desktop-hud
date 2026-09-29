# Universal media controller: options (issue #2)

Date: 2026-09-29. Scope: read now-playing and control whatever plays, Windows 11 first, macOS second.
Nothing was installed or run; no media was played or controlled; the repo was read-only.

## Recommendation

Extend the existing `companion/helper/HudHelper.cs` (Option A). It already talks to
GlobalSystemMediaTransportControlsSessionManager (SMTC) in C# built with the in-box `csc.exe`, is event-driven
with a 1 s poll fallback, and controls play/pause/next/prev/seek. Issue #2 says the same: "the work is mostly
picking the right session and adding a source switcher, not a new feed."
No new dependency, no admin, nothing to maintain outside this repo.

What is missing (HudHelper.cs line numbers):
- Picker (l.205-219): current session if playing, else the first playing session in enumeration order, else Spotify,
  else current. There is no "newest playing wins" rule, so two playing sources can pick the wrong one.
- Only one source is ever emitted (l.258). No session list, so a manual switcher has nothing to show.
- Commands (l.286-315) act on `PickSession()`, not on a chosen session id.
- Subscriptions are keyed by `SourceAppUserModelId` and cleared every 15 s when the manager is rebuilt (l.167-182).
  Two sessions with one AUMID (for example two browser windows, if Windows exposes them that way; unconfirmed)
  would share one subscription, and old handlers are never unhooked, so they can pile up. Verify in PoC step 1.
- The `media` / `seek` stdin commands (l.19) and `helper.js` `media()` / `seek()` (l.94-101) take no session argument.

## Ranked options

### A. Extend HudHelper.cs (recommended)
- How: keep one WinRT manager. On every event, snapshot all sessions (id, app, title, artist, status, position,
  duration, per-session "started playing at" timestamp set when status flips to Playing). Emit
  `{"t":"media","sources":[...],"active":<id>}`. Commands take an optional session id:
  `media <action> [id]`, `seek <sec> [id]`. Auto pick = newest started among Playing; the UI's manual pick
  overrides until that source ends.
- Pros: zero new deps; already compiled by install.ps1; already proven in this repo; event-driven; one process.
- Cons: hand-written WinRT-from-csc interop (needs WinMetadata refs, `Wait()` polling instead of `AsTask`, l.191);
  C# only, Windows only; the "newest started" clock lives in our code, not in Windows.

### B. Off-the-shelf sidecar or Node binding for SMTC
- `windows-media-sessions` (npm, MIT): bundles a ~15 MB .NET 8 backend exe, emits JSON snapshots on change.
  Docs list capability flags (`canPlay`...) but no documented control methods; 2 stars, so we would still need our
  own control path. https://github.com/Gyom03/windows-media-sessions (fetched 2026-09-29)
- `node-windows-smtc-monitor` (Rust + napi-rs, MIT): getMediaSessions, play/pause/next/prev/absolute seek, events
  (media-changed, timeline-changed, playback-changed, session-added/removed, current-session-changed). The repo
  found is at 0 stars with manual binary download, so the maintenance signal is weak.
  https://github.com/when630/node-windows-smtc-monitor (fetched 2026-09-29)
- `@nodert-win11/windows.media.control` (NodeRT projection): native addon; needs a prebuilt or build matching the
  Node ABI. https://www.npmjs.com/package/@nodert-win11/windows.media.control
- Pros: less C#. Cons: a native addon or a 15 MB runtime to keep alive across Node upgrades; tiny single-maintainer
  projects; replaces working code with more moving parts. Only worth it if the helper interop becomes painful.

### C. Python or .NET-library sidecar
- Python: `winrt-Windows.Media.Control` (PyWinRT modular packages; latest release v3.2.1 on 2025-06-06, repo pushed
  2026-09-26; the older `winsdk` package was archived after its 2023-08-11 release).
  https://pypi.org/project/winrt-Windows.Media.Control/ , https://github.com/LedFx/LedFx/issues/1888
- .NET: `Dubya.WindowsMediaController` 2.5.6 (MIT, 190 stars), has OnAnySessionOpened / OnFocusedSessionChanged /
  OnAnyPlaybackStateChanged / OnAnyTimelinePropertyChanged; targets net6.0-windows10.0.22000.0 style TFMs, which
  csc.exe (.NET Framework) cannot build without the .NET SDK. https://github.com/DubyaDude/WindowsMediaController
- Pros: clean APIs. Cons: extra runtime (Python 3.13 plus pip packages, or a dotnet SDK), a second supervised
  process next to HudHelper, no gain over A for this HUD.

## How sources appear in SMTC (Windows)

- SMTC is the list behind the Windows 11 media flyout. Any app that registers a SystemMediaTransportControls
  appears as one session with a `SourceAppUserModelId`. Minimum OS: Windows 10 1809 (10.0.17763).
  Manager exposes `GetCurrentSession`, `GetSessions`, events `CurrentSessionChanged`, `SessionsChanged`.
  https://learn.microsoft.com/en-us/uwp/api/windows.media.control.globalsystemmediatransportcontrolssessionmanager?view=winrt-26100
  (page updated 2025-11-21).
- Chrome, Edge, Firefox and Spotify desktop are all marked as built-in SMTC support; browsers give play/pause,
  prev/next, thumbnail, title, artist. https://github.com/ModernFlyouts-Community/ModernFlyouts/blob/main/docs/GSMTC-Support-And-Popular-Apps.md
  (undated). That doc marks timeline as unsupported for browsers and Spotify, but this repo's helper already
  extrapolates position from `LastUpdatedTime` (l.250-252), so treat position as best-effort and verify per source.
- Firefox publishes to SMTC through its hardware media key handling (`media.hardwaremediakeys.enabled`, default true
  since Firefox 81). https://www.askvg.com/fix-multimedia-keys-not-working-due-to-mozilla-firefox/
- YouTube in an unfocused tab and open.spotify.com are browser sessions (browser AUMID), not Spotify.exe. Whether a
  page shows title/artist depends on the page setting `navigator.mediaSession` metadata (unconfirmed per site).
  Whether each browser window/profile becomes one session or many is unconfirmed: check in PoC step 1.
- Spotify desktop: AUMID contains "spotify" (the helper already matches on that, l.216). Timeline: ModernFlyouts
  says unsupported; a web result mentions elapsed time being reported. Unconfirmed, test it.
- Staleness: a long-lived process gets stale media properties unless it listens to the events; the helper already
  handles this with event wake plus a 15 s manager rebuild (l.163-166).

### Event-driven vs polling
Events exist at both levels: manager (`SessionsChanged`, `CurrentSessionChanged`) and per session
(`MediaPropertiesChanged`, `PlaybackInfoChanged`, `TimelinePropertiesChanged`). The helper subscribes to the first
four and polls each second only for the progress bar. Position should be extrapolated client-side from
`{position, lastUpdated, status}` rather than polled. Adding `TimelinePropertiesChanged` catches seeks.

## macOS

- Since macOS 15.4 (Apr 2025) `mediaremoted` checks entitlements, so direct MediaRemote calls from a normal app
  return nothing; `nowplaying-cli` broke (issue opened 2025-04-01, no fix in the thread).
  https://github.com/kirtan-shah/nowplaying-cli/issues/28
- Workaround: `ungive/mediaremote-adapter` (BSD-3-Clause, 218 commits, 278 stars, "last tested Sep 4 2026", tested up
  to macOS 27 beta). It runs through `/usr/bin/perl` (Apple-signed, entitled) and loads a bundled helper framework.
  Commands: `stream` (JSON on stdout, diff and debounce), `get`, `send` (numeric MediaRemote command ids), `seek`
  (microseconds). Includes artwork. https://github.com/ungive/mediaremote-adapter (fetched 2026-09-29)
- Others: `MediaRemoteWizard` injects into mediaremoted (invasive); `osascript` is Apple-signed but only covers
  scriptable players (Music, Spotify). Both are worse than the adapter. https://github.com/Mx-Iris/MediaRemoteWizard
- It is a private API and can break in any macOS release, so isolate it behind the same JSON contract as the helper.
- The HUD is a Wallpaper Engine wallpaper (Windows only), so macOS is a future second host; do not build it now.
  Keep the wire format platform-neutral.

## Ranking summary

| Rank | Option | New deps | Effort | Risk |
|---|---|---|---|---|
| 1 | A: extend HudHelper.cs | none | small | low; same code as today |
| 2 | B: sidecar or Node binding | 15 MB exe or native addon | medium | small projects, drift |
| 3 | C: Python or .NET lib sidecar | Python pkgs or dotnet SDK | medium | second process |

## Proof-of-concept plan (each step verifiable)

Test rig for steps 1 and 4-5: Luke plays YouTube (unfocused tab), open.spotify.com and Spotify desktop himself.

1. Dump sessions: add a `sessions` stdin command to HudHelper that prints every session (AUMID, title, status,
   timeline start/end/position/lastUpdated) as JSON. Done when: with Spotify desktop plus a Chrome tab open, the dump
   lists both, and the multi-window question above is answered in this doc.
2. Per-session state: track `startedAt` per session (set on the Playing transition via `PlaybackInfoChanged`), key
   subscriptions by session instance, unhook old handlers on manager rebuild. Done when: the dump shows `startedAt`,
   and a handler counter in the dump stays flat across 60 s.
3. Pick rule as a pure function: playing sources sorted by `startedAt` desc; manual override wins until that source
   is gone. Put it somewhere testable (a `.test.mjs` with fixture snapshots, like `yield.test.mjs`). Done when the
   fixtures pass for "two playing, newest wins", "override wins", "override source closes, fall back to auto".
4. Wire format: helper emits `sources[]` plus `active`; `media` / `seek` accept an optional id. Update `helper.js`
   `media()` / `seek()` and the `server.js` cases (l.221-222). Done when: `media next <id>` on a specific session
   changes only that session (Luke confirms on one source).
5. UI: source list in the now-playing widget with a manual switcher. Done when: issue #2's "Done when" section passes
   for Spotify desktop, Spotify web, YouTube unfocused, and one other flyout app, each on the four controls.
6. Later, macOS: wrap `mediaremote-adapter stream` / `send` / `seek` in the same JSON contract. Not part of #2.

## Not covered
- Real Chrome/Edge/Firefox session counts and Spotify timeline behaviour (needs PoC step 1 on Luke's machine).
- Latest commit dates for the small npm/Rust projects (fetch did not show them); maintenance judged from stars only.
- Music.app specifics on macOS.
