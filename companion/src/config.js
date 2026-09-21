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
    shell: 'C:\\Program Files\\Git\\bin\\bash.exe',
    args: ['--login', '-i'],
    cwd: os.homedir(),
    scrollback: 200000, // bytes of output replayed when the wallpaper reconnects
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
  return cfg;
}
