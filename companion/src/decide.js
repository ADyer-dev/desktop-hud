// waiting-on-you panel feed (issue #10): polls airhub's GET /api/decisions every 5 minutes by
// default (decisions change slowly; the widget's sheet sets 1..60 through the settings store, see
// pollMinutesFrom), validates the answer at this boundary, keeps the count and the 6 oldest items,
// and emits them for server.js to broadcast as { t: 'decide', online, count, items, checkedAt }.
// airhub being down is normal: the outage is logged once, the poll keeps its pace, and the panel
// shows "airhub offline" over the last good answer and its age. loopback reads need no login.
//   tests: node --test companion/src/decide.test.mjs
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { airhubUrl, openFixedPage } from './airhub.js';

/** The airhub decide page a click on the panel opens. Fixed: the page never names a url. */
export const PAGE_URL = 'https://hub.isru.dev/decide.html';
/** How often the feed asks airhub, in ms. */
export const POLL_MS = 5 * 60 * 1000;

/** The poll pace bounds the sheet setting is clamped to, in minutes. */
const POLL_MIN_MINUTES = 1;
const POLL_MAX_MINUTES = 60;
const DEFAULT_MINUTES = POLL_MS / 60000;

// the oldest item plus up to 5 next titles (the sheet's "titles" setting picks how many show)
const KEEP = 6;
const TEXT_MAX = 300;
const FETCH_TIMEOUT_MS = 10_000;
// an answer larger than this is not airhub talking
const BODY_MAX = 4 * 1024 * 1024;

/**
 * @typedef {{repo: string, number: number|null, title: string, question: string, recommendation: string, kind: string, createdAt: number|null}} Decision
 * createdAt in epoch ms, null when airhub sent no parsable date
 * @typedef {{online: boolean, count: number, items: Decision[], checkedAt: number|null}} DecideView
 * checkedAt: when airhub last gave a good answer, epoch ms; null before the first one
 * @typedef {{fetchJson?: (url: string) => Promise<unknown>, setTimeout?: (fn: () => void, ms: number) => unknown, clearTimeout?: (t: unknown) => void, spawn?: import('./airhub.js').SpawnFn, now?: () => number}} DecideDeps
 */

/**
 * Reads the poll pace the waiting-on-you sheet saved in the settings store.
 *
 * @param {unknown} settings - the store's `settings` value (the HUD's overrides)
 * @returns {number} decide_refresh_minutes when it is a finite number, otherwise the 5-minute default
 * @example
 * feed.setPollMinutes(pollMinutesFrom(store.data.settings));
 */
export function pollMinutesFrom(settings) {
  const v = settings && typeof settings === 'object' ? /** @type {Record<string, unknown>} */ (settings).decide_refresh_minutes : undefined;
  return typeof v === 'number' && Number.isFinite(v) ? v : DEFAULT_MINUTES;
}

/**
 * Tells whether a value is a plain object (not null, not an array).
 *
 * @param {unknown} v - any value
 * @returns {v is Record<string, unknown>} true for a non-array object
 */
const isObj = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Returns a trimmed string capped at TEXT_MAX characters, or '' for anything else.
 *
 * @param {unknown} v - any value
 * @returns {string} the capped string, '' when v is not a string
 */
const text = (v) => (typeof v === 'string' ? v.trim().slice(0, TEXT_MAX) : '');

/**
 * Validates one decision item.
 *
 * @param {unknown} d - one raw item from airhub's decisions array
 * @returns {Decision|null} the fields the panel reads, null when there is no title
 */
function validateDecision(d) {
  if (!isObj(d)) return null;
  const title = text(d.title);
  if (!title) return null;
  const at = typeof d.createdAt === 'string' ? Date.parse(d.createdAt) : NaN;
  return {
    repo: text(d.repo),
    number: Number.isInteger(d.number) ? /** @type {number} */ (d.number) : null,
    title,
    question: text(d.question) || title,
    recommendation: text(d.recommendation),
    kind: text(d.kind),
    createdAt: Number.isFinite(at) ? at : null,
  };
}

/**
 * Orders decisions oldest first; items without a date go last.
 *
 * @param {Decision} a - one decision
 * @param {Decision} b - another decision
 * @returns {number} negative when a comes first
 */
const oldestFirst = (a, b) => (a.createdAt ?? Infinity) - (b.createdAt ?? Infinity);

/**
 * Validates a GET /api/decisions answer at the companion boundary.
 *
 * @param {unknown} raw - the parsed JSON answer
 * @returns {{count: number, items: Decision[]}|null} the count of valid items and the 6 oldest,
 * oldest first; null when the answer has no decisions array
 * @example
 * const v = validateDecisions(await fetchJson(url));
 * if (v) render(v.count, v.items[0]);
 */
export function validateDecisions(raw) {
  if (!isObj(raw) || !Array.isArray(raw.decisions)) return null;
  const all = raw.decisions.map(validateDecision).filter(
    /** @param {Decision|null} d - one result @returns {d is Decision} kept when valid */ (d) => d !== null);
  all.sort(oldestFirst);
  return { count: all.length, items: all.slice(0, KEEP) };
}

/**
 * Builds the decisions api url from the configured airhub base url.
 *
 * @param {unknown} base - airhub.url from config.json
 * @returns {string} the base plus /api/decisions
 * @throws {Error} when base is not an http or https url; the message names the config key
 * @example
 * decisionsUrl('http://127.0.0.1:8790'); // 'http://127.0.0.1:8790/api/decisions'
 */
export function decisionsUrl(base) {
  return airhubUrl(base, '/api/decisions');
}

/**
 * Fetches a url and parses its JSON body.
 *
 * @param {string} url - the api url (decisionsUrl)
 * @returns {Promise<unknown>} the parsed body
 * @throws {Error} on a network failure, a 10 s timeout, a non-200 status ("HTTP 503"), a body
 * over 4 MiB or invalid JSON
 * @example
 * const raw = await fetchJson('http://127.0.0.1:8790/api/decisions');
 */
export async function fetchJson(url) {
  const res = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (res.status !== 200) { await res.body?.cancel(); throw new Error(`HTTP ${res.status}`); }
  const body = await res.text();
  if (body.length > BODY_MAX) throw new Error('answer too large');
  return JSON.parse(body);
}

/**
 * The airhub decisions poll. Emits 'changed' with a DecideView when the answer or the online
 * state changes.
 */
export class DecideFeed extends EventEmitter {
  /**
   * Creates the poll; nothing is fetched until start().
   *
   * @param {{url?: unknown}|undefined} cfg - the airhub block of config.json
   * @param {(line: string) => void} log - the companion log
   * @param {DecideDeps} [deps] - test seams; defaults are the real ones
   * @returns {DecideFeed} the idle poll
   * @example
   * const decide = new DecideFeed(cfg.airhub, log);
   * decide.on('changed', (v) => broadcast({ ...v, t: 'decide' }));
   * decide.start();
   */
  constructor(cfg, log, deps = {}) {
    super();
    this.log = log;
    this.deps = { fetchJson, setTimeout, clearTimeout, spawn, now: Date.now, ...deps };
    this.online = false;
    this.count = 0;
    /** @type {Decision[]} */
    this.items = [];
    /** @type {number|null} */
    this.checkedAt = null;
    this.pollMs = POLL_MS;
    this.timer = null;
    this.running = false;
    this.offlineLogged = false;
    this.url = null;
    this.configError = null;
    try { this.url = decisionsUrl(cfg?.url); } catch (e) { this.configError = e instanceof Error ? e.message : String(e); }
  }

  /**
   * Returns what the page needs: the online flag, the count, the 6 oldest items and the check time.
   *
   * @returns {DecideView} the latest view; count, items and checkedAt keep the last good answer while offline
   * @example
   * send(ws, { t: 'state', decide: decide.view() });
   */
  view() {
    return { online: this.online, count: this.count, items: this.items, checkedAt: this.checkedAt };
  }

  /**
   * Sets how often airhub is asked; a running feed replaces its pending poll at once.
   *
   * @param {unknown} minutes - the pace from the sheet; clamped to 1..60, anything not a finite number means 5
   * @returns {void}
   * @example
   * decide.setPollMinutes(pollMinutesFrom(store.data.settings));
   */
  setPollMinutes(minutes) {
    const m = typeof minutes === 'number' && Number.isFinite(minutes) ? Math.min(POLL_MAX_MINUTES, Math.max(POLL_MIN_MINUTES, Math.round(minutes))) : DEFAULT_MINUTES;
    const ms = m * 60000;
    if (ms === this.pollMs) return;
    this.pollMs = ms;
    if (!this.running || this.timer === null) return;
    this.deps.clearTimeout(this.timer);
    this.#schedule();
  }

  /**
   * Starts polling, or logs once why it cannot.
   *
   * @returns {Promise<void>} settles after the first poll
   * @example
   * decide.start();
   */
  async start() {
    if (this.configError) { this.log(`decide off: ${this.configError}`); return; }
    this.running = true;
    await this.#poll();
  }

  /**
   * Cancels the next poll.
   *
   * @returns {void}
   * @example
   * decide.stop();
   */
  stop() {
    this.running = false;
    this.deps.clearTimeout(this.timer);
    this.timer = null;
  }

  /**
   * Opens the airhub decide page in the default browser.
   *
   * @returns {boolean} true once the launch is handed to explorer
   * @remarks The url is the fixed PAGE_URL, so a client can never make the companion launch
   * anything else.
   * @example
   * send(ws, { t: 'decide.opened', ok: decide.openPage() });
   */
  openPage() {
    return openFixedPage(this.deps.spawn, PAGE_URL);
  }

  /**
   * Fetches once, applies the answer or the failure, and schedules the next poll.
   *
   * @returns {Promise<void>} settles once the answer is applied
   */
  async #poll() {
    this.timer = null;
    if (!this.running) return;
    try {
      const v = validateDecisions(await this.deps.fetchJson(/** @type {string} */ (this.url)));
      if (!v) throw new Error('not a decisions answer');
      this.#apply(v);
    } catch (e) {
      this.#offline(e instanceof Error ? e.message : String(e));
    }
    if (!this.running) return;
    this.#schedule();
  }

  /**
   * Schedules the next poll at the current pace.
   *
   * @returns {void}
   */
  #schedule() {
    /**
     * Runs the next poll.
     *
     * @returns {Promise<void>} settles once that poll is applied
     */
    const next = () => this.#poll();
    this.timer = this.deps.setTimeout(next, this.pollMs);
  }

  /**
   * Takes a good answer and emits the view, so the page always knows when airhub last answered.
   *
   * @param {{count: number, items: Decision[]}} v - the validated answer
   * @returns {void}
   */
  #apply(v) {
    if (!this.online) this.log(`decide: airhub connected (${v.count} waiting)`);
    this.online = true;
    this.offlineLogged = false;
    this.count = v.count;
    this.items = v.items;
    this.checkedAt = this.deps.now();
    this.emit('changed', this.view());
  }

  /**
   * Marks the feed offline and logs the first failure of an outage.
   *
   * @param {string} reason - why the poll failed
   * @returns {void}
   */
  #offline(reason) {
    const announce = this.online || !this.offlineLogged;
    this.online = false;
    if (!this.offlineLogged) {
      this.log(`decide: airhub offline (${reason}), polling quietly every ${this.pollMs / 60000} min`);
      this.offlineLogged = true;
    }
    if (announce) this.emit('changed', this.view());
  }
}
