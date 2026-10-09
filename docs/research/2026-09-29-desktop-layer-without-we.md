# Desktop layer without Wallpaper Engine (issue #1)

Date: 2026-09-29. Windows 11 build 26200 (24H2+). Nothing installed or run. Deeper companion file with repo line refs and macOS notes: `2026-09-29-desktop-layer-options.md` (same folder). This file is the short decision version.

Decision: the spec (docs/superpowers/specs/2026-09-25-desktop-layer-host-design.md) uses a top-level HWND_BOTTOM window, not WorkerW parenting. Rainmeter issue #377 is fixed (commit b1128fb21e, 4.5.22).

## Recommendation

Prove the layer with Lively first (zero code, 30 min), then build a small own WebView2 host parented into the Progman/WorkerW layer, with mouse forwarding added to the existing HudHelper. Why:
- Lively (WebView2 engine, 24H2-aware) tells us within one sitting whether the shell trick works on this exact machine, and gives a CPU/GPU baseline.
- Own host keeps Win+D behavior, needs no second big app, no admin, no Electron; cost is the HUD page itself, not the host.
- Fallback if the shell path is too fragile: plain frameless WebView2 window at HWND_BOTTOM (real input, but sits above icons and Win+D hides it on 24H2).

## Options

| Option | Effort | Runtime cost | Risk |
|---|---|---|---|
| A. Lively website wallpaper | 30 min, no code | Second app + WebView2; pauses on fullscreen | Medium: keyboard bugs (issue #3075), multi-monitor bugs (#3148, #3138); GPL app (use, do not copy code) |
| B. Own WebView2 host in WorkerW (recommended) | Medium: reparent + mouse relay | One small exe on shared Edge runtime; page cost dominates | Medium: undocumented shell layout changed in 24H2; WebView2 mouse into a reparented window is flaky |
| C. Electron (electron-as-wallpaper) | Medium | Extra bundled Chromium beside the Node companion (figures unconfirmed) | Medium: 24H2 status unconfirmed; same WorkerW risk as B |
| D. Tauri plugin (tauri-plugin-wallpaper) | Medium + Rust toolchain | WebView2 underneath, so no gain over B | Medium; young plugin |
| E. Plain bottom-of-z-order window | Low | Chromium occlusion tracking pauses covered pages | Sits above icons; hidden by Win+D on 24H2 (Rainmeter #377) |

## Evidence

24H2 hierarchy
- 24H2: SHELLDLL_DefView (icons) stays a child of Progman; Explorer's wallpaper layer is a WorkerW child of Progman below the icons; the old two top-level WorkerW split is gone. Hosts detect three modes (classic split, raised, not split). Message 0x052C is sent as (0xD, 0x1), as Lively, Seelen and FeatherWall do, only when the tree lacks the layer, then wait up to 2 s. Ordering is re-checked every poll because Explorer can rebuild it. If Explorer never splits, fall back to drawing in front of icons. https://github.com/UnhingedSoftware/kirie/pull/11 (2026, fetched today).
- WorkerW parenting beneath icons, bounds synced to the full virtual desktop: https://github.com/luci3alin/NexWin/releases/tag/v1.0.92 (release notes only, no code detail).
- Microsoft confirmed 24H2 broke wallpaper customization apps; block lifted after the Wallpaper Engine fix: https://www.theregister.com/2025/04/14/windows_11_24h2_hold/ (2025-04-14); https://learn.microsoft.com/en-us/windows/release-health/resolved-issues-windows-11-24h2 (entry text not extracted, unconfirmed).

Hosts and input
- Lively: WebView2 is the default web engine; mouse input on by default, keyboard opt-in (Settings > Wallpaper > Interaction). OS-level forwarding is not documented in the wiki. https://github.com/rocksdanister/lively/wiki/Web-Guide-IV-:-Interaction and https://rocksdanister.com/lively/changelog/.
- Input pattern used by electron-as-wallpaper and Lively (search summary, unverified against source): hidden window with RegisterRawInputDevices + RIDEV_INPUTSINK, raw mouse translated to WM_MOUSEMOVE/WM_LBUTTONDOWN and posted to the browser input window with screen-to-client mapping. Keyboard needs real focus; forwarding steps aside to avoid doubled keys. https://github.com/meslzy/electron-as-wallpaper and https://github.com/meslzy/tauri-plugin-wallpaper.
- wv2wall (MIT, WinForms + WebView2 in WorkerW, WH_MOUSE_LL + WH_KEYBOARD_LL, DevTools wheel): https://github.com/miltoncandelero/wv2wall (undated).
- WebView2 SendMouseInput in a reparented window reported unreliable, no answer: https://github.com/MicrosoftEdge/WebView2Feedback/issues/1295.
- Tauri behind-icons windows is an open feature request, not core: https://github.com/tauri-apps/tauri/issues/4261.

Cost
- Lively: website wallpaper cost depends on the page's animation/render load; pauses on fullscreen apps. https://github.com/rocksdanister/lively/wiki/Performance. WE vs Lively comparisons are close, WE slightly lower (weak): https://www.windowscentral.com/software-apps/wallpaper-engine-vs-lively-wallpaper.
- Our WebGL scene (scene.js) is the cost driver. Levers: suspend on fullscreen (WebView2 TrySuspend, unconfirmed on chosen SDK), cap scene at 30 fps, reuse the companion's fullscreen signal.

Repo facts (read today)
- Only properties, now-playing and audio hooks need WE: core.js:102, media.js:141-154, scene.js:187-197 (per issue #1 body).
- HudHelper already owns keyboard capture and treats Progman/WorkerW as desktop-foreground (HudHelper.cs:516-518); only mouse forwarding is new.
- Rainmeter Bottom widgets vanish on Win+D on 24H2: https://github.com/rainmeter/rainmeter/issues/377.

Not verified: Lively install privileges, Electron 24H2 status and memory, whether Show Desktop hides WorkerW children on 26200.

## Smallest spike

Two steps, stop at first failure:
1. Lively cross-check on the MSI monitor only: add `http://127.0.0.1:17865/?token=...` as a website wallpaper, enable mouse + keyboard. Record: behind icons, survives Win+D, clicks reach xterm, GPU % idle via nvidia-smi.
2. Hierarchy probe (single csc file, no WebView2): after 0x052C (0xD, 0x1), print the Progman / WorkerW / SHELLDLL_DefView tree on build 26200. Pass: a WorkerW child of Progman sits below the icons. Only then build the WebView2 host.
