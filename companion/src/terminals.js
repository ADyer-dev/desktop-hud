import pty from '@lydell/node-pty';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';

// claude code stamps CLAUDECODE / CLAUDE_CODE_* on every process it spawns so a
// nested `claude` knows it is a child (transcript saving off, not resumable).
// if the companion was (re)started from inside a claude session those markers
// leak into every hud shell and every claude launched there is mislabeled.
// strip them so hud shells are clean no matter who started the companion.
const CLAUDE_MARKER = /^(CLAUDECODE|CLAUDE_CODE_)/i;

// windows freezes PATH at process launch. the companion runs for days from the
// startup shortcut, so anything installed later (a python today) stays invisible
// to its terminals until the whole widget restarts. re-read machine + user PATH
// from the registry per spawn, the same order a fresh explorer launch uses.
// returns null on non-windows or when reg.exe fails, and the caller keeps the
// inherited PATH so a registry hiccup never breaks terminal creation.
const REG_MACHINE = 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment';
const REG_USER = 'HKCU\\Environment';
function envGet(env, key) {
  const k = Object.keys(env).find((x) => x.toLowerCase() === key.toLowerCase());
  return k === undefined ? undefined : env[k];
}
function regPath(hive) {
  const out = execFileSync('reg.exe', ['query', hive, '/v', 'Path'], { encoding: 'utf8', windowsHide: true, timeout: 3000 });
  const m = out.match(/^\s*Path\s+REG_(?:EXPAND_)?SZ\s+(.*)$/im);
  // REG_EXPAND_SZ values reference %SystemRoot% and friends; expand from our env
  return m ? m[1].trim().replace(/%([^%]+)%/g, (whole, k) => envGet(process.env, k) ?? whole) : '';
}
export function freshPath() {
  if (process.platform !== 'win32') return null;
  try {
    return [regPath(REG_MACHINE), regPath(REG_USER)].filter(Boolean).join(';');
  } catch {
    return null;
  }
}

// environment for anything the companion launches on the user's behalf:
// inherited env minus claude markers, with PATH refreshed from the registry.
// the existing PATH key is reused (windows env is case-insensitive but node-pty
// would happily emit both "Path" and "PATH" into the env block).
export function cleanEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!CLAUDE_MARKER.test(k)) env[k] = v;
  const fresh = freshPath();
  if (fresh) env[Object.keys(env).find((x) => x.toLowerCase() === 'path') || 'Path'] = fresh;
  return env;
}

// Terminals live in the companion, not the wallpaper, so they survive
// wallpaper reloads, monitor sleep, and switching wallpapers back and forth.
// A session can also be "popped out" into its own window (an attach client,
// see attach.js); the PTY itself never moves, so nothing restarts.
export class Terminals extends EventEmitter {
  constructor(cfg) {
    super();
    this.cfg = cfg;
    this.list = new Map();
    this.nextId = 1;
  }

  create({ cols = 100, rows = 30, profile, cwd } = {}) {
    const key = this.cfg.profiles[profile] ? profile : this.cfg.default;
    const p = this.cfg.profiles[key];
    const dir = cwd && fs.existsSync(cwd) ? cwd : this.cfg.cwd;
    const id = String(this.nextId++);
    const proc = pty.spawn(p.shell, p.args || [], {
      name: 'xterm-256color',
      cols, rows,
      cwd: dir,
      env: { ...cleanEnv(), TERM: 'xterm-256color', COLORTERM: 'truecolor', ...(p.env || {}) },
    });
    const term = { id, proc, profile: key, buffer: '', title: p.name, popped: false };
    proc.onData((data) => {
      term.buffer += data;
      if (term.buffer.length > this.cfg.scrollback) {
        term.buffer = term.buffer.slice(-this.cfg.scrollback);
      }
      this.emit('data', id, data);
    });
    proc.onExit(() => {
      this.list.delete(id);
      this.emit('exit', id);
    });
    this.list.set(id, term);
    this.emit('changed');
    return term;
  }

  write(id, data) { this.list.get(id)?.proc.write(data); }

  resize(id, cols, rows) {
    const t = this.list.get(id);
    if (t && cols > 1 && rows > 1) {
      try { t.proc.resize(Math.floor(cols), Math.floor(rows)); } catch { /* exited */ }
    }
  }

  setTitle(id, title) {
    const t = this.list.get(id);
    if (t && title && t.title !== title) { t.title = title.slice(0, 60); this.emit('changed'); }
  }

  setPopped(id, popped) {
    const t = this.list.get(id);
    if (t && t.popped !== popped) { t.popped = popped; this.emit('changed'); }
  }

  kill(id) { this.list.get(id)?.proc.kill(); }

  summary() {
    return [...this.list.values()].map((t) => ({ id: t.id, title: t.title, profile: t.profile, popped: t.popped }));
  }

  killAll() { for (const t of this.list.values()) t.proc.kill(); }
}
