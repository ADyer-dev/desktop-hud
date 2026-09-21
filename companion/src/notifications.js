import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { EventEmitter } from 'node:events';

// Windows keeps every toast in a SQLite DB. Explorer holds it open, so we copy
// the db + WAL to a temp dir and read the copy. (The official
// UserNotificationListener API needs a packaged app identity.)
const SRC = path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'Windows', 'Notifications');
const TMP = path.join(os.tmpdir(), 'desktop-hud-wpn');
const FILES = ['wpndatabase.db', 'wpndatabase.db-wal', 'wpndatabase.db-shm'];

const QUERY = `
  SELECT n.Id AS id, h.PrimaryId AS app, n.Payload AS payload,
         (n.ArrivalTime / 10000 - 11644473600000) AS time
  FROM Notification n JOIN NotificationHandler h ON h.RecordId = n.HandlerId
  WHERE n.Type = 'toast'
  ORDER BY n.ArrivalTime DESC LIMIT ?`;

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decode = (s) => s.replace(/&(#x?[0-9a-f]+|\w+);/gi, (m, e) => {
  if (e[0] === '#') return String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
  return ENTITIES[e] ?? m;
});

const KNOWN_APPS = {
  securitycenter: 'Windows Security', nvapp: 'NVIDIA', slackdesktop: 'Slack', 'signal-desktop': 'Signal',
  windowsterminal: 'Terminal', explorer: 'File Explorer', msedge: 'Edge', outlook: 'Outlook', teams: 'Teams',
};

function appName(primaryId) {
  const raw = rawAppName(primaryId);
  const known = KNOWN_APPS[raw.toLowerCase()];
  if (known) return known;
  const clean = raw.replace(/[-_]?desktop$/i, '') || raw;
  return clean.charAt(0).toUpperCase() + clean.slice(1);
}

function rawAppName(primaryId) {
  // AUMIDs look like "Microsoft.WindowsTerminal_8wekyb3d8bbwe!App",
  // "com.squirrel.Discord.Discord", or "{GUID}\\Something\\app.exe".
  let s = String(primaryId).split('!')[0];
  s = s.split(/[\\/]/).pop();
  s = s.replace(/\.exe$/i, '').replace(/_[a-z0-9]{13}$/i, '');
  const parts = s.split('.').filter((p) => !/^(com|microsoft|windows|squirrel|app)$/i.test(p));
  return parts.pop() || s;
}

function parsePayload(buf) {
  const xml = Buffer.from(buf).toString('utf8');
  const texts = [...xml.matchAll(/<text\b[^>]*>([\s\S]*?)<\/text>/gi)]
    .map((m) => decode(m[1].replace(/<[^>]+>/g, '')).trim())
    .filter(Boolean);
  return { title: texts[0] || '', body: texts.slice(1).join('\n') };
}

export class Notifications extends EventEmitter {
  constructor(cfg, log) {
    super();
    this.cfg = cfg;
    this.log = log;
    this.items = [];
    this.lastStamp = '';
    this.timer = null;
  }

  start() {
    if (!this.cfg.enabled) return;
    fs.mkdirSync(TMP, { recursive: true });
    const tick = () => { try { this.poll(); } catch (e) { this.log(`notifications: ${e.message}`); } };
    tick();
    this.timer = setInterval(tick, this.cfg.pollSeconds * 1000);
  }

  poll() {
    const stamp = FILES.map((f) => {
      try { const s = fs.statSync(path.join(SRC, f)); return `${s.mtimeMs}:${s.size}`; } catch { return '-'; }
    }).join('|');
    if (stamp === this.lastStamp) return;
    this.lastStamp = stamp;

    for (const f of FILES) {
      const dst = path.join(TMP, f);
      try { fs.copyFileSync(path.join(SRC, f), dst); } catch { fs.rmSync(dst, { force: true }); }
    }
    const db = new DatabaseSync(path.join(TMP, FILES[0]), { readOnly: true });
    try {
      const ignore = new Set(this.cfg.ignoreApps.map((a) => a.toLowerCase()));
      this.items = db.prepare(QUERY).all(this.cfg.max * 2)
        .map((r) => ({ id: String(r.id), app: appName(r.app), time: Number(r.time), ...parsePayload(r.payload) }))
        .filter((n) => (n.title || n.body) && !ignore.has(n.app.toLowerCase()))
        .slice(0, this.cfg.max);
    } finally {
      db.close();
    }
    this.emit('changed', this.items);
  }

  stop() { clearInterval(this.timer); }
}
