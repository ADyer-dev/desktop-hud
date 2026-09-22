import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { EventEmitter } from 'node:events';
import { execFile, spawn } from 'node:child_process';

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

// schemes that could run or browse local content rather than hand off to an app
const BLOCKED_SCHEMES = new Set(['file', 'shell', 'javascript', 'vbscript', 'data', 'search', 'search-ms', 'ms-msdt', 'ms-officecmd', 'res', 'about']);

// the toast's own deep link, when it has one: <toast activationType="protocol" launch="slack://…">.
// this is exactly what windows would open if the toast itself were clicked. toasts that activate
// through the app's com server instead (no protocol) return '' and fall back to opening the app.
// discord is the notable one (issue #32): its toast xml is title, body and an avatar with no
// launch attribute at all, and a click reaches discord through electron's in-process toast
// activator with empty arguments. the toast-to-channel map lives only inside discord's own
// process, so nothing windows stores can name the channel or message; bringing discord up is
// all that can be done from outside, and the widget says so in the row's tooltip (deep: false).
function protocolLaunch(buf) {
  const tag = /<toast\b[^>]*>/i.exec(Buffer.from(buf).toString('utf8'))?.[0] || '';
  if (!/\bactivationType\s*=\s*"protocol"/i.test(tag)) return '';
  const uri = decode(/\blaunch\s*=\s*"([^"]*)"/i.exec(tag)?.[1] || '').trim();
  const scheme = /^([a-z][a-z0-9+.-]{1,40}):/i.exec(uri)?.[1].toLowerCase();
  // eslint-disable-next-line no-control-regex
  if (!scheme || BLOCKED_SCHEMES.has(scheme) || uri.length > 2000 || /[\x00-\x20"<>|^`]/.test(uri)) return '';
  return uri;
}

export class Notifications extends EventEmitter {
  constructor(cfg, log) {
    super();
    this.cfg = cfg;
    this.log = log;
    this.items = [];
    this.lastStamp = '';
    this.timer = null;
    // everything seen recently: id -> { item, aumid, launch }. a log, not a mirror of the db:
    // slack (and others) withdraw a toast from windows as soon as the message is read on any
    // device, which used to make it vanish from the widget within moments. aumid/launch stay
    // here and are never sent to the wallpaper. memory only, so withdrawn text is not written
    // back to disk; a companion restart starts again from what windows still has.
    this.seen = new Map();
    this.launchable = null;    // set of app ids the start menu can launch (Get-StartApps)
    this.launchableAt = 0;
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
    let rows;
    try { rows = db.prepare(QUERY).all(this.cfg.max * 2); } finally { db.close(); }
    this.ingest(rows);
    this.emit('changed', this.items);
  }

  // merges the toasts windows currently has into the log and rebuilds the visible list
  ingest(rows) {
    const ignore = new Set(this.cfg.ignoreApps.map((a) => a.toLowerCase()));
    const live = new Set();
    for (const r of rows) {
      const id = String(r.id);
      live.add(id);
      if (this.seen.has(id)) continue; // a toast's content never changes under the same id
      // deep: whether opening it reaches the conversation itself (a protocol link) or only the
      // app; the link itself stays here. the wallpaper words the row's tooltip from it
      const launch = protocolLaunch(r.payload);
      this.seen.set(id, {
        item: { id, app: appName(r.app), time: Number(r.time), deep: !!launch, ...parsePayload(r.payload) },
        aumid: String(r.app),
        launch,
      });
    }
    // withdrawn toasts are kept for retainHours (0 = mirror windows exactly, the old behaviour)
    const cutoff = Date.now() - (Number(this.cfg.retainHours) || 0) * 3600_000;
    for (const [id, e] of this.seen) if (!live.has(id) && e.item.time < cutoff) this.seen.delete(id);
    const kept = [...this.seen.values()].sort((a, b) => b.item.time - a.item.time);
    for (const e of kept.slice(this.cfg.max * 2)) this.seen.delete(e.item.id); // bound memory
    this.items = kept.map((e) => e.item)
      .filter((n) => (n.title || n.body) && !ignore.has(n.app.toLowerCase()))
      .slice(0, this.cfg.max);
  }

  // app ids the shell can launch. a toast's handler id is not always one (system toasts such
  // as "Windows.SystemToast.*" are not apps), and explorer answers an unknown shell path by
  // opening the documents folder, so ids are checked against this list first.
  #startApps() {
    return new Promise((resolve) => {
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '(Get-StartApps).AppID'],
        { windowsHide: true, timeout: 15000, maxBuffer: 4 * 1024 * 1024 },
        (err, out) => resolve(err ? null : new Set(String(out).split(/\r?\n/).map((l) => l.trim().toLowerCase()).filter(Boolean))));
    });
  }

  // opens the app that raised a notification and resolves whether it could. the wallpaper
  // sends only the notification id; the app id comes from our own read of the toast db, so a
  // client can never name an arbitrary thing to launch. the id is passed as one argv entry
  // with no shell. toasts that carry a protocol deep link (slack, signal) open the exact
  // conversation, as clicking the real toast would; the rest activate through the app's com
  // server, which only the owning app can receive, so those just bring the app up.
  async open(id) {
    const entry = this.seen.get(String(id));
    if (!entry) return false;
    if (entry.launch) {
      // url.dll takes the rest of its command line verbatim (explorer.exe would split on commas)
      spawn('rundll32.exe', ['url.dll,FileProtocolHandler', entry.launch], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
      return true;
    }
    const { aumid } = entry;
    const known = () => this.launchable && this.launchable.has(aumid.toLowerCase());
    // refresh at most once a minute, and only when the id is not already known (new installs)
    if (!known() && Date.now() - this.launchableAt > 60_000) {
      this.launchableAt = Date.now();
      this.launchable = (await this.#startApps()) || this.launchable;
    }
    if (!known()) { this.log(`notifications: "${aumid}" is not a launchable app`); return false; }
    spawn('explorer.exe', [`shell:AppsFolder\\${aumid}`], { detached: true, stdio: 'ignore' }).unref();
    return true;
  }

  stop() { clearInterval(this.timer); }
}
