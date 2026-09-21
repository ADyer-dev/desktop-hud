// Attach client: shows one companion terminal session in a normal console /
// Windows Terminal window. Used for "pop out" and by the HUD Bash / HUD
// PowerShell launchers. Closing the window returns the session to the widget;
// `exit` in the shell ends it.
//
//   node src/attach.js <sessionId>
//   node src/attach.js --new bash|powershell [--cwd <dir>]
//
// The window title is tagged "[hud:<id>]" so the helper can recognise the
// window when it's dropped onto the wallpaper's terminal widget.
import fs from 'node:fs';
import path from 'node:path';
import WebSocket from 'ws';
import { ROOT } from './config.js';

const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8').replace(/^﻿/, ''));
const args = process.argv.slice(2);
const flag = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const newProfile = flag('--new');
let id = newProfile ? null : args[0];

const out = process.stdout;
const size = () => ({ cols: out.columns || 120, rows: out.rows || 30 });
const tag = (title) => `\x1b]0;${title} [hud:${id}]\x07`;
// Keep our marker on every title the shell sets (OSC 0/2).
const retitle = (data) => data.replace(/\x1b\][02];([^\x07\x1b]*)(\x07|\x1b\\)/g, (_, t) => tag(t));

const ws = new WebSocket(`ws://127.0.0.1:${cfg.port || 17865}`);
ws.on('open', () => ws.send(JSON.stringify({ t: 'hello', token: cfg.token, role: 'attach' })));
ws.on('error', (e) => { out.write(`\r\nDesktop HUD companion not reachable (${e.message}).\r\n`); setTimeout(() => process.exit(1), 4000); });
ws.on('close', () => process.exit(0));

function attach() {
  out.write(tag(newProfile ? (newProfile === 'powershell' ? 'PowerShell' : 'Bash') : 'HUD'));
  ws.send(JSON.stringify({ t: 'term.attach', id, ...size() }));
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  process.stdin.on('data', (d) => ws.send(JSON.stringify({ t: 'term.input', id, data: d.toString('utf8') })));
  out.on('resize', () => ws.send(JSON.stringify({ t: 'term.resize', id, ...size() })));
}

ws.on('message', (raw) => {
  const m = JSON.parse(raw);
  if (m.t === 'state') {
    if (newProfile) ws.send(JSON.stringify({ t: 'term.create', profile: newProfile, cwd: flag('--cwd'), popped: true, reqId: 1, ...size() }));
    else if (!m.terms.some((t) => t.id === id)) { out.write(`Session ${id} no longer exists.\r\n`); setTimeout(() => process.exit(1), 2000); }
    else attach();
  } else if (m.t === 'term.created' && m.reqId === 1 && !id) {
    id = m.id;
    attach();
  } else if (m.id !== id) {
    // other sessions' traffic
  } else if (m.t === 'term.replay' || m.t === 'term.data') {
    out.write(retitle(m.data));
  } else if (m.t === 'term.exit') {
    process.exit(0);
  } else if (m.t === 'term.docked') {
    process.exit(0); // pulled back into the widget: close this window
  }
});
