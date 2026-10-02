import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DATA_DIR = path.join(ROOT, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

export const DEFAULTS = {
  port: 17865,
  token: '',
  terminal: {
    cwd: os.homedir(),  // install.ps1 sets this to the folder that contains desktop-hud
    scrollback: 200000, // bytes of output replayed when the wallpaper reconnects
    default: 'bash',
    profiles: {
      bash: { name: 'Bash', shell: 'C:\\Program Files\\Git\\bin\\bash.exe', args: ['--login', '-i'], env: { CHERE_INVOKING: '1' } },
      // Wraps (doesn't replace) the user's prompt so the tab title follows the current folder.
      powershell: {
        name: 'PowerShell', shell: 'powershell.exe',
        args: ['-NoLogo', '-NoExit', '-Command', '$__hudPrompt = $function:prompt; function global:prompt { $Host.UI.RawUI.WindowTitle = $PWD.Path; & $__hudPrompt }'],
      },
    },
  },
  calendar: {
    // Google Calendar: Settings → (your calendar) → "Secret address in iCal format"
    icsUrls: [],
    refreshMinutes: 10,
  },
  notifications: {
    enabled: true,
    pollSeconds: 4,
    max: 30,
    ignoreApps: [],
    // hours to keep a notification after its app withdraws it from windows (slack does this
    // the moment a message is read anywhere). 0 = mirror windows exactly.
    retainHours: 24,
  },
  github: {
    // fine-grained pat with "issues: read and write" on the repos you file into (or set
    // HUD_GITHUB_TOKEN instead). empty = the issues tab shows setup help.
    token: '',
    // "owner/repo" allowlist for the repo picker. empty = every repo the token can reach.
    repos: [],
    // labels added to every issue. the picker itself offers each repo's own labels.
    labels: [],
    // "owner/repo": one-line description. when the capture box is used with no repo picked,
    // the drafting model routes the note to one of these. empty = no routing, pick a repo first.
    repoHints: {},
    // folders scanned (3 levels deep) for local checkouts of those repos, matched by their origin
    // remote. a repo with a checkout gets its draft enriched from the code (llm.enrich); one
    // without is drafted from the note alone. default: the folder that holds desktop-hud.
    repoRoots: [path.resolve(ROOT, '..', '..')],
  },
  llm: {
    // local model that turns a one-line note into an issue draft (issues tab capture box).
    // install.ps1 downloads llama-server (runtime/llama) and the model (models/); false or a
    // missing file leaves the issues tab as the plain form.
    enabled: true,
    server: 'runtime/llama/llama-server.exe', // relative to companion/
    model: 'models/Qwen3.5-4B-Q4_K_M.gguf',    // relative to companion/
    port: 17866,
    sleepSeconds: 30, // idle seconds before llama-server unloads the model (frees vram, ~1.6 s to wake)
    gpuLayers: 99,     // 0 = cpu only (about 4 s per draft instead of 0.5 s)
    // prompt window. the model itself takes 262k; routing across 12 hinted repos with their live
    // label lists measured 1.4k tokens, plus the 500-token reply, so 4096 leaves room for ~30
    // repos. 8192 cost 130 mib of vram for nothing
    contextTokens: 4096,
    // decoding. the qwen3.5 model card's "instruct mode, general tasks" recipe is temperature 0.7,
    // top_p 0.8, top_k 20, min_p 0, presence_penalty 1.5; on the fixtures that recipe scored 23/30
    // exact against 25/30 for greedy (temperature 0), so temperature stays 0: a classification
    // task wants the argmax, and greedy is reproducible. the rest of the recipe is kept as given.
    // the presence penalty is the card's guard against endless repetition; it does not touch the
    // labels (measured identical) and only shapes the title and body text. seed: fixed integer for
    // reproducible drafts (the bench sets one), omit for a random seed per draft. (docs/research/)
    sampling: { temperature: 0, topP: 0.8, topK: 20, minP: 0, presencePenalty: 1.5, repeatPenalty: 1.0 },
    // staying out of the way (src/yield.js): llama-server runs at idle cpu priority with
    // ecoqos, low memory priority and idle gpu scheduling (helper/LowPri.exe), its threads
    // capped, and a draft waits up to gpuWaitSeconds for another program to release the gpu
    // (utilization at or above gpuBusyPct, or a full-screen app) before refusing. threads 0 =
    // llama-server's own default (all cores); gpuBusyPct 0 = never check
    yield: { lowPriority: true, threads: 8, gpuBusyPct: 70, gpuWaitSeconds: 10 },
    // second stage: explore the repo's local checkout (github.repoRoots) with read-only tools
    // and rewrite the draft body with where to look, the likely cause and an approach. runs
    // after the classifier's instant draft; the form is usable throughout. off, or no checkout
    // for the repo, leaves the short draft as it is.
    enrich: {
      enabled: true,
      // the exploring model. empty = the same server (and gguf) as `model` above, which is the
      // shipped setup: on the enrichment fixtures the 4B found the right file in 13 of 13
      // notes at 13 s median; Qwen3.5-9B tied it on grounding at 18 s and Qwen3-Coder-30B-A3B
      // with 36 of 48 expert layers in ram took 63 s for no better text (docs/research/). a
      // different gguf here starts a second llama-server on `port` with its own idle unload
      model: '',
      port: 17867,
      gpuLayers: 99,
      cpuMoeLayers: 0,    // moe models bigger than vram: expert weights of the first N layers in ram
      contextTokens: 32768, // prompt + repo map (up to ~6k tokens) + tool turns; enrich.js stops exploring at ~70% of it
      maxTurns: 8,          // tool-calling turns before the model must answer
      sampling: { temperature: 0, topP: 0.8, topK: 20, minP: 0, presencePenalty: 0, repeatPenalty: 1.0 },
    },
  },
  voice: {
    // push-to-talk voice notes into the issues capture box (issue #5, companion/src/voice.js).
    // hold the chord: the helper records the default microphone; release: a local whisper.cpp
    // whisper-server transcribes it and the text lands in the capture box. empty = off, the
    // default: nothing changes for keyboard users until a chord is set here.
    // modifiers ctrl / alt / shift plus one key: a-z, 0-9, f1-f24, space, pause, scrolllock,
    // insert, home, end, pageup, pagedown, backquote, numpad0-9. e.g. "ctrl+shift+space", "f13"
    chord: '',
    anywhere: false, // false = the chord only works while the desktop is foreground (like ctrl+`)
    maxSeconds: 60,  // a take stops recording after this long, even if the chord is still held
    // nothing is downloaded for this: place a whisper.cpp release's whisper-server.exe (cuda
    // build, with its dlls) and a ggml model yourself, see README "Voice notes"
    server: 'runtime/whisper/whisper-server.exe', // relative to companion/
    model: 'models/ggml-small.en.bin',            // relative to companion/
    port: 17868,
    idleSeconds: 300, // idle seconds before whisper-server is killed (vram back to games); 0 = keep it
    language: 'en',   // "auto" only with a multilingual model (not *.en)
    threads: 4,
    gpu: true,        // false = cpu only (small.en is still usable, a few seconds per note)
  },
  audio: {
    // audio-reactive feed (issue #3): true = the helper captures what the default OUTPUT device
    // plays (wasapi loopback, never the microphone), turns it into 16 band levels plus bass, mid,
    // treble, level and beat, and streams ~30 frames/s to the wallpaper (HUD.audio). no audio is
    // stored anywhere; only the numbers leave the helper. off by default.
    loopback: false,
  },
  airhub: {
    // pulse panel (issue #6, src/pulse.js) and waiting-on-you panel (issue #10, src/decide.js):
    // the airhub server whose /api/pulse/stream feeds the spend, limits and health widget and
    // whose /api/decisions feeds the open decisions. loopback reads need no login. http or https only
    url: 'http://127.0.0.1:8790',
  },
  desktopHost: {
    // desktop layer host (issue #1): HudHost.exe shows the HUD at the back of the desktop on one
    // monitor, over the normal windows wallpaper and under every app window, without wallpaper
    // engine. off by default: wallpaper engine stays the host. monitor: "primary", "secondary"
    // (the single non-primary monitor) or a monitor's friendly name as windows shows it in
    // settings, e.g. "MSI MP165 E6". a missing monitor falls back to the primary
    enabled: false,
    monitor: 'secondary',
  },
  backgrounds: {
    // background shuffle (issue #8): a folder of .jpg/.jpeg/.png/.webp pictures the HUD shows in
    // turn behind its panels. this is the desktop mode default for the settings panel's
    // "Background folder"; a folder typed there wins. absolute path, e.g.
    // "C:/Users/you/Pictures/backgrounds". empty = no shuffle unless the panel sets a folder
    folder: '',
  },
};

function merge(base, over) {
  const out = { ...base };
  for (const [k, v] of Object.entries(over || {})) {
    out[k] = v && typeof v === 'object' && !Array.isArray(v) ? merge(base[k] || {}, v) : v;
  }
  return out;
}

/**
 * Checks the desktopHost config block before the companion starts HudHost.exe.
 *
 * @param {unknown} dh - cfg.desktopHost after the merge with DEFAULTS
 * @returns {string[]} one actionable message per problem; empty when the block is valid
 * @example
 * const problems = validateDesktopHost(cfg.desktopHost);
 * if (problems.length) log(`desktop host off: ${problems.join('; ')}`);
 */
export function validateDesktopHost(dh) {
  if (!dh || typeof dh !== 'object' || Array.isArray(dh)) {
    return ['desktopHost must be an object like { "enabled": true, "monitor": "secondary" } in companion/config.json'];
  }
  const problems = [];
  if (typeof dh.enabled !== 'boolean') {
    problems.push(`desktopHost.enabled must be true or false in companion/config.json (got ${JSON.stringify(dh.enabled)})`);
  }
  if (typeof dh.monitor !== 'string' || !dh.monitor.trim()) {
    problems.push(`desktopHost.monitor must be "primary", "secondary" or a monitor name as Windows shows it (got ${JSON.stringify(dh.monitor)})`);
  }
  return problems;
}

export function loadConfig() {
  const file = path.join(ROOT, 'config.json');
  let user = {};
  if (fs.existsSync(file)) user = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
  const cfg = merge(DEFAULTS, user);
  if (!cfg.token) throw new Error('config.json has no token — run install.ps1 first');
  // v1 configs had a single terminal.shell/args: treat that as the bash profile.
  if (cfg.terminal.shell) {
    cfg.terminal.profiles.bash = { ...cfg.terminal.profiles.bash, shell: cfg.terminal.shell, args: cfg.terminal.args || [] };
  }
  return cfg;
}
