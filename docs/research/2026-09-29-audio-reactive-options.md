# Audio-reactive wallpaper distorter: options (issue #3)

Date: 2026-09-29. Scope: capture PC playback output, derive bands and beat, draw chromatic aberration (CA) over the user's own wallpaper, Windows 11 first, macOS second.
Nothing installed or run; the repo was read-only. Web pages fetched 2026-09-29; each source shows its own date where it has one. "Estimate" = my arithmetic, not measured. "Unconfirmed" = not verified.

## Recommendation

Add a loopback capture loop to the existing `companion/helper/HudHelper.cs` (Option A), do the FFT and beat detection in C# inside the helper, and push only a few dozen floats per frame to the page over the existing helper -> companion -> WebSocket path. The page draws the wallpaper as a WebGL2 texture and applies CA to chosen regions, rendering only when audio frames arrive.
- HudHelper already has hand-written WASAPI COM interop with the exact interfaces needed (HudHelper.cs:331-380: IMMDeviceEnumerator, IAudioClient, IAudioCaptureClient, GetService, Initialize, `Record()` at ~l.410-450) and builds with the in-box `csc.exe`. Loopback is a two-line delta from that code (source: Microsoft Learn, updated 2025-04-16): dataFlow eCapture(1) -> eRender(0), StreamFlags gets `AUDCLNT_STREAMFLAGS_LOOPBACK` (0x00020000). No NAudio, no admin, no new dependency.
- Privacy is structural: loopback opens the render endpoint, not the microphone. Audio stays in a ring buffer in the helper process; only band magnitudes leave it; nothing touches disk (the voice-note path writes wavs, the loopback path must not share its `pcm` MemoryStream/wav code).
- The scene already has the consumer side: `HUD.audio = {bass, bassAvg, beat, treble, level, bands[64]}` (scene.js:13), a CA shader path (scene.js:46, 154-155), and a bass-spike beat rule (scene.js:217-224). Wallpaper Engine's `wallpaperRegisterAudioListener` (scene.js:186-197) is the only WE dependency; the helper feed replaces it and also helps issue #1's WE removal.
Main risks: (1) loopback delivers no packets while nothing plays, so silence must be inferred from a timeout; (2) default output device switches need a re-init; (3) mapping the Windows wallpaper (fit mode, slideshow, per monitor) onto a texture is the least-verified part (see Wallpaper source).

## Ranked options

### 1. HudHelper C# raw-COM WASAPI loopback + native FFT (recommended)
- Capture: shared-mode loopback on the default render endpoint (eConsole), format = the engine mix format from `GetMixFormat` (48 kHz float stereo typical), poll or event-driven (event-driven loopback is supported on Windows 10 1703+, MS Learn 2025-04-16). Downmix to mono, feed a 1024-sample Hann-windowed FFT every 512 samples (~94 analysis frames/s at 48 kHz), average to a rendered frame rate of 30 Hz.
- Silence: MS Learn and NAudio docs agree no packets arrive when nothing plays ("DataAvailable won't fire", NAudio WasapiLoopbackCapture.md). Treat "no packet for 250 ms" or the SILENT buffer flag as level 0; after 2 s emit `{"t":"audio","active":false}` once and drop the poll to 100 ms. DRM-protected streams may come back silent (MS Learn, DRM paragraph; effect on modern players unconfirmed).
- Device change: re-check the default render endpoint id every 2 s (or register IMMNotificationClient) and re-init. Lively users hit exactly this failure: "audio visualising wallpapers stop working after switching audio devices" (https://github.com/rocksdanister/lively/issues/1194, undated fetch).
- Pros: zero new deps, no Node native modules, runs on the MTA thread pattern the file already uses (l.105), sub-frame latency. Cons: more C# in an already long file (split into a new `AudioLoopback.cs` compiled in the same csc call; install.ps1 change unconfirmed); Windows only.
- Latency (estimate): engine period ~10 ms + 21 ms FFT window + poll 10-20 ms + stdout/WebSocket hop ~2-5 ms = ~45-60 ms end to end, fine for a visual effect (no sync source to compare against; WE itself has no published figure).

### 2. Node-side native loopback module (naudiodon-loopback or similar)
- How: PortAudio bindings with a loopback device (https://github.com/Axiver/naudiodon-loopback; also naudiodon2, https://github.com/sammirata/naudiodon2, and `application-loopback` for per-process capture, https://github.com/WerdoxDev/application-loopback; all seen in search results, none read in depth). FFT in JS (`fft.js` style, ~0.1 ms per 1024 frame, estimate).
- Pros: capture next to the WebSocket, no helper change. Cons: native addon must match Node 20 ABI or build with node-gyp (needs a C++ toolchain; prebuilt coverage unconfirmed), extra dependency to keep alive, PortAudio device enumeration quirks, and the helper already solves this in-repo. Per-process loopback is not needed; a NAudio-linked issue reports it returning digital silence on Windows 11 build 26200 (https://github.com/lybym/MeetCap/issues/38, title seen only, unverified), which is this machine's build, so avoid the process-loopback API and use plain device loopback.

### 3. Browser route: getDisplayMedia audio + Web Audio AnalyserNode in the WebView2/page
- Pros: FFT is free (AnalyserNode: power-of-two fftSize 32-32768, `getByteFrequencyData`, `smoothingTimeConstant`; MDN, https://developer.mozilla.org/en-US/docs/Web/API/AnalyserNode).
- Cons, disqualifying for an always-on wallpaper: `getDisplayMedia` needs transient user activation and its permission "cannot be persisted ... the user must be prompted every time" (MDN, https://developer.mozilla.org/en-US/docs/Web/API/MediaDevices/getDisplayMedia); the returned stream may have no audio track at all; Chrome's screen-sharing doc (last updated 2022-09-29) says audio is offered for tabs and windows "but not alongside screens", which conflicts with my recollection that Chromium on Windows offers a system-audio checkbox for whole-screen shares (unconfirmed either way here). A WebView2 host could try to auto-answer `PermissionRequested`, but whether that covers getDisplayMedia is unconfirmed (https://github.com/MicrosoftEdge/WebView2Feedback/issues/4740 reports `Handled=true` doing nothing in some cases). Also the page under WorkerW has no user gesture to give. Use it only as a manual demo, not the product.

## Bands, beat and smoothing (cheap defaults)

- FFT 1024 at 48 kHz: 46.9 Hz per bin, 21 ms window; enough for kick detection (bass 40-150 Hz = bins 1-3, coarse) . If bass feels mushy, use 2048 (23 Hz/bin, 43 ms window); cost still negligible. FFT cost (estimate): ~5 N log2 N = ~51k flops x 94/s = ~5 MFLOP/s, well under 0.5% of one core.
- Bands: 16 log-spaced bands 30 Hz to 16 kHz, plus derived `bass` (<150 Hz), `mid`, `treble` (>4 kHz), magnitude in dB clamped to a floor (-70 dB) and normalized 0..1, matching what scene.js expects (bands[64] can be filled by interpolation; scene.js consumes bass/beat/treble mainly, scene.js:135-156).
- Smoothing: asymmetric envelope, fast attack (coefficient ~0.6-0.9 per frame), slow release (~0.05-0.15), so bars jump on hits and fall gently. AnalyserNode's built-in `smoothingTimeConstant` is a symmetric blend; it is not what we want for punchy CA.
- Beat/onset: spectral flux (sum of positive frame-to-frame changes in log magnitude) against an adaptive threshold (moving mean over ~1 s x 1.3-1.5) with a 100-150 ms refractory period. The existing scene.js rule (bass over its ~1 s average by 25%+, l.217-224) is already a simple version and can stay as the fallback. Onset-detection background is from the literature (Bello et al. 2005, tutorial on onset detection); not fetched here.
- Push cadence: 30 Hz, 16 bands + bass/mid/treble/beat/level as JSON, ~250 bytes per message, ~7 KB/s (estimate). Use a compact `{"t":"audio","b":[...],"beat":0.0,"lvl":0.0}`.

## Rendering CA over the wallpaper (WebGL2)

- Host reality (issue #1 recommendation): the WebView2 page sits in the WorkerW layer, so it hides the real wallpaper and must draw the wallpaper itself. Draw = one full-screen triangle/quad, texture = wallpaper image. Pixels outside the configured regions are a single texture fetch (identical to the picture); pixels inside sample R, G, B at offsets along the direction from a region center, offset = strength x envelope(bands) x mask(region). Three fetches only inside regions.
- Regions: circles or rects in normalized coordinates in the config, soft-edged with smoothstep so there is no visible seam. Config shape (sketch): `effects: { chromaticAberration: { enabled, strength, bandLow, bandHigh, regions:[{x,y,r,feather}] } }`; the effect list is a map keyed by effect id, so new effects (wave, blur) add a key and a shader chunk without schema change.
- Frame policy: render only when a new audio frame arrives (event-driven, 30 Hz max) instead of a free-running requestAnimationFrame; when `active:false` arrives, draw the static texture once and stop. This gives ~zero cost when nothing plays. If a rAF loop is preferred, cap with a `now - last < 33 ms` skip.
- Pausing on full-screen apps: reuse the companion's existing full-screen detection (README l.319-321) to send `active:false`-equivalent `suspend`. WebView2 `TrySuspend` (pauses timers and animations, minimizes renderer CPU) only works when the controller's `IsVisible` is false and is best-effort (MS Learn ICoreWebView2_3 / TrySuspendAsync docs, via search summary); whether it applies to a WorkerW-parented view is unconfirmed, so our own event-driven stop is the primary lever.
- Existing reference: scene.js already implements CA plus a pulse as a fragment shader on the Dark Girl scene (scene.js:46-59, 154-156). Copy its uniform names and glitch scaling so the two features feel identical.

### Wallpaper source (least verified)
- Current wallpaper path per monitor: `IDesktopWallpaper::GetWallpaper(monitorId)` and `GetPosition` (fill/fit/stretch/tile/center/span) in C# COM, or `SystemParametersInfo(SPI_GETDESKWALLPAPER)` (primary only). Slideshow changes: unconfirmed whether a change event exists; fallback is polling `GetWallpaper` every 5 s and watching `%APPDATA%\Microsoft\Windows\Themes\TranscodedWallpaper` (unconfirmed). The companion serves the file to the page over the loopback URL with the existing token. Not researched in depth; flag as PoC step 3.

## GPU/CPU budget (estimates, to be measured)

Assumptions: 1920x1080 target (MSI MP165 E6) at 30 fps; wallpaper texture uploaded once.
- Shader: 1920x1080x30 = 62 M pixels/s; worst case 3 fetches = ~187 M texel fetches/s. That is a small fraction of an RTX laptop GPU's texture rate; expect low single-digit percent GPU, most of it compositor and WebView2 GPU-process overhead rather than the shader. Silent = ~0%.
- CPU: capture + FFT + JSON + WebSocket = ~0.3-1% of one core; page JS trivial.
- LLM contention: a 30 fps sub-millisecond shader steals short time slices. Measure decode tokens/s with and without the effect (PoC step 5). Lever with no admin: assign the WebView2 host exe to the iGPU via Windows Graphics settings (per-app preference is a user setting; whether the Legion 16IAX10H has a usable iGPU in its current MUX mode is unconfirmed). 20 fps cap as a second lever.
- Existing safety: the repo already checks whether a full-screen app owns the display (README l.319); the effect must share that signal.

## macOS equivalent

1. Core Audio process taps (`CATapDescription`, `AudioHardwareCreateProcessTap` on macOS 14.2+; recommended). Needs only the System Audio Recording permission (`NSAudioCaptureUsageDescription`), not Screen Recording; reference sample AudioCap (https://github.com/insidegui/AudioCap, "recording system audio on macOS 14.4+") and a 2026-04-25 write-up (https://dgrlabs.co/blog/2026-04-25-capturing-system-audio-on-macos-in-2026.html). Apple's page is https://developer.apple.com/documentation/CoreAudio/capturing-system-audio-with-core-audio-taps (its fetched summary wrongly claimed screen recording is needed; the search snippets and the plist key say otherwise; treat as mostly confirmed). Caveat: TCC denial is silent (APIs return noErr but data is silence). The Mac is Intel Tahoe 26, so taps are available.
2. ScreenCaptureKit audio (`SCStreamConfiguration.capturesAudio = true`, macOS 13+; WWDC22 session 10155, https://developer.apple.com/videos/play/wwdc2022/10155/). Works, but rides on the Screen Recording permission and a screen stream; heavier than taps for an audio-only need.
3. BlackHole virtual driver (https://github.com/ExistentialAudio/BlackHole): installer needs admin and a reboot, GPL-3.0, needs a Multi-Output Device that can be buggy and removes volume control. Last resort.
Plan: a small Swift CLI (or the same helper contract) that prints the same `{"t":"audio",...}` JSON lines, run by the Mac companion. The WebGL page code is shared.

## Evidence index

Repo (read 2026-09-29): HudHelper.cs l.105, 331-380, ~410-450; scene.js l.13, 46-59, 135-156, 186-224; wallpaper/project.json l.10 (`supportsaudioprocessing`); README l.16-25, 319-321. Issue #3 has no comments; body demands: default output only, never the microphone, off by default, single hand-editable config plus HUD GUI, effects extensible, needs #1's host first.
Web:
- WASAPI loopback: https://learn.microsoft.com/en-us/windows/win32/coreaudio/loopback-recording (updated 2025-04-16)
- NAudio loopback silence behavior: https://github.com/naudio/NAudio/blob/main/Docs/WasapiLoopbackCapture.md (undated)
- Lively audio API (128 values, 64 per channel, `livelyAudioListener`), search summary only: https://github.com/rocksdanister/lively/issues/3162 ; device-switch bug https://github.com/rocksdanister/lively/issues/1194
- getDisplayMedia: MDN link above (fetched 2026-09-29); Chrome: https://developer.chrome.com/docs/web-platform/screen-sharing-controls (2022-09-29)
- WebView2 suspend: https://learn.microsoft.com/en-us/dotnet/api/microsoft.web.webview2.core.corewebview2.trysuspendasync (page 404 on direct fetch; content via search summary)
- macOS: links in the macOS section.
Not checked: Windows privacy indicator behavior for loopback, IDesktopWallpaper slideshow events, Chromium whole-screen system audio on Windows, measured GPU numbers, install.ps1 csc invocation for a second source file.

## Bounded proof-of-concept plan

Stop and report at the first failing step; do not build ahead. Prerequisite for the real feature is issue #1's host; steps 1-4 run in a plain browser window first, so they do not wait for it.
1. Helper loopback (tests first): add `audio on|off` stdin command and an `AudioLoopback` class; unit-test the pure parts (FFT, band mapping, envelope, flux) in a csc console test. Pass: 440 Hz sine gives the peak band within one bin; silence input gives level 0; a test asserts the endpoint dataFlow is eRender.
2. Live check: play music, run for 60 s, print bands to the helper log (no file of audio, only numbers). Pass: bands track the music; CPU of the helper under 1% in Task Manager; pause playback and confirm `active:false` within 2.5 s; switch output device and confirm recovery within 4 s.
3. Feed: companion relays `audio` messages over WebSocket into `HUD.audio` behind a `hudAudioSource` switch (WE listener stays as fallback). Pass: the existing Dark Girl CA reacts with WE closed.
4. Distorter prototype: a standalone page with the wallpaper texture (path from `IDesktopWallpaper` via helper), 2 circular regions, CA driven by bass envelope, 30 fps event-driven render. Pass: visible split on kicks, regions only, no seam.
5. Cost: measure with `nvidia-smi` and Task Manager, playing versus silent versus LLM loaded, at 30 and 20 fps, and record LLM tokens/s delta. Budget to beat: under 3% GPU while playing, ~0% silent, under 2% decode slowdown (targets are my estimates, adjust after measuring).
6. Config: one `effects` JSON file plus off-by-default switch; GUI and multiple effects after the PoC passes.
