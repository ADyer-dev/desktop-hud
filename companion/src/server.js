import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { decideDrop, isShellWindow } from './dock.js';
import { WebSocketServer } from 'ws';
import { loadConfig, validateDesktopHost, ROOT, DATA_DIR, DEFAULTS } from './config.js';
import { Terminals, cleanEnv } from './terminals.js';
import { Helper } from './helper.js';
import { Host } from './host.js';
import { hostConflict } from './host-kind.js';
import { Notifications } from './notifications.js';
import { Calendar } from './calendar.js';
import { Store } from './store.js';
import { GitHub } from './github.js';
import { Llm, LlmError, draftRepo } from './llm.js';
import { LocalRepos } from './repos.js';
import { Enricher } from './enrich.js';
import { Voice, VoiceError } from './voice.js';
import { Pulse } from './pulse.js';
import { DecideFeed, pollMinutesFrom } from './decide.js';
import { createBackgroundsRoute, backgroundFolder } from './backgrounds.js';
import { createWidgetConfigRoute } from './widget-config.js';
import { createLogger } from './logs.js';
import { createFontsRoute, systemFontDirs } from './fonts.js';

// every log is a rotating file in data/logs (logs.js); the companion's own lines are echoed to stdout
const log = createLogger('companion', { echo: process.stdout });
process.on('uncaughtException', (e) => log(`uncaught: ${e.stack || e}`));
process.on('unhandledRejection', (e) => log(`unhandled: ${e?.stack || e}`));

const cfg = loadConfig();
const WALLPAPER_DIR = path.resolve(ROOT, '..', 'wallpaper');
const terms = new Terminals(cfg.terminal);
const helper = new Helper(log, createLogger('hudhelper'));
const host = new Host(log, { out: createLogger('hudhost') }); // HudHost.exe, the desktop layer (desktopHost in config.json)
const notifs = new Notifications(cfg.notifications, log);
const calendar = new Calendar(cfg.calendar, log);
const store = new Store();
const github = new GitHub(cfg.github, log);
// the code explorer behind the capture box's second stage shares the classifier's server unless
// llm.enrich.model names a different gguf, then it gets its own llama-server on llm.enrich.port.
// a shared server is started with the explorer's window: a draft needs 4k tokens, an
// exploration of a repo map plus eight tool results needs up to 32k
const sharedEnrich = !cfg.llm.enrich.model || cfg.llm.enrich.model === cfg.llm.model;
const llm = new Llm({ ...cfg.llm, contextTokens: sharedEnrich && cfg.llm.enrich.enabled ? Math.max(cfg.llm.contextTokens, cfg.llm.enrich.contextTokens) : cfg.llm.contextTokens }, log, createLogger('llama-server'));
const repos = new LocalRepos(cfg.github.repoRoots, log);
const enrichLlm = sharedEnrich ? llm : new Llm({ ...cfg.llm, ...cfg.llm.enrich }, log, createLogger('llama-enrich'));
const enricher = new Enricher(cfg.llm.enrich, enrichLlm, repos, log);
const voice = new Voice(cfg.voice, log, createLogger('whisper-server'));
const pulse = new Pulse(cfg.airhub, log); // airhub's spend, limits and health stream (pulse panel)
const decide = new DecideFeed(cfg.airhub, log); // airhub's open decisions, polled every 5 min (waiting-on-you panel)
let enriching = false; // one exploration at a time: the server has one slot and the prompt cache is per conversation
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
// background shuffle (issue #8): /backgrounds/list and /backgrounds/image?name=, token-checked.
// the folder is the settings panel's saved one, else config.json backgrounds.folder; read per request
const backgrounds = createBackgroundsRoute({
  tokenOk,
  folder: () => backgroundFolder(store.data.settings, cfg.backgrounds.folder),
  origins: ALLOWED_ORIGINS,
  log,
});
// per-widget config (issue #11): GET/PUT /widget-config/<section>, token-checked, secrets
// write-only. the calendar section applies live through the config.json watch below; the
// github section at once, so a token replaced in the todo sheet can be tested straight away
const widgetConfig = createWidgetConfigRoute({
  tokenOk,
  file: path.join(ROOT, 'config.json'),
  origins: ALLOWED_ORIGINS,
  defaults: DEFAULTS,
  log,
  onChange: /** @param {string} name - the section written @returns {void} */ (name) => {
    if (name !== 'github') return;
    try { reloadGithub(loadConfig().github); } catch (e) { log(`github: config reload failed: ${e.message}`); }
  },
});
// installed font families for the clock's font picker (issue #26): GET /fonts/list, token-checked
const fonts = createFontsRoute({ tokenOk, dirs: () => systemFontDirs(process.env), origins: ALLOWED_ORIGINS, log });

/**
 * Applies a (re)read github section of config.json to the running companion: token, repo
 * allowlist, default labels and repo hints. repoRoots keeps its startup value (the checkout
 * scan is built once). Tells every wallpaper when the token or the lists changed.
 *
 * @param {{token?: string, repos?: string[], labels?: string[], repoHints?: Record<string, string>}} next - the github section
 * @returns {void}
 */
function reloadGithub(next) {
  cfg.github = { ...next, repoRoots: cfg.github.repoRoots };
  if (!github.reconfigure(next)) return;
  log(`github: config reloaded (${github.configured ? 'token set' : 'no token'}, ${github.allowlist.length} listed repos)`);
  broadcast({ t: 'gh.configured', on: github.configured });
}
const server = http.createServer((req, res) => {
  if (!LOCAL_HOSTS.has(req.headers.host)) { res.writeHead(403).end(); return; }
  if (backgrounds(req, res)) return;
  if (widgetConfig(req, res)) return;
  if (fonts(req, res)) return;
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

// a failed bind (usually a second companion started while one is running, e.g. the logon
// shortcut plus a manual start) must end this process, or it lingers with no port, no pid
// file and no sessions. this handler is attached before the websocket server on purpose:
// ws forwards the http server's 'error' to its own emitter, and with no listener there it
// throws inside the emit loop, so a handler registered later would never run. the wss
// listener below exists for the same reason - it must never be left without one.
function fatal(e) {
  log(e.code === 'EADDRINUSE' ? `port ${cfg.port} in use - is the companion already running?` : `server: ${e.message}`);
  process.exit(1);
}
server.on('error', fatal);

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
wss.on('error', fatal);

const send = (ws, msg) => { if (ws.readyState === 1) ws.send(JSON.stringify(msg)); };
const broadcast = (msg) => { for (const ws of clients) send(ws, msg); };

function snapshot() {
  return {
    t: 'state',
    terms: terms.summary(),
    todos: store.data.todos,
    notes: store.data.notes,
    github: store.data.github,
    githubConfigured: github.configured,
    llm: llm.status,        // off | starting | ready | asleep | error (issues tab capture box)
    llmReason: llm.reason,
    // the push-to-talk chord the issues tab names under its capture box; '' while voice notes are off
    voiceChord: voice.configured ? String(cfg.voice.chord || '') : '',
    notifClearedAt: store.data.notifClearedAt,
    layout: store.data.layout,
    ui: store.data.ui,
    settings: store.data.settings, // the in-hud settings panel's overrides (wallpaper/js/settings.js)
    wallpaper: store.data.wallpaper, // the wallpaper widget's favourites, hidden pictures and pause (wallpaper-widget.js)
    nowPlaying: helper.nowPlaying,
    art: helper.art,
    notifs: notifs.items,
    events: calendar.events,
    calendarConfigured: calendar.configured,
    calendarStatus: calendar.status(), // the calendar sheet's status line (sources, last sync, errors)
    desktopForeground: helper.desktopForeground,
    pulse: pulse.view(), // { online, skew, snapshot } for the pulse panel
    decide: decide.view(), // { online, count, items } for the waiting-on-you panel
    // desktop mode's default for the background_folder setting (config.json backgrounds.folder)
    backgroundsFolder: cfg.backgrounds.folder,
  };
}

function updateCapture() {
  helper.setCapture([...clients].some((c) => c.hud.capture));
}

// ---------------------------------------------------------------- pop-out windows
// A popped-out session is shown by attach.js in a Windows Terminal window; the
// PTY stays here. Dropping that window (or any shell window) on the widget docks it.
const ATTACH = path.join(ROOT, 'src', 'attach.js');
const WT = path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WindowsApps', 'wt.exe');
let widgetRect = null; // terminal widget in screen pixels, reported by the wallpaper

function openAttachWindow(args) {
  // same scrubbed env as the ptys: new tabs opened inside that windows terminal
  // window inherit wt.exe's env, so claude markers must not reach it either
  const opts = { detached: true, stdio: 'ignore', env: cleanEnv() };
  if (fs.existsSync(WT)) spawn(WT, ['-w', 'new', process.execPath, ATTACH, ...args], opts).unref();
  else spawn('cmd.exe', ['/c', 'start', '""', process.execPath, ATTACH, ...args], { ...opts, windowsHide: true }).unref();
}

const attachClientFor = (id) => [...clients].find((c) => c.hud.attachedId === id);

function dock(id) {
  const c = attachClientFor(id);
  if (c) send(c, { t: 'term.docked', id }); // the window closes itself; close handler un-pops
  broadcast({ t: 'term.focus', id });
}

function onWindowDropped(w) {
  broadcast({ t: 'term.dragging', on: false });
  const d = decideDrop(w, widgetRect, (id) => terms.list.has(id));
  if (d.action === 'dock') dock(d.id);
  else if (d.action === 'adopt') {
    // Started outside the HUD: open an equivalent tab and leave the original window alone.
    const t = terms.create({ profile: d.profile, cwd: d.cwd });
    broadcast({ t: 'term.focus', id: t.id, adopted: w.title });
  }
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
        ws.hud.role = m.role === 'attach' ? 'attach' : 'widget';
        // which program shows this HUD (desktop / we / browser); two HUDs of different kinds fight
        // over terminal size and key relay, so the log says to turn one off
        ws.hud.host = typeof m.host === 'string' ? m.host : 'unknown';
        const conflict = hostConflict([...clients].map((c) => c.hud), ws.hud);
        if (conflict) log(conflict);
        clearTimeout(authTimer);
        clients.add(ws);
        send(ws, snapshot());
        if (ws.hud.role === 'widget') for (const t of terms.list.values()) send(ws, { t: 'term.replay', id: t.id, data: t.buffer });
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
      case 'term.resize': {
        // While popped out, only the owning window sizes the PTY.
        const t = terms.list.get(m.id);
        if (t && (!t.popped || ws.hud.attachedId === m.id)) terms.resize(m.id, m.cols, m.rows);
        break;
      }
      case 'term.title': terms.setTitle(m.id, m.title); break;
      case 'term.kill': terms.kill(m.id); break;
      case 'term.attach': {
        const t = terms.list.get(m.id);
        if (!t) break;
        const prev = attachClientFor(m.id);
        if (prev && prev !== ws) send(prev, { t: 'term.docked', id: m.id });
        ws.hud.attachedId = m.id;
        terms.setPopped(m.id, true);
        terms.resize(m.id, m.cols, m.rows);
        send(ws, { t: 'term.replay', id: m.id, data: t.buffer });
        break;
      }
      case 'term.popout':
        if (terms.list.has(m.id) && !attachClientFor(m.id)) openAttachWindow([m.id]);
        break;
      case 'term.popin': dock(m.id); break;
      case 'term.rect': widgetRect = m.rect && m.rect.w > 0 ? m.rect : null; break;
      case 'capture': ws.hud.capture = !!m.on; updateCapture(); break;
      case 'media': helper.media(m.action, m.id); break;
      case 'media.seek': helper.seek(m.position, m.id); break;
      case 'media.follow': helper.follow(m.id); break;
      case 'clipboard.set': helper.setClipboard(m.text); break;
      case 'clipboard.get': send(ws, { t: 'clipboard', reqId: m.reqId, text: await helper.getClipboard() }); break;
      case 'store.set':
        if (store.set(m.key, m.value)) {
          for (const c of clients) if (c !== ws) send(c, { t: 'store', key: m.key, value: m.value });
          if (m.key === 'settings') decide.setPollMinutes(pollMinutesFrom(m.value)); // the waiting-on-you sheet's refresh pace
        }
        break;
      case 'calendar.refresh': calendar.refresh(); break;
      // renders the background as a still and makes it the windows lock screen picture. the
      // store is flushed first so the tool reads the panel's latest values; the tool itself
      // (tools/set-lockscreen.mjs) does the rendering and the windows call, so it works from a
      // shell as well, and the reply carries its last line as the error when it fails
      case 'lockscreen.set': {
        store.flush();
        const r = await new Promise((resolve) => {
          const p = spawn(process.execPath, [path.join(ROOT, 'tools', 'set-lockscreen.mjs')], { cwd: ROOT, windowsHide: true, env: cleanEnv() });
          let out = '';
          p.stdout.on('data', (d) => { out += d; });
          p.stderr.on('data', (d) => { out += d; });
          p.on('error', (e) => resolve({ ok: false, out: e.message }));
          p.on('close', (code) => resolve({ ok: code === 0, out }));
        });
        log(`lockscreen: ${r.ok ? 'updated' : 'failed'} ${r.out.trim().split(/\r?\n/).pop() || ''}`);
        send(ws, r.ok ? { t: 'lockscreen.set', reqId: m.reqId, ok: true } : { t: 'lockscreen.set', reqId: m.reqId, error: r.out.trim().split(/\r?\n/).pop() || 'failed' });
        break;
      }
      case 'notif.open': send(ws, { t: 'notif.opened', reqId: m.reqId, ok: await notifs.open(m.id) }); break;
      // calendar: a click on a meeting opens its google meet. the widget sends only the event id
      case 'cal.open': send(ws, { t: 'cal.opened', reqId: m.reqId, ok: calendar.open(m.id) }); break;
      // calendar sheet's Test button: reads a saved source (by id) or a typed address once and
      // answers with its event count or a plain reason. the address is never logged or echoed
      case 'cal.test': send(ws, { t: 'cal.tested', reqId: m.reqId, ...(await calendar.test({ id: m.id, url: m.url })) }); break;
      // github: every reply carries reqId; failures go back as text for the widget to show
      case 'gh.repos':
        try { send(ws, { t: 'gh.repos', reqId: m.reqId, repos: await github.repos(!!m.refresh) }); }
        catch (e) { log(`github: ${e.message}`); send(ws, { t: 'gh.repos', reqId: m.reqId, error: e.message, status: e.status || 0 }); }
        break;
      case 'gh.labels':
        try { send(ws, { t: 'gh.labels', reqId: m.reqId, labels: await github.labels(m.repo, !!m.refresh) }); }
        catch (e) { log(`github: ${e.message}`); send(ws, { t: 'gh.labels', reqId: m.reqId, error: e.message, status: e.status || 0 }); }
        break;
      case 'gh.create':
        try { send(ws, { t: 'gh.created', reqId: m.reqId, issue: await github.createIssue(m) }); }
        catch (e) { log(`github: ${e.message}`); send(ws, { t: 'gh.created', reqId: m.reqId, error: e.message, status: e.status || 0 }); }
        break;
      // which of the widget's recently filed issues are still open; issues.js drops the rest.
      // the widget sends only { repo, number } pairs and github.js re-validates them
      case 'gh.states':
        try { send(ws, { t: 'gh.states', reqId: m.reqId, states: await github.issueStates(m.issues) }); }
        catch (e) { log(`github: ${e.message}`); send(ws, { t: 'gh.states', reqId: m.reqId, error: e.message, status: e.status || 0 }); }
        break;
      case 'gh.open': github.open(m.url); break;
      // the todo widget's settings sheet: the stored token checked with github (login, scopes,
      // rate limit, repo count) and the local filer model's state. check() never throws and
      // never puts the token in its answer
      case 'gh.check':
        send(ws, { t: 'gh.check', reqId: m.reqId, github: await github.check(), llm: { status: llm.status, reason: llm.reason, model: cfg.llm.model ? path.basename(llm.model) : '' } });
        break;
      // pulse panel click: opens the fixed airhub pulse page; the widget never sends a url
      case 'pulse.open': send(ws, { t: 'pulse.opened', reqId: m.reqId, ok: pulse.openPage() }); break;
      // waiting-on-you panel click: opens the fixed airhub decide page; the widget never sends a url
      case 'decide.open': send(ws, { t: 'decide.opened', reqId: m.reqId, ok: decide.openPage() }); break;
      // local model drafts an issue from a one-line note. the repo's labels come from github.js
      // (allowlist + real label list), never from the client; with no repo the note is routed
      // among the repos that have a hint in config. a repo the widget only kept from the last
      // filed issue (picked false) gives way to one the note names (draftRepo, issue #39).
      // the reply is a form fill, filing is gh.create
      case 'llm.draft':
        try {
          let draft;
          // the note may only redirect to a repo with a hint: the same curated set routing uses,
          // so a one-word repo name (obsidian, wsb) can't hijack a note that merely says the word
          const hints = cfg.github.repoHints || {};
          const hinted = m.repo && !m.picked ? (await github.repos(false)).map((r) => r.repo).filter((r) => typeof hints[r] === 'string' && hints[r]) : [];
          const repo = m.repo && draftRepo(String(m.note || ''), m.repo, m.picked === true, hinted);
          if (repo) {
            if (repo !== m.repo) log(`llm: the note names ${repo}, drafted there instead of the kept ${m.repo}`);
            draft = await llm.draft({ note: m.note, repo, labels: await github.labels(repo, false), hint: hints[repo] });
          } else {
            const allowed = (await github.repos(false)).filter((r) => typeof hints[r.repo] === 'string' && hints[r.repo]);
            if (!allowed.length) throw new LlmError('pick a repository first (github.repoHints in config.json enables routing)');
            const candidates = await Promise.all(allowed.map(async (r) => ({ repo: r.repo, hint: hints[r.repo], labels: await github.labels(r.repo, false) })));
            draft = await llm.draft({ note: m.note, candidates });
          }
          // the wallpaper starts the second stage itself when the repo has a local checkout
          draft.enrichable = await enricher.available(draft.repo);
          send(ws, { t: 'llm.drafted', reqId: m.reqId, draft });
        } catch (e) { log(`llm: ${e.message}`); send(ws, { t: 'llm.drafted', reqId: m.reqId, error: e.message }); }
        break;
      // second stage: explore the repo's checkout and extend the draft body with what the code
      // shows (enrich.js). progress events name each tool call for the status line; the reply
      // carries the whole new body, the wallpaper decides how to merge it with edits made
      // meanwhile. the repo must be one the picker may file into, so the checkout scan can
      // never be pointed at an arbitrary local folder from the client
      case 'llm.enrich':
        try {
          if (enriching) throw new LlmError('already exploring another note, wait for it to finish');
          const repo = String(m.repo || '');
          if (!(await github.repos(false)).some((r) => r.repo === repo)) throw new LlmError('pick a repository from the list first');
          enriching = true;
          const t0 = Date.now();
          const result = await enricher.enrich({
            repo, note: m.note, draft: m.draft && typeof m.draft === 'object' ? m.draft : {},
            onProgress: (p) => send(ws, { t: 'llm.enrich.progress', reqId: m.reqId, tool: p.tool, args: p.args, calls: p.calls }),
          });
          log(`llm: explored ${repo} in ${result.toolCalls} tool calls, ${Date.now() - t0} ms (${result.confidence})`);
          send(ws, { t: 'llm.enriched', reqId: m.reqId, body: result.body, where: result.where, confidence: result.confidence, toolCalls: result.toolCalls });
        } catch (e) { log(`llm: enrich: ${e.message}`); send(ws, { t: 'llm.enriched', reqId: m.reqId, error: e.message }); }
        finally { enriching = false; }
        break;
    }
  });

  ws.on('close', () => {
    clearTimeout(authTimer);
    clients.delete(ws);
    updateCapture();
    // Popped-out window closed (or docked): the session goes back to the widget.
    if (ws.hud.attachedId && !attachClientFor(ws.hud.attachedId)) terms.setPopped(ws.hud.attachedId, false);
  });
});

terms.on('data', (id, data) => broadcast({ t: 'term.data', id, data }));
terms.on('exit', (id) => broadcast({ t: 'term.exit', id }));
terms.on('changed', () => broadcast({ t: 'terms', terms: terms.summary() }));
// hot keys (the focus chord, relayed while nothing is captured) go to every wallpaper client
helper.on('key', (k) => { for (const c of clients) if (c.hud.capture || (k.hot && c.hud.role === 'widget')) send(c, { t: 'key', ...k }); });
// voice notes: the helper reports the push-to-talk take; the transcript goes to the widgets
// as text for the issues capture box (no keystrokes are synthesised anywhere). phases:
// recording (chord held), transcribing, text, error. the server loads while the user speaks
const toWidgets = (msg) => { for (const c of clients) if (c.hud.role === 'widget') send(c, msg); };
helper.on('voice', async (v) => {
  if (v.phase === 'start') { voice.warm(); toWidgets({ t: 'voice', phase: 'recording' }); return; }
  if (v.phase === 'error') { log(`voice: ${v.message}`); toWidgets({ t: 'voice', phase: 'error', message: v.message }); return; }
  if (v.phase !== 'stop') return;
  if (!v.path) { toWidgets({ t: 'voice', phase: 'error', message: 'too short — hold the chord while you speak' }); return; }
  toWidgets({ t: 'voice', phase: 'transcribing' });
  try {
    const t0 = Date.now();
    const text = await voice.transcribe(v.path);
    log(`voice: ${v.ms} ms of audio transcribed in ${Date.now() - t0} ms`);
    toWidgets({ t: 'voice', phase: 'text', text });
  } catch (e) {
    log(`voice: ${e.message}`);
    toWidgets({ t: 'voice', phase: 'error', message: e instanceof VoiceError ? e.message : 'transcription failed (see data/logs/companion.log)' });
  }
});
helper.on('foreground', (desktop) => broadcast({ t: 'foreground', desktop }));
// label last: nothing in the payload may override the message type the wallpaper dispatches on
helper.on('media', (np) => broadcast({ ...np, t: 'nowplaying' }));
helper.on('art', (data) => broadcast({ t: 'art', data }));
// loopback audio frames (config audio.loopback): {t:'audio', active, b[16], bass, mid, treble, lvl, beat}
helper.on('audio', (a) => broadcast({ ...a, t: 'audio' }));
helper.on('move', (w) => {
  if (!isShellWindow(w)) return;
  if (w.phase === 'start') broadcast({ t: 'term.dragging', on: true });
  else onWindowDropped(w);
});
// the calendar section of config.json is applied live, so adding a calendar never costs the
// terminal sessions a restart would. polled (watchFile) because editors replace the file on
// save, which drops fs.watch handles. a half-saved file just fails to parse and is retried.
fs.watchFile(path.join(ROOT, 'config.json'), { interval: 2000 }, () => {
  try {
    const all = loadConfig();
    cfg.backgrounds = all.backgrounds; // the routes read it per request; pages pick it up on reconnect
    reloadGithub(all.github); // a hand-edited token or repo list; a no-op after the sheet's own write
    const next = all.calendar;
    if (!calendar.reconfigure(next)) return;
    cfg.calendar = next;
    log(`calendar: config reloaded (${calendar.sources.length} source(s))`);
    broadcast({ t: 'calendar.configured', on: calendar.configured });
    broadcast({ t: 'calendar.status', status: calendar.status() });
  } catch (e) { log(`config reload: ${e.message}`); }
});
notifs.on('changed', (items) => broadcast({ t: 'notifs', items }));
llm.on('status', (s) => broadcast({ t: 'llm.status', ...s }));
calendar.on('changed', (events) => broadcast({ t: 'events', events }));
calendar.on('status', /** @param {import('./calendar.js').CalendarStatus} status - the new status @returns {void} */ (status) => broadcast({ t: 'calendar.status', status }));
// label last: the view's fields can never override the message type
pulse.on('changed', /** @param {import('./pulse.js').PulseView} v - the new view @returns {void} */ (v) => broadcast({ ...v, t: 'pulse' }));
decide.on('changed', /** @param {import('./decide.js').DecideView} v - the new view @returns {void} */ (v) => broadcast({ ...v, t: 'decide' }));

/**
 * Starts HudHost.exe when desktopHost.enabled is set and the block is valid; logs why not otherwise.
 *
 * @returns {void}
 */
function startDesktopHost() {
  const problems = validateDesktopHost(cfg.desktopHost);
  if (problems.length) { log(`desktop host off: ${problems.join('; ')}`); return; }
  if (!cfg.desktopHost.enabled) return;
  host.start({ port: cfg.port, token: cfg.token, monitor: cfg.desktopHost.monitor, pid: process.pid });
}

server.listen(cfg.port, '127.0.0.1', () => {
  log(`desktop-hud companion on http://127.0.0.1:${cfg.port}`);
  fs.writeFileSync(path.join(DATA_DIR, 'companion.pid'), String(process.pid));
  voice.init();
  helper.setPushToTalk(voice.helperCommand); // before start: the chord goes out with the first spawn
  helper.setAudio(cfg.audio.loopback === true); // off unless config.json opts in
  helper.start();
  startDesktopHost(); // after listen: the host's page loads from this server
  notifs.start();
  calendar.start();
  pulse.start();
  decide.setPollMinutes(pollMinutesFrom(store.data.settings));
  decide.start();
  llm.start();
  if (enrichLlm !== llm) enrichLlm.start();
  if (!enricher.configured) log(`llm: enrich off (${!cfg.llm.enrich.enabled ? 'disabled' : 'prompt or model missing'})`);
});

function shutdown() {
  store.flush();
  helper.stop();
  host.stop();
  pulse.stop();
  decide.stop();
  llm.stop();
  voice.stop();
  if (enrichLlm !== llm) enrichLlm.stop();
  terms.killAll();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
