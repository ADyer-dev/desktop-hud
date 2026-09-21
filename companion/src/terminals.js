import pty from '@lydell/node-pty';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';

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
      env: { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor', ...(p.env || {}) },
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
