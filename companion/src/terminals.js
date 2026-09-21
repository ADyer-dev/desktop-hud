import pty from '@lydell/node-pty';
import { EventEmitter } from 'node:events';

// Terminals live in the companion, not the wallpaper, so they survive
// wallpaper reloads, monitor sleep, and switching wallpapers back and forth.
export class Terminals extends EventEmitter {
  constructor(cfg) {
    super();
    this.cfg = cfg;
    this.list = new Map();
    this.nextId = 1;
  }

  create({ cols = 100, rows = 30 } = {}) {
    const id = String(this.nextId++);
    const proc = pty.spawn(this.cfg.shell, this.cfg.args, {
      name: 'xterm-256color',
      cols, rows,
      cwd: this.cfg.cwd,
      env: { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor', CHERE_INVOKING: '1' },
    });
    const term = { id, proc, buffer: '', title: 'bash' };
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

  kill(id) { this.list.get(id)?.proc.kill(); }

  summary() {
    return [...this.list.values()].map((t) => ({ id: t.id, title: t.title }));
  }

  killAll() { for (const t of this.list.values()) t.proc.kill(); }
}
