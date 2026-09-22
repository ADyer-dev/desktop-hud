import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DATA_DIR = path.join(ROOT, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const DEFAULTS = {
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
  },
  llm: {
    // local model that turns a one-line note into an issue draft (issues tab capture box).
    // install.ps1 downloads llama-server (runtime/llama) and the model (models/); false or a
    // missing file leaves the issues tab as the plain form.
    enabled: true,
    server: 'runtime/llama/llama-server.exe', // relative to companion/
    model: 'models/Qwen3.5-4B-Q4_K_M.gguf',    // relative to companion/
    port: 17866,
    sleepSeconds: 300, // idle seconds before llama-server unloads the model (frees vram, ~1.6 s to wake)
    gpuLayers: 99,     // 0 = cpu only (about 4 s per draft instead of 0.5 s)
    contextTokens: 4096,
  },
};

function merge(base, over) {
  const out = { ...base };
  for (const [k, v] of Object.entries(over || {})) {
    out[k] = v && typeof v === 'object' && !Array.isArray(v) ? merge(base[k] || {}, v) : v;
  }
  return out;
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
