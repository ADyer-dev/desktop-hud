// pulse panel feed (issue #6): subscribes to airhub's /api/pulse/stream (server-sent events),
// validates every payload at this boundary, keeps the latest snapshot and emits it for
// server.js to broadcast as { t: 'pulse', online, skew, snapshot }. airhub being down is
// normal (the pc booted before it, a restart): the outage is logged once, the stream is
// retried quietly with the host back-off (2 s doubling to 60 s), and the panel shows
// "airhub offline". snapshot shape: polyframe docs/specs/2026-10-01-airhub-pulse-design.md.
//   tests: node --test companion/src/pulse.test.mjs
import http from 'node:http';
import https from 'node:https';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { RestartPolicy } from './restart-policy.js';

/** The airhub pulse page a click on the panel opens. Fixed: the page never names a url. */
export const PAGE_URL = 'https://hub.isru.dev/pulse.html';

// the sources the panel shows. ticker (phase 3) is dropped here until the panel renders it
const SOURCE_NAMES = ['burn', 'limits', 'health'];
const TEXT_MAX = 200;
const DETRACTORS_MAX = 3;
// airhub sends a keep-alive comment every 25 s, so 60 s of silence means a dead stream
const IDLE_MS = 60_000;
// an sse line longer than this is not airhub talking; the buffer is dropped
const BUFFER_MAX = 1024 * 1024;

/**
 * @typedef {{used_percentage: number, resets_at: number}} LimitWindow resets_at in epoch seconds
 * @typedef {{date: string, todayUsd: number, ratePerHour: number|null, monthUsd: number|null, planUsd: number|null}} Burn
 * @typedef {{five_hour: LimitWindow|null, seven_day: LimitWindow|null}} Limits
 * @typedef {{key: string, points: number, reason: string, fix: string}} Detractor
 * @typedef {{score: number, detractors: Detractor[]}} Health
 * @typedef {{value: Burn|Limits|Health|null, at: number|null, stale: boolean, error: string|null}} SourceState
 * @typedef {{serverNow: number, sources: Partial<Record<'burn'|'limits'|'health', SourceState>>}} PulseSnapshot
 * @typedef {{online: boolean, skew: number, snapshot: PulseSnapshot|null}} PulseView
 * @typedef {{event: string, data: string}} SseEvent
 * @typedef {{onChunk: (text: string) => void, onClose: (reason: string) => void}} StreamHandlers
 * @typedef {{close: () => void}} StreamHandle
 */

/**
 * Tells whether a value is a plain object (not null, not an array).
 *
 * @param {unknown} v - any value
 * @returns {v is Record<string, unknown>} true for a non-array object
 */
const isObj = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Tells whether a value is a finite number.
 *
 * @param {unknown} v - any value
 * @returns {v is number} true for a finite number
 */
const num = (v) => typeof v === 'number' && Number.isFinite(v);

/**
 * Returns a finite number or null.
 *
 * @param {unknown} v - any value
 * @returns {number|null} v when it is a finite number, otherwise null
 */
const numOrNull = (v) => (num(v) ? v : null);

/**
 * Returns a string capped at TEXT_MAX characters, or null.
 *
 * @param {unknown} v - any value
 * @returns {string|null} the capped string, null when v is not a string
 */
const text = (v) => (typeof v === 'string' ? v.slice(0, TEXT_MAX) : null);

/**
 * Validates the burn source value.
 *
 * @param {unknown} v - the raw value from airhub
 * @returns {Burn|null} the fields the panel reads, null when todayUsd is not a number
 */
function validateBurn(v) {
  if (!isObj(v) || !num(v.todayUsd)) return null;
  return { date: text(v.date) ?? '', todayUsd: v.todayUsd, ratePerHour: numOrNull(v.ratePerHour), monthUsd: numOrNull(v.monthUsd), planUsd: numOrNull(v.planUsd) };
}

/**
 * Validates one rate-limit window.
 *
 * @param {unknown} w - the raw five_hour or seven_day object
 * @returns {LimitWindow|null} the window, null when either number is missing
 */
function validateWindow(w) {
  if (!isObj(w) || !num(w.used_percentage) || !num(w.resets_at)) return null;
  return { used_percentage: w.used_percentage, resets_at: w.resets_at };
}

/**
 * Validates the limits source value.
 *
 * @param {unknown} v - the raw value from airhub
 * @returns {Limits|null} both windows (each may be null), null when v is not an object
 */
function validateLimits(v) {
  if (!isObj(v)) return null;
  return { five_hour: validateWindow(v.five_hour), seven_day: validateWindow(v.seven_day) };
}

/**
 * Validates one health detractor.
 *
 * @param {unknown} d - one raw detractor
 * @returns {Detractor|null} the detractor with capped text, null when a field is wrong
 */
function validateDetractor(d) {
  if (!isObj(d) || !num(d.points) || typeof d.reason !== 'string') return null;
  return { key: text(d.key) ?? '', points: d.points, reason: text(d.reason) ?? '', fix: text(d.fix) ?? '' };
}

/**
 * Validates the health source value.
 *
 * @param {unknown} v - the raw value from airhub
 * @returns {Health|null} the score and at most 3 detractors, null when score is not a number
 */
function validateHealth(v) {
  if (!isObj(v) || !num(v.score)) return null;
  const list = Array.isArray(v.detractors) ? v.detractors.map(validateDetractor).filter(/** @param {Detractor|null} d - one result @returns {boolean} kept when valid */ (d) => d !== null) : [];
  return { score: v.score, detractors: list.slice(0, DETRACTORS_MAX) };
}

/** @type {Record<string, (v: unknown) => Burn|Limits|Health|null>} */
const VALIDATORS = { burn: validateBurn, limits: validateLimits, health: validateHealth };

/**
 * Validates one source's state envelope and its value.
 *
 * @param {string} name - burn, limits or health
 * @param {unknown} s - the raw { value, at, stale, error } object
 * @returns {SourceState|null} the state; a bad value becomes null with an error, a bad
 * envelope or an unknown name returns null
 * @example
 * validateSourceState('burn', { value: null, at: null, stale: true, error: 'starting' });
 */
export function validateSourceState(name, s) {
  const check = VALIDATORS[name];
  if (!check || !isObj(s)) return null;
  const base = { at: numOrNull(s.at), stale: s.stale === true, error: text(s.error) };
  if (s.value === null || s.value === undefined) return { value: null, ...base };
  const value = check(s.value);
  return value === null ? { value: null, ...base, error: 'invalid data from airhub' } : { value, ...base };
}

/**
 * Validates a full pulse snapshot at the companion boundary.
 *
 * @param {unknown} raw - the parsed JSON of a snapshot event or GET /api/pulse
 * @returns {PulseSnapshot|null} serverNow plus the known sources that were present, null when
 * the envelope is not a snapshot
 * @example
 * const snap = validateSnapshot(JSON.parse(ev.data));
 * if (snap) render(snap);
 */
export function validateSnapshot(raw) {
  if (!isObj(raw) || !num(raw.serverNow) || !isObj(raw.sources)) return null;
  /** @type {PulseSnapshot['sources']} */
  const sources = {};
  for (const name of SOURCE_NAMES) {
    if (raw.sources[name] === undefined) continue;
    const st = validateSourceState(name, raw.sources[name]);
    if (st) sources[name] = st;
  }
  return { serverNow: raw.serverNow, sources };
}

/**
 * Builds the stream url from the configured airhub base url.
 *
 * @param {unknown} base - airhub.url from config.json
 * @returns {string} base without a trailing slash, plus /api/pulse/stream
 * @throws {Error} when base is not an http or https url; the message names the config key
 * @example
 * airhubStreamUrl('http://127.0.0.1:8790'); // 'http://127.0.0.1:8790/api/pulse/stream'
 */
export function airhubStreamUrl(base) {
  let u = null;
  try { u = new URL(String(base)); } catch { /* reported below */ }
  if (!u || (u.protocol !== 'http:' && u.protocol !== 'https:')) {
    throw new Error(`airhub.url in companion/config.json must be an http(s) url like "http://127.0.0.1:8790" (got ${JSON.stringify(base)})`);
  }
  return `${u.origin}${u.pathname.replace(/\/+$/, '')}/api/pulse/stream`;
}

/** Incremental parser for a text/event-stream body. */
export class SseParser {
  /**
   * Creates a parser with an empty buffer.
   *
   * @returns {SseParser} a fresh parser
   * @example
   * const p = new SseParser();
   */
  constructor() {
    this.buf = '';
    this.event = '';
    /** @type {string[]} */
    this.data = [];
  }

  /**
   * Feeds one chunk and returns the events it completed.
   *
   * @param {string} chunk - text as it arrived; events may span chunks
   * @returns {SseEvent[]} complete events in order; comments and empty events are skipped
   * @remarks Lines end in LF or CRLF. A line that grows past 1 MiB drops the buffer.
   * @example
   * for (const ev of parser.push(text)) handle(ev.event, ev.data);
   */
  push(chunk) {
    this.buf += chunk;
    /** @type {SseEvent[]} */
    const out = [];
    let m;
    while ((m = /\r?\n/.exec(this.buf))) {
      const line = this.buf.slice(0, m.index);
      this.buf = this.buf.slice(m.index + m[0].length);
      this.#line(line, out);
    }
    if (this.buf.length > BUFFER_MAX) this.buf = '';
    return out;
  }

  /**
   * Applies one line: a blank line dispatches, a colon line is a comment, the rest are fields.
   *
   * @param {string} line - one line without its terminator
   * @param {SseEvent[]} out - receives a dispatched event
   * @returns {void}
   */
  #line(line, out) {
    if (line === '') {
      if (this.data.length) out.push({ event: this.event || 'message', data: this.data.join('\n') });
      this.event = '';
      this.data = [];
      return;
    }
    if (line.startsWith(':')) return;
    const i = line.indexOf(':');
    const field = i < 0 ? line : line.slice(0, i);
    const value = i < 0 ? '' : line.slice(i + 1).replace(/^ /, '');
    if (field === 'event') this.event = value;
    else if (field === 'data') this.data.push(value);
  }
}

/**
 * Opens an sse stream over http(s) and reports chunks and exactly one close.
 *
 * @param {string} url - the stream url (airhubStreamUrl)
 * @param {StreamHandlers} handlers - onChunk per utf-8 chunk; onClose once with the reason
 * (an error code such as ECONNREFUSED, "HTTP 503", or "stream ended")
 * @returns {StreamHandle} close() ends the stream without calling onClose
 * @remarks 60 s without a byte (airhub keeps alive every 25 s) destroys the socket.
 * @example
 * const h = httpConnect(url, { onChunk: (t) => parser.push(t), onClose: (r) => retry(r) });
 */
export function httpConnect(url, { onChunk, onClose }) {
  let done = false;
  /**
   * Reports the close once.
   *
   * @param {string} reason - why the stream ended
   * @returns {void}
   */
  const finish = (reason) => { if (!done) { done = true; onClose(reason); } };
  /**
   * Reports a request or response error by its code.
   *
   * @param {NodeJS.ErrnoException} e - the socket or http error
   * @returns {void}
   */
  const failed = (e) => finish(e.code || e.message);
  /**
   * Streams a 200 answer's body to onChunk; any other status ends the stream.
   *
   * @param {http.IncomingMessage} res - the response
   * @returns {void}
   */
  const onResponse = (res) => {
    if (res.statusCode !== 200) { res.resume(); finish(`HTTP ${res.statusCode}`); req.destroy(); return; }
    res.setEncoding('utf8');
    res.on('data', /** @param {string} t - one chunk @returns {void} */ (t) => { if (!done) onChunk(t); });
    res.on('end', /** @returns {void} */ () => finish('stream ended'));
    res.on('close', /** @returns {void} */ () => finish('stream closed'));
    res.on('error', failed);
  };
  const u = new URL(url);
  const req = (u.protocol === 'https:' ? https : http).get(u, { headers: { accept: 'text/event-stream' } }, onResponse);
  req.setTimeout(IDLE_MS, /** @returns {void} */ () => req.destroy(new Error('no data for 60 s')));
  req.on('error', failed);
  return {
    /**
     * Ends the stream without reporting a close.
     *
     * @returns {void}
     */
    close: () => { done = true; req.destroy(); },
  };
}

/**
 * The airhub pulse subscription. Emits 'changed' with a PulseView when the snapshot or the
 * online state changes.
 */
export class Pulse extends EventEmitter {
  /**
   * Creates the subscription; nothing connects until start().
   *
   * @param {{url?: unknown}|undefined} cfg - the airhub block of config.json
   * @param {(line: string) => void} log - the companion log
   * @param {{connect?: (url: string, h: StreamHandlers) => StreamHandle, setTimeout?: (fn: () => void, ms: number) => unknown, clearTimeout?: (t: unknown) => void, spawn?: (cmd: string, args: string[], opts: object) => {unref: () => void}, now?: () => number}} [deps] - test seams; defaults are the real ones
   * @returns {Pulse} the idle subscription
   * @example
   * const pulse = new Pulse(cfg.airhub, log);
   * pulse.on('changed', (v) => broadcast({ ...v, t: 'pulse' }));
   * pulse.start();
   */
  constructor(cfg, log, deps = {}) {
    super();
    this.log = log;
    this.deps = { connect: httpConnect, setTimeout, clearTimeout, spawn, now: Date.now, ...deps };
    this.policy = new RestartPolicy();
    this.online = false;
    this.skew = 0;
    /** @type {PulseSnapshot|null} */
    this.snapshot = null;
    /** @type {{handle: StreamHandle|null}|null} */
    this.conn = null;
    this.timer = null;
    this.running = false;
    this.offlineLogged = false;
    this.streamUrl = null;
    this.configError = null;
    try { this.streamUrl = airhubStreamUrl(cfg?.url); } catch (e) { this.configError = e instanceof Error ? e.message : String(e); }
  }

  /**
   * Returns what the page needs: the online flag, the clock skew and the latest snapshot.
   *
   * @returns {PulseView} skew is airhub's clock minus this one in ms, for reset countdowns
   * @example
   * send(ws, { t: 'state', pulse: pulse.view() });
   */
  view() {
    return { online: this.online, skew: this.skew, snapshot: this.snapshot };
  }

  /**
   * Starts the subscription, or logs once why it cannot.
   *
   * @returns {void}
   * @example
   * pulse.start();
   */
  start() {
    if (this.configError) { this.log(`pulse off: ${this.configError}`); return; }
    this.running = true;
    this.#open();
  }

  /**
   * Ends the stream and cancels any pending retry.
   *
   * @returns {void}
   * @example
   * pulse.stop();
   */
  stop() {
    this.running = false;
    this.deps.clearTimeout(this.timer);
    this.timer = null;
    const conn = this.conn;
    this.conn = null;
    conn?.handle?.close();
  }

  /**
   * Opens the airhub pulse page in the default browser.
   *
   * @returns {boolean} true once the launch is handed to explorer
   * @remarks The url is the fixed PAGE_URL passed as one argv entry with no shell, so a client
   * can never make the companion launch anything else.
   * @example
   * send(ws, { t: 'pulse.opened', ok: pulse.openPage() });
   */
  openPage() {
    this.deps.spawn('explorer.exe', [PAGE_URL], { detached: true, stdio: 'ignore' }).unref();
    return true;
  }

  /**
   * Opens one stream; its callbacks are ignored once a newer stream or stop() replaced it.
   *
   * @returns {void}
   */
  #open() {
    const conn = { handle: null };
    const parser = new SseParser();
    this.conn = conn;
    conn.handle = this.deps.connect(this.streamUrl, {
      /**
       * Feeds a chunk of the current stream to the parser.
       *
       * @param {string} t - the chunk
       * @returns {void}
       */
      onChunk: (t) => { if (this.conn === conn) for (const ev of parser.push(t)) this.#event(ev); },
      /**
       * Handles the end of the current stream.
       *
       * @param {string} reason - why it ended
       * @returns {void}
       */
      onClose: (reason) => { if (this.conn === conn) this.#closed(reason); },
    });
  }

  /**
   * Applies one sse event: a snapshot replaces everything, a source event replaces one source.
   *
   * @param {SseEvent} ev - the parsed event
   * @returns {void}
   * @remarks Malformed events are dropped without a log line, so a bad airhub build cannot
   * flood the companion log.
   */
  #event(ev) {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (ev.event === 'snapshot') {
      const snap = validateSnapshot(msg);
      if (!snap) return;
      if (!this.online) this.log('pulse: airhub connected');
      this.snapshot = snap;
      this.skew = snap.serverNow - this.deps.now();
      this.online = true;
      this.offlineLogged = false;
      this.policy.reset();
      this.emit('changed', this.view());
    } else if (ev.event === 'source' && this.snapshot && isObj(msg) && typeof msg.name === 'string' && SOURCE_NAMES.includes(msg.name)) {
      const st = validateSourceState(msg.name, msg.state);
      if (!st) return;
      this.snapshot = { ...this.snapshot, sources: { ...this.snapshot.sources, [msg.name]: st } };
      this.emit('changed', this.view());
    }
  }

  /**
   * Marks the feed offline, logs the first failure of an outage, and schedules a retry.
   *
   * @param {string} reason - why the stream ended
   * @returns {void}
   */
  #closed(reason) {
    this.conn = null;
    if (!this.running) return;
    const announce = this.online || !this.offlineLogged;
    this.online = false;
    if (!this.offlineLogged) {
      this.log(`pulse: airhub offline (${reason}), retrying quietly every 2 s up to 60 s`);
      this.offlineLogged = true;
    }
    if (announce) this.emit('changed', this.view());
    const now = this.deps.now();
    /**
     * Opens the next stream unless stop() ran meanwhile.
     *
     * @returns {void}
     */
    const retry = () => { this.timer = null; if (this.running) this.#open(); };
    this.timer = this.deps.setTimeout(retry, this.policy.nextDelay(now, now));
  }
}
