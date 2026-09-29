# Servo evaluation (issue #4)

Date: 2026-09-29. Nothing installed or run. Sources fetched 2026-09-29; dates are the source's own where stated. Anything unchecked is marked "unconfirmed".

## Recommendation

Test later, not now. Re-check when three blockers clear; until then Servo cannot render this HUD as written.
- Blocker 1: `backdrop-filter` is unimplemented in Servo (issue #41567, open, updated 2025-12-31). The HUD uses it on panels (hud.css:60, 107, 479). Frosted panels over a wallpaper are the look of the HUD.
- Blocker 2: WebGL2 is not on by default (issue #41394 "Enable WebGL2 by default", open, updated 2025-12-19, with 7 listed missing pieces; compressedTexImage3D still missing, #44216, 2026-04). scene.js falls back to WebGL1 (scene.js:77), so that alone is survivable, but the fallback path is untested here.
- Blocker 3: xterm.js is not confirmed working. Servo issue #30822 "Support Xterm JS" is still open (updated 2025-12-09); its checklist has unticked items for requestIdleCallback, Canvas 2D and clipboardData. The terminal is the HUD's core feature.
- Also: no documented way to parent a Servo window under WorkerW. The only embedder paths documented are servoshell (winit + egui), tauri-runtime-verso, servo-gtk (Servo Book). A custom host would need a Rust libservo embedder rendering into a WindowRenderingContext on a raw HWND (unconfirmed it accepts a child/WorkerW-parented HWND).
- Payoff is small: WebView2 is already on Windows 11, shared, and free. Servo would add a Rust toolchain, a Visual Studio build, and a bundled engine to ship.

What would change the answer to "test now":
1. `backdrop-filter` lands in a Servo release (watch #41567) or we accept dropping blur (design decision, Luke's call).
2. Servo's own conformance pages or a release note show WebGL2 default-on, or a 10-minute check of scene.js in servoshell shows the WebGL1 path renders.
3. xterm.js loads and renders in servoshell (a 5-minute manual check, see plan step 1).
4. A concrete motive: WebView2 breaks on 24H2 wallpaper layer, or Chromium's GPU/RAM cost proves too high in the #1 host. Absent a motive, Chromium via WebView2 is the sane default.

Suggested action: leave #4 open, relabel as "later", and run plan step 1 only when Luke is at the machine (it is a 15-minute look, not a build).

## Where Servo fits

Issue #4 (open, no comments): swap the engine inside the thin host from issue #1. The layer research (docs/research/2026-09-29-desktop-layer-options.md) recommends a native WebView2 host parented under WorkerW, with input via low-level hooks and DevTools `Input.dispatchMouseEvent`. Servo would replace only the WebView2 control. WorkerW/Progman parenting, hooks and Win+D behavior are engine-independent. Two host consequences: Servo has no DevTools-protocol equivalent of `Input.dispatchMouseEvent` for us to reuse, but `WebView::notify_input_event()` takes mouse and key events directly (doc.servo.org WebView), which is simpler if the embedder owns the loop; and the host would have to be Rust, not the planned C# WinForms exe.

## Evidence

Servo state (2026)
- Releases: v0.6.0 (LTS branch) 2026-09-29, v0.5.0 2026-08-31, v0.4.0 2026-08-04; v0.1.x also an LTS line. https://github.com/servo/servo/releases . Notes show WebGPU external texture support (v0.5.0) and CSS Grid enabled by default (v0.6.0); nothing Windows-specific.
- Servo is on crates.io with an LTS version, announced 2026-04-13 (title from https://servo.org/blog/; the post URL itself returned 404 and Phoronix returned 403, so LTS policy details are unconfirmed). Pre-1.0 versioning: v0.5.0 release notes include breaking embedding API changes (removed `ServoBuilder::webxr_registry()`), https://servo.org/blog/2026/08/31/july-in-servo/ (2026-08-31). Expect API churn between non-LTS releases.
- License: MPL-2.0 (GitHub API, repo servo/servo, 38k stars, pushed 2026-09-29). File-level copyleft: fine to link and ship unmodified; changes to Servo's own files must be published. No issue for a personal tool.
- Windows: supported platform (README, https://github.com/servo/servo/blob/main/README.md). Build needs rustup, uv, Visual Studio with Windows SDK 10.0.19041+, MSVC v143, ATL. servoshell Windows console behavior fixed in 0.5.0 (July-in-Servo post above). Prebuilt binary availability on Windows: unconfirmed.
- Canvas 2D multithreaded in 0.5.0: up to 55% faster, 42% less power per frame; memory reduced (same post). WebGPU is behind experimental prefs (same post). Nothing on memory versus Chromium: unconfirmed, no benchmark found.
- WebGL2: not default. https://github.com/servo/servo/issues/41394 (2025-12-19), #44216 (2026-04-16). Older WebGL2 demo errors still open (#26034, #26142).
- Transparency: an embedder pref `shell.background-color.rgba` exists (PR #30488, merged 2024, https://github.com/servo/servo/pull/30488; Servo blog 2024-01-19 https://servo.org/blog/2024/01/19/embedding-update/ says webviews can be translucent or transparent). Whether it still works in the 2026 libservo API and whether a WGL/ANGLE window on Windows gets a per-pixel-alpha surface: unconfirmed. The current WebView docs list no background-color setter (https://doc.servo.org/servo/struct.WebView.html).
- Embedding API: `WebView`, `RenderingContext` trait with `WindowRenderingContext`, `OffscreenRenderingContext`, `SoftwareRenderingContext` (https://doc.servo.org/servo/trait.RenderingContext.html). Offscreen plus a compositing layer of our own is a possible route for WorkerW (render to texture, blit into a layered window) but is unproven and is real engineering.
- Multiple windows added to the embedding API (Servo blog 2026-01-23 https://servo.org/blog/2026/01/23/december-in-servo/, seen in search snippet only).
- CSS: `backdrop-filter` unimplemented, https://github.com/servo/servo/issues/41567 (2025-12-31); `background-clip: text` unimplemented, #47242 (2026-09-06). CSS features found in 0.5.0: text-decoration-thickness, box-decoration-break, alpha()/progress() experimental. Full CSS audit of hud.css against Servo: not done.
- Stability: open crash and hang reports still exist (e.g. #42211 hang on closing last tab, 2026-01-29; #47781 panic, closed 2026-09-12). Servo describes itself as "a prototype web browser engine" in the README.
- Stability signal for xterm.js: https://github.com/servo/servo/issues/30822 (open, 2025-12-09).

HUD side (read 2026-09-29)
- scene.js:77 tries `webgl2` then `webgl`. hud.css uses `backdrop-filter` at l.60, 107, 479 (the .worktrees/issue-2 copy is identical). media.js:82 uses Canvas 2D.
- Not checked: whether the rest of the HUD JS (settings panel, WebSocket client) uses APIs Servo lacks; hud.css other features (container queries, :has, @property, `translate` property) against Servo.

## Test plan (only when a trigger above fires; bounded, Luke at the machine)

Stop at the first failing step and write down what broke. Do not build a host.
1. 15 min, servoshell only: download or build servoshell (prefer a release binary; if none exists for Windows, stop and record "build required: Rust plus VS"). Open the companion URL. Record pass or fail: xterm.js renders and accepts typing; WebSocket connects; settings panel works; scene.js renders on WebGL1 and with `dom_webgl2_enabled` style pref (exact pref name: check `servoshell --help`, unconfirmed); panels look right without backdrop-filter (screenshot beside Chromium).
2. 10 min, cost: Task Manager RSS and nvidia-smi GPU percent for servoshell versus Edge `--app` on the same page, idle 60 s. Record numbers only.
3. 15 min, transparency: set `shell.background-color.rgba` to 0 alpha in servoshell prefs and see whether the window is see-through on the MSI monitor. Pass: desktop visible through the page.
4. Decision gate: if steps 1 and 3 pass and step 2 shows at least 30% lower RSS, file a follow-up issue for a Rust libservo host spike (WindowRenderingContext on a WorkerW child HWND). Otherwise close #4 as no-go with the recorded failures.

Not covered: Servo's mouse and IME handling for text fields, update shipping story for a custom Rust binary, multi-monitor behavior, macOS. Left out to stay bounded.
