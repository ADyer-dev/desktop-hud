# Desktop layer options (issue #1)

Date: 2026-09-29. Scope: run the HUD page behind desktop icons without Wallpaper Engine (WE), Windows 11 24H2+, macOS second.
Nothing installed or run; repo read-only. Web pages were fetched 2026-09-29; most GitHub pages show no date, so dates are given only where the source states one. Anything not checked is marked "unconfirmed".

Decision: the spec (docs/superpowers/specs/2026-09-25-desktop-layer-host-design.md) uses a top-level HWND_BOTTOM window, not WorkerW parenting. Rainmeter issue #377 is fixed (commit b1128fb21e, 4.5.22).

## Recommendation

Build a small native host: a WebView2 window parented into the shell's WorkerW/Progman layer under the icons (Option 1), modeled on the MIT-licensed wv2wall, with keyboard and mouse input coming from the hooks the repo already has (HudHelper.cs). Reasons:
- It keeps the current UX: Win+D still shows the desktop and focuses the HUD (README l.169), because the HUD lives inside the shell layer like WE does. HudHelper already treats Progman/WorkerW as "desktop foreground" (HudHelper.cs:516-518).
- No admin, no Electron. WebView2 is the Edge runtime already on Windows 11 (shared, evergreen), so the added footprint is one small exe plus two DLLs.
- GPU cost is the HUD page's own WebGL scene (scene.js), not the host; the host can suspend the page when a full-screen app runs (companion already detects that, README l.319-321).
Main risk: the shell hierarchy changed in 24H2 and is undocumented. Mitigation: PoC step 1 proves it on this machine (build 26200) before anything else, and Option 2 (Lively) is a zero-code cross-check that also tells us whether the hierarchy trick works here.

## Ranked options

### 1. Own WebView2 host in WorkerW/Progman (recommended)
- How: small C# WinForms exe built with csc, WebView2 (Core + Loader DLLs from the NuGet package, unzipped, no NuGet tool; csc compatibility unconfirmed, PoC step 1). Send Progman message 0x052C (wParam 0xD, lParam 0x1) once, find the wallpaper WorkerW, SetParent the host window under SHELLDLL_DefView, size to the target monitor.
- Input: the desktop icons layer eats mouse and keyboard, so pass input through hooks. wv2wall uses WH_MOUSE_LL + WH_KEYBOARD_LL and forwards to WebView2; wheel via the DevTools protocol. HudHelper already owns the keyboard hook and typing relay; only mouse forwarding is new.
- Pros: Win+D behavior unchanged, icons stay usable when the click lands on an icon, no extra runtime, per-monitor targeting.
- Cons: relies on undocumented shell behavior that changed in 24H2 (Microsoft confirmed a "wallpaper customization apps" incompatibility, hold lifted Oct 2025 after WE shipped a fix); WebView2 `SendMouseInput` on a WorkerW-parented control reportedly "doesn't work properly" (MicrosoftEdge/WebView2Feedback #1295, no answer in the thread), so use DevTools `Input.dispatchMouseEvent` instead (wv2wall approach, unconfirmed on 24H2 for this machine).
- Effort: medium; most of the risk is the reparent and mouse path.

### 2. Lively Wallpaper as the host (zero code, third-party)
- How: install Lively, add `http://127.0.0.1:17865/?token=...` as a website wallpaper (WebView2 or CefSharp engine), enable mouse and keyboard input in its settings.
- Pros: 24H2 already handled by a maintained project (19.7k stars, GPL-3.0), pauses on full-screen apps and on battery ("~0% cpu, gpu" while paused), multi-monitor built in. Ten-minute trial.
- Cons: a second big app to keep running; keyboard input reports exist (issue #3075 "Double Characters on web-based Wallpaper", open); open multi-monitor bugs (#3148, #3138 on 25H2); GPL-3.0 means we can use it as an app but cannot copy its code into this repo without going GPL. Web wallpaper properties differ from WE, but the HUD only needs the URL. Install needs no admin: unconfirmed.
- Verdict: best as the throwaway PoC that proves the layer works here and measures cost; not the long-term owner of the HUD's window.

### 3. Rainmeter-style plain window at the bottom of the z-order (no reparenting)
- How: a frameless WebView2 or `msedge --app=...` window, WS_EX_TOOLWINDOW (off Alt-Tab), HWND_BOTTOM, re-sunk on foreground changes. HudHelper already has a foreground WinEvent hook (l.115).
- Pros: real keyboard and mouse input with no hooks; no dependence on WorkerW; simplest code. Chromium stops rendering a covered window on its own (native occlusion tracking) so it costs little under maximized apps.
- Cons: it sits above the icons (they are in Progman below it), so icons must be hidden or moved (README already suggests hiding them); on Windows 11 24H2 every "Bottom" widget disappears on Win+D / Show Desktop (Rainmeter issue #377 and forum threads; cause is Windows, no complete fix reported), which breaks the README's Win+D-then-Ctrl+` flow. Fallback only if Option 1's shell path proves too fragile.

Electron and Tauri are variants of 1 or 3, not separate options: Tauri on Windows is WebView2 anyway (so no gain over a C# host, and adds a Rust toolchain); Electron bundles its own Chromium (an extra runtime next to the Node companion, heavy for a widget layer; memory figures unconfirmed) and the popular `electron-as-wallpaper` page returned 404, so its 24H2 status is unconfirmed.

## Cost versus Wallpaper Engine

- Cost is dominated by the page. Lively's own docs: website wallpapers vary "based on design complexity" (animations, refresh rate, rendering); Task Manager GPU percent misleads because clocks vary (Lively wiki, Performance).
- A Windows Central and XDA comparison found WE and Lively close, WE slightly lower on average; WE cited at 15-40% GPU on demanding wallpapers (XDA, undated search snippet, weak evidence).
- Levers we control in the host: suspend the WebView when a full-screen app or game runs (WebView2 `TrySuspend`/`Resume`, exists since 2020 SDKs, unconfirmed on the exact SDK we pick), cap the WebGL frame rate (30 fps) in scene.js, pause when covered (Option 3 gets this free from Chromium occlusion tracking; whether a WorkerW-parented view counts as occluded is unconfirmed).
- The helper already checks whether a full-screen app owns the display for the LLM (README l.319); reuse that signal.

## Requirements checklist (Windows)

- Hierarchy (24H2+, build 26200 tested by kirie PR #11, 2026): SHELLDLL_DefView stays a child of Progman; Explorer's wallpaper layer is a WorkerW child of Progman below the icons; the desktop may not split until 0x052C is sent once with (0xD, 0x1) as Lively/Seelen/FeatherWall do; the old two-message sequence removes the new WorkerW. Hosts must keep re-checking order because Explorer can rebuild the tree.
- Multi-monitor: child bounds are in virtual-desktop coordinates relative to Progman (NexWin v1.0.92 syncs child bounds to the full virtual desktop). Single-monitor target: convert the monitor rect to Progman client coordinates (MapWindowPoints).
- DPI: mark the exe per-monitor-v2 DPI aware in its manifest, else the rect math is scaled on an external monitor with a different scale than the laptop panel (standard Win32 behavior; no source fetched).
- Full-screen pause: see Cost above.
- Input pass-through: see Option 1; keys are only swallowed while the desktop is foreground, which HudHelper already implements.

## macOS equivalent

- Borderless NSWindow per screen at kCGDesktopWindowLevel with collectionBehavior [.canJoinAllSpaces, .stationary] sits behind the desktop icons; MacWall (MIT) does exactly this and steps aside on lock (github.com/mohindpa/macwall).
- A window at that level gets no clicks (Finder's desktop layer takes them; unconfirmed for recent macOS). For an interactive HUD, use a level just above the icon layer (kCGDesktopIconWindowLevel + 1, unconfirmed), which puts the HUD over the icons like Option 3. Then WKWebView receives mouse and keyboard natively.
- Plan: 150-line Swift app wrapping WKWebView pointed at the same companion URL. Mac is secondary; do it after Windows works.

## Evidence

Repo (read 2026-09-29)
- Issue #1 (open, no comments): `gh issue view 1 -R isruDev/desktop-hud --json title,body,comments`. Only properties, now-playing and audio hooks depend on WE: core.js:102, media.js:141-154, scene.js:187-197.
- HudHelper.cs: comment l.5 (Progman/WorkerW foreground), hook l.114, WinEvent hook l.115, class check l.516-518. README l.16-25 (WE gives mouse only, keyboard via helper), l.311-323 (fullscreen and GPU checks).

Web
- Kirie PR #11, 24H2 hierarchy and 0x052C details: https://github.com/UnhingedSoftware/kirie/pull/11 (2026, build 26200; input not covered).
- NexWin v1.0.92 WorkerW under icons, virtual desktop bounds: https://github.com/luci3alin/NexWin/releases/tag/v1.0.92 (release notes only).
- wv2wall, WebView2 in WorkerW/Progman with WH_MOUSE_LL and WH_KEYBOARD_LL, MIT, .NET 6 WinForms, multi-monitor modes: https://github.com/miltoncandelero/wv2wall (undated fetch). Known limits per its README: shell-dependent, global hooks, GPU-heavy pages.
- WebView2 mouse forwarding problem: https://github.com/MicrosoftEdge/WebView2Feedback/issues/1295 (no resolution visible).
- Lively: https://github.com/rocksdanister/lively (GPL-3.0, WinUI 3, WebView2/CefSharp), wiki https://github.com/rocksdanister/lively/wiki/Performance, https://github.com/rocksdanister/lively/wiki/Web-Player. Open issues fetched via gh: #3075, #3148, #3138, #3080 (Explorer hangs while Lively runs, updated 2026-08-10).
- Microsoft 24H2 wallpaper-app issue and hold: https://learn.microsoft.com/en-us/windows/release-health/resolved-issues-windows-11-24h2 (page updated 2026-09-29; the specific entry text was not extracted, hold-lifted date of Oct 15 2025 is from a search summary, and The Register 2025-04-14 https://www.theregister.com/2025/04/14/windows_11_24h2_hold/ reports the WE fix and lifting of the block).
- Rainmeter 24H2 Show Desktop bug: https://github.com/rainmeter/rainmeter/issues/377 (maintainer comment: only 24H2, cause under investigation, affects other widget software too); ZPosition docs https://docs.rainmeter.net/manual/settings/skin-sections/ ("-1 Bottom: will not stay visible when showing the desktop").
- Chromium occlusion tracking: https://chromium.googlesource.com/chromium/src/+/master/docs/windows_native_window_occlusion_tracking.md
- MacWall (macOS desktop-level window): https://github.com/mohindpa/macwall
- Wallpaper cost comparisons (weak): https://www.windowscentral.com/software-apps/wallpaper-engine-vs-lively-wallpaper, https://www.xda-developers.com/lively-wallpaper-better-than-wallpaper-engine/

Not checked: Lively source for its exact 24H2 code path, Lively install privileges, Electron memory numbers, whether Show Desktop hides WorkerW-parented children on 24H2 (expected not; wv2wall/Lively rely on it), macOS level behavior on Tahoe.

## Bounded proof-of-concept plan

Stop after any step that fails and report; do not build ahead.
1. Lively cross-check (30 min budget, Luke's machine): install per-user if possible, add the companion URL as a website wallpaper, on the MSI monitor only. Record: is it behind icons, does Win+D keep it, do mouse clicks reach xterm, GPU % from `nvidia-smi` idle and with the LLM loaded, pause on a full-screen app.
2. Hierarchy probe (single file, csc, no WebView2): print Progman/WorkerW/SHELLDLL_DefView tree after 0x052C on this build (26200). Pass: a WorkerW child of Progman exists below the icons.
3. Minimal host: WinForms + WebView2 (DLLs from the unzipped NuGet package into companion/helper/), SetParent into that WorkerW, load the companion URL on one monitor rect, per-monitor-v2 manifest. Pass: renders behind icons on the MSI, correct size at its DPI, survives Win+D and an explorer.exe restart.
4. Input: extend HudHelper with a WH_MOUSE_LL relay (only when the click lands on the desktop background, not an icon) and dispatch via DevTools `Input.dispatchMouseEvent`. Pass: drag a widget, click into a terminal, type (existing capture path).
5. Cost: call TrySuspend when the companion's full-screen signal fires; cap scene.js at 30 fps; measure CPU/GPU idle, versus WE running the same page.
6. Decision gate: if steps 2-4 fail on 26200, fall back to Option 3 and update this file. macOS host is a separate follow-up.
