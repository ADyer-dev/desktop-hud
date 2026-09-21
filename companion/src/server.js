import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { WebSocketServer } from 'ws';
import { loadConfig, ROOT, DATA_DIR } from './config.js';
import { Terminals } from './terminals.js';
import { Helper } from './helper.js';
import { Notifications } from './notifications.js';
import { Calendar } from './calendar.js';
import { Store } from './store.js';

const LOG_FILE = path.join(DATA_DIR, 'companion.log');
function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  process.stdout.write(line);
  try { fs.appendFileSync(LOG_FILE, line); } catch { /* ignore */ }
}
process.on('uncaughtException', (e) => log(`uncaught: ${e.stack || e}`));
process.on('unhandledRejection', (e) => log(`unhandled: ${e?.stack || e}`));

const cfg = loadConfig();
const WALLPAPER_DIR = path.resolve(ROOT, '..', 'wallpaper');
const terms = new Terminals(cfg.terminal);
const helper = new Helper(log);
const notifs = new Notifications(cfg.notifications, log);
const calendar = new Calendar(cfg.calendar, log);
const store = new Store();
const clients = new Set();

// ---------------------------------------------------------------- security
// Anything that can reach this socket gets a shell, so: loopback only, Host
// must be loopback (blocks DNS rebinding), Origin must be the wallpaper
// (file://, which Chromium reports as "null"/"file://") or this dev server,
// and the shared token must match.
const LOCAL_HOSTS = new Set([`127.0.0.1:${cfg.port}`, `localhost:${cfg.port}`]);
const ALLOWED_ORIGINS = new Set(['null', 'file://', `http://127.0.0.1:${cfg.port}`, `http://localhost:${cfg.port}`]);
const tokenOk = (t) => {
  const a = Buffer.from(String(t || '')), b = Buffer.from(cfg.token);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

// ---------------------------------------------------------------- static dev server
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.woff2': 'font/woff2' };
const server = http.createServer((req, res) => {
  if (!LOCAL_HOSTS.has(req.headers.host)) { res.writeHead(403).end(); return; }
  let rel = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (rel === '/') rel = '/index.html';
  const file = path.resolve(WALLPAPER_DIR, '.' + rel);
  // config.js carries the token; it is only ever read from disk by WE.
  if (!file.startsWith(WALLPAPER_DIR + path.sep) || path.basename(file) === 'config.js') { res.writeHead(404).end(); return; }
  fs.readFile(file, (err, body) => {
    if (err) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(body);
  });
});

const wss = new WebSocketServer({
  server,
  maxPayload: 4 * 1024 * 1024,
  verifyClient: ({ req }) => {
    const origin = req.headers.origin ?? 'null';
    const ok = LOCAL_HOSTS.has(req.headers.host) && ALLOWED_ORIGINS.has(origin);
    if (!ok) log(`rejected ws: host=${req.headers.host} origin=${origin}`);
    return ok;
  },
});

const send = (ws, msg) => { if (ws.readyState === 1) ws.send(JSON.stringify(msg)); };
const broadcast = (msg) => { for (const ws of clients) send(ws, msg); };

function snapshot() {
  return {
    t: 'state',
    terms: terms.summary(),
    todos: store.data.todos,
    notes: store.data.notes,
    notifClearedAt: store.data.notifClearedAt,
    layout: store.data.layout,
    nowPlaying: helper.nowPlaying,
    art: helper.art,
    notifs: notifs.items,
    events: calendar.events,
    calendarConfigured: cfg.calendar.icsUrls.length > 0,
    desktopForeground: helper.desktopForeground,
  };
}

function updateCapture() {
  helper.setCapture([...clients].some((c) => c.hud.capture));
}

wss.on('connection', (ws) => {
  ws.hud = { authed: false, capture: false };
  const authTimer = setTimeout(() => ws.close(4001, 'auth timeout'), 5000);

  ws.on('message', async (raw) => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }

    if (!ws.hud.authed) {
      if (m.t === 'hello' && tokenOk(m.token)) {
        ws.hud.authed = true;
        clearTimeout(authTimer);
        clients.add(ws);
        send(ws, snapshot());
        for (const t of terms.list.values()) send(ws, { t: 'term.replay', id: t.id, data: t.buffer });
      } else {
        log('rejected ws: bad token');
        ws.close(4003, 'bad token');
      }
      return;
    }

    switch (m.t) {
      case 'term.create': {
        const t = terms.create(m);
        send(ws, { t: 'term.created', id: t.id, reqId: m.reqId });
        break;
      }
      case 'term.input': terms.write(m.id, m.data); break;
      case 'term.resize': terms.resize(m.id, m.cols, m.rows); break;
      case 'term.title': terms.setTitle(m.id, m.title); break;
      case 'term.kill': terms.kill(m.id); break;
      case 'capture': ws.hud.capture = !!m.on; updateCapture(); break;
      case 'media': helper.media(m.action); break;
      case 'media.seek': helper.seek(m.position); break;
      case 'clipboard.set': helper.setClipboard(m.text); break;
      case 'clipboard.get': send(ws, { t: 'clipboard', reqId: m.reqId, text: await helper.getClipboard() }); break;
      case 'store.set':
        if (store.set(m.key, m.value)) {
          for (const c of clients) if (c !== ws) send(c, { t: 'store', key: m.key, value: m.value });
        }
        break;
      case 'calendar.refresh': calendar.refresh(); break;
    }
  });

  ws.on('close', () => {
    clearTimeout(authTimer);
    clients.delete(ws);
    updateCapture();
  });
});

terms.on('data', (id, data) => broadcast({ t: 'term.data', id, data }));
terms.on('exit', (id) => broadcast({ t: 'term.exit', id }));
terms.on('changed', () => broadcast({ t: 'terms', terms: terms.summary() }));
helper.on('key', (k) => { for (const c of clients) if (c.hud.capture) send(c, { t: 'key', ...k }); });
helper.on('foreground', (desktop) => broadcast({ t: 'foreground', desktop }));
helper.on('media', (np) => broadcast({ t: 'nowplaying', ...np }));
helper.on('art', (data) => broadcast({ t: 'art', data }));
notifs.on('changed', (items) => broadcast({ t: 'notifs', items }));
calendar.on('changed', (events) => broadcast({ t: 'events', events }));

server.on('error', (e) => {
  log(e.code === 'EADDRINUSE' ? `port ${cfg.port} in use — is the companion already running?` : `server: ${e.message}`);
  process.exit(1);
});
server.listen(cfg.port, '127.0.0.1', () => {
  log(`desktop-hud companion on http://127.0.0.1:${cfg.port}`);
  fs.writeFileSync(path.join(DATA_DIR, 'companion.pid'), String(process.pid));
  helper.start();
  notifs.start();
  calendar.start();
});

function shutdown() {
  store.flush();
  helper.stop();
  terms.killAll();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
