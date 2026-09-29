# Servo as desktop host engine (issue #4), short verdict

Date: 2026-09-29. Nothing installed or run. Deeper sibling file: `2026-09-29-servo-evaluation.md` (same folder, has the full evidence list and test plan). This file adds the HUD feature table and re-verifies the three blocker issues today.

## Verdict: WAIT (not drop)

Servo cannot render this HUD as written. Re-check when `backdrop-filter` ships, xterm.js is confirmed, and there is a motive to leave WebView2. Leave #4 open, relabel "later".
- backdrop-filter is unimplemented and the HUD panels use it (hud.css:60, 107, 479). Frosted panels are the look.
- xterm.js support issue is still open; the terminal is the core feature.
- WebGL2 not default; scene.js falls back to WebGL1 (scene.js:77), survivable.
- No documented path to parent a Servo window under WorkerW; host would have to be Rust, not the planned C# exe.
- Payoff is small: WebView2 is preinstalled on Windows 11, shared, free.

## Feature table (HUD use vs Servo)

| HUD feature | Where | Servo status | Risk |
|---|---|---|---|
| WebGL2 then WebGL1 | scene.js:77 | WebGL2 not default (#41394 open); WebGL1 works | Low-med, fallback untested |
| Canvas 2D | media.js:86 | Multithreaded in v0.5.0 | Low |
| backdrop-filter blur | hud.css:60,107,479 | Unimplemented (#41567 open) | High |
| xterm.js terminal | terminal.js | Issue #30822 open, unticked items | High |
| WebSocket to companion | core.js:53 | Supported (unconfirmed for this page) | Low |
| ResizeObserver | clock, media, todo, terminal | Unconfirmed, likely present | Low |
| CSS `translate` property | hud.css:479 | Unconfirmed | Low-med |
| Web Audio (AudioContext) | not used | N/A: audio comes from C# WASAPI helper, not the page | None |
| WebGPU | not used | Experimental prefs only | None |
| Transparent background | host | Pref `shell.background-color.rgba` exists; 2026 API and Windows per-pixel alpha unconfirmed | High |

Web Audio: grep of wallpaper/ found no AudioContext or AnalyserNode. Servo's Web Audio is irrelevant to the audio-reactive plan.

## Evidence (all fetched or queried 2026-09-29)

- Releases: v0.6.0 2026-09-29, v0.5.0 2026-08-31, v0.4.0 2026-08-04, roughly monthly; LTS line exists. https://github.com/servo/servo/releases
- Pre-1.0: v0.5.0 had breaking embedding changes. https://servo.org/blog/2026/08/31/july-in-servo/ (2026-08-31). Expect API churn off the LTS line.
- backdrop-filter: OPEN, last update 2025-12-31. https://github.com/servo/servo/issues/41567 (checked via gh today)
- xterm.js: OPEN, last update 2025-12-09. https://github.com/servo/servo/issues/30822 (checked today)
- WebGL2 default: OPEN, last update 2025-12-19. https://github.com/servo/servo/issues/41394 (checked today)
- Embedding API: WebView, RenderingContext (Window, Offscreen, Software). https://doc.servo.org/servo/trait.RenderingContext.html
- Windows build needs rustup, uv, Visual Studio + Windows SDK, MSVC v143, ATL. https://github.com/servo/servo/blob/main/README.md
- License MPL-2.0; README calls it a prototype engine.
- Memory and CPU vs WebView2: no benchmark found, unconfirmed.
- Web Audio conformance: only one closed AnalyserNode test-flake issue turned up (#21743); no blocker found, not needed.

## Spike (only when a trigger fires; 15 min, Luke at machine, no host build)

1. Get servoshell (release binary if one exists for Windows; else stop and record "Rust + VS build required").
2. Open the companion URL. Record pass/fail: xterm.js renders and takes typing, WebSocket connects, settings panel works, scene renders on WebGL1, panels without blur (screenshot next to Edge).
3. Idle 60 s: Task Manager RSS and GPU percent for servoshell vs Edge `--app` on the same page.
4. Set `shell.background-color.rgba` to 0 alpha; check the window is see-through.
5. Gate: pass 2 and 4 and at least 30% lower RSS -> file a Rust libservo host issue. Else close #4 no-go with the recorded failures.

Triggers to run it: backdrop-filter lands in a release; xterm.js issue closes; or WebView2 breaks in the WorkerW host on 24H2.

Not covered: IME and text-field input, update shipping for a custom Rust binary, multi-monitor, macOS.
