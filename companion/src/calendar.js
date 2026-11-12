import ical from 'node-ical';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { effectiveSources, fetchIcs, isIcsAddress, CalendarFetchError } from './calendar-sources.js';

const DAY = 86400000;

// google's ics export carries a meeting's meet link up to three ways: an X-GOOGLE-CONFERENCE
// property (node-ical drops the "X-" and stores it as GOOGLE-CONFERENCE), the location, and a
// "Join with Google Meet: …" line in the description. the first hit wins, in that order.
// only meet.google.com links are kept: the widget hands an event id back and the companion
// launches the stored url in the browser, so the url must be nothing but a meet link
// (no commas either: explorer.exe splits its command line on them). the query string is
// kept because ?authuser=N picks the google account when several are signed in.
const MEET_URL = /https:\/\/meet\.google\.com\/[A-Za-z0-9][A-Za-z0-9/_-]*(?:\?[A-Za-z0-9=&_.%-]*)?/;
const MEET_ONLY = new RegExp(`^${MEET_URL.source}$`);

/**
 * Reads a node-ical property, stored either as a string or as { params, val } when it had parameters.
 *
 * @param {unknown} v - the property
 * @returns {string} its text; '' when missing
 */
const text = (v) => String(v?.val ?? v ?? '');

/**
 * Finds the google meet link of one occurrence: an overridden instance (src) may carry its own,
 * otherwise the master event's (ev) applies.
 *
 * @param {Record<string, unknown>} src - the occurrence's own properties (the master, or an override)
 * @param {Record<string, unknown>} ev - the master event
 * @returns {string} the meet url; '' when the event has no google meet
 */
function meetLink(src, ev) {
  const fields = [src['GOOGLE-CONFERENCE'], ev['GOOGLE-CONFERENCE'], src.location, src.description, ev.description];
  for (const f of fields) {
    const m = text(f).match(MEET_URL);
    if (m) return m[0];
  }
  return '';
}

/**
 * Expands one VEVENT (including RRULE recurrences, EXDATEs and overridden instances) into
 * concrete occurrences inside [from, to).
 *
 * @param {Record<string, unknown>} ev - a node-ical VEVENT
 * @param {Date} from - window start
 * @param {Date} to - window end (exclusive)
 * @returns {Array<{id: string, title: string, location: string, start: number, end: number, allDay: boolean, meet: string}>} the occurrences
 */
function occurrences(ev, from, to) {
  const durationMs = ev.end ? ev.end - ev.start : (ev.datetype === 'date' ? DAY : 0);
  const allDay = ev.datetype === 'date';
  const out = [];
  const push = (start, src = ev) => {
    const s = new Date(start);
    out.push({
      id: `${ev.uid}@${s.toISOString()}`,
      title: String(src.summary?.val ?? src.summary ?? '(no title)'),
      location: String(src.location?.val ?? src.location ?? ''),
      start: s.getTime(),
      end: src.end && src !== ev ? new Date(src.end).getTime() : s.getTime() + durationMs,
      allDay,
      meet: meetLink(src, ev), // '' = not a google meet; the widget makes rows with one clickable
    });
  };

  if (!ev.rrule) {
    if (ev.start < to && new Date(ev.start.getTime() + durationMs) > from) push(ev.start);
    return out;
  }
  const exdates = new Set(Object.values(ev.exdate || {}).map((d) => new Date(d).toISOString().slice(0, 10)));
  for (const date of ev.rrule.between(new Date(from.getTime() - durationMs), to, true)) {
    const key = date.toISOString().slice(0, 10);
    if (exdates.has(key)) continue;
    const override = ev.recurrences?.[key];
    if (override) {
      if (override.status !== 'CANCELLED') push(override.start, override);
    } else {
      push(date);
    }
  }
  return out;
}

/**
 * @typedef {import('./calendar-sources.js').CalendarSource} CalendarSource
 * @typedef {{total: number, enabled: number, lastSync: number, syncing: boolean, errors: Array<{id: string, name: string, error: string}>}} CalendarStatus
 * @typedef {(url: string, init: object) => Promise<{ok: boolean, status: number, text: () => Promise<string>}>} FetchImpl
 */

/**
 * Parses ics text into node-ical's object map.
 *
 * @param {string} ics - the calendar text
 * @returns {Record<string, unknown>} node-ical's components by uid
 * @throws {CalendarFetchError} when the text is not a readable calendar
 */
function parse(ics) {
  try { return ical.sync.parseICS(ics); } catch {
    throw new CalendarFetchError('The calendar file could not be read; it may be damaged. Copy the secret address again.');
  }
}

/**
 * Lists the VEVENTs of a parsed calendar that are not cancelled.
 *
 * @param {Record<string, unknown>} data - node-ical's components
 * @returns {Array<Record<string, unknown>>} the events
 */
const veventsOf = (data) => Object.values(data).filter((ev) => ev && ev.type === 'VEVENT' && ev.start && ev.status !== 'CANCELLED');

export class Calendar extends EventEmitter {
  /**
   * Creates the calendar feed.
   *
   * @param {{sources?: unknown, icsUrls?: unknown, refreshMinutes: number}} cfg - the calendar section of config.json
   * @param {(msg: string) => void} log - the companion log; it never receives an address
   * @param {{fetchImpl?: FetchImpl}} [o] - fetchImpl: the fetch to download with (tests pass a fake)
   */
  constructor(cfg, log, { fetchImpl = globalThis.fetch } = {}) {
    super();
    this.cfg = cfg;
    this.log = log;
    this.fetchImpl = fetchImpl;
    this.events = [];
    this.timer = null;
    /** @type {Map<string, {ok: boolean, error: string, count: number}>} the last read of each source */
    this.results = new Map();
    /** @type {Map<string, {url: string, events: object[]}>} each source's last successful read, shown while a read fails */
    this.lastGood = new Map();
    this.lastSync = 0;
    this.syncing = false;
    this.gen = 0; // bumps on reconfigure, so a refresh that outlives its config is dropped
  }

  /**
   * Lists every source: the saved list, or the old icsUrls migrated.
   *
   * @returns {CalendarSource[]} the sources, enabled or not
   */
  get sources() { return effectiveSources(this.cfg); }

  /**
   * Tells whether at least one source is enabled.
   *
   * @returns {boolean} true when the widget has something to read
   */
  get configured() { return this.sources.some((s) => s.enabled); }

  /**
   * Starts reading the enabled sources now and every refreshMinutes.
   *
   * @returns {void}
   */
  start() {
    if (!this.configured) return;
    this.refresh();
    const minutes = Math.max(1, Number(this.cfg.refreshMinutes) || 10);
    this.timer = setInterval(/** @returns {void} */ () => { this.refresh(); }, minutes * 60000);
  }

  /**
   * Applies an edited calendar section without a companion restart (a restart would end every
   * terminal session). An emptied list clears the widget.
   *
   * @param {{sources?: unknown, icsUrls?: unknown, refreshMinutes: number}} cfg - the new calendar section
   * @returns {boolean} false when nothing changed
   */
  reconfigure(cfg) {
    if (JSON.stringify(cfg) === JSON.stringify(this.cfg)) return false;
    this.stop();
    this.cfg = cfg;
    this.gen++;
    const ids = new Set(this.sources.map((s) => s.id));
    for (const id of [...this.results.keys()]) if (!ids.has(id)) this.results.delete(id);
    for (const id of [...this.lastGood.keys()]) if (!ids.has(id)) this.lastGood.delete(id);
    if (this.configured) this.start();
    else {
      this.events = [];
      this.results.clear();
      this.lastGood.clear();
      this.syncing = false;
      this.emit('changed', this.events);
      this.emit('status', this.status());
    }
    return true;
  }

  /**
   * Reads one source: an http, https or webcal address, or a path to an exported .ics file
   * (hand-edited config.json only; the sheet accepts addresses).
   *
   * @param {string} url - the source's address or path
   * @returns {Promise<Record<string, unknown>>} node-ical's components
   * @throws {CalendarFetchError} with a plain-language reason that never quotes the address
   */
  async load(url) {
    if (isIcsAddress(url)) return parse(await fetchIcs(url, { fetchImpl: this.fetchImpl }));
    try { return await ical.async.parseFile(url); } catch {
      throw new CalendarFetchError('Could not read the calendar file on this PC. Check that the file still exists.');
    }
  }

  /**
   * Reads every enabled source once, tags each event with its source's id and color, and
   * announces the events ('changed') and the status ('status').
   *
   * @returns {Promise<void>} resolves when every source answered or failed
   */
  async refresh() {
    const gen = this.gen;
    const active = this.sources.filter((s) => s.enabled);
    const now = new Date();
    const from = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const to = new Date(now.getFullYear(), now.getMonth() + 3, 1);
    this.syncing = true;
    const reads = await Promise.all(active.map(/** @param {CalendarSource} s - a source @returns {Promise<{s: CalendarSource, events: object[], error: string}>} its events or its error */ async (s) => {
      try {
        const evs = veventsOf(await this.load(s.url)).flatMap((ev) => occurrences(ev, from, to));
        return { s, events: evs.map((e) => ({ ...e, id: `${s.id}/${e.id}`, source: s.id, color: s.color })), error: '' };
      } catch (e) {
        const error = e instanceof CalendarFetchError ? e.message : 'Could not read the calendar (see data/companion.log).';
        this.log(`calendar "${s.name}": ${e instanceof CalendarFetchError ? e.message : (e instanceof Error ? e.name : 'error')}`);
        return { s, events: [], error };
      }
    }));
    if (gen !== this.gen) return; // the config changed meanwhile; its own refresh is under way
    const all = [];
    for (const r of reads) {
      let events = r.events;
      if (!r.error) this.lastGood.set(r.s.id, { url: r.s.url, events });
      else {
        // a failed read (often a brief network drop) keeps the last good events, so the widget
        // does not go blank until the next refresh. a changed address never reuses the old events.
        const prev = this.lastGood.get(r.s.id);
        if (prev && prev.url === r.s.url) events = prev.events.map((e) => ({ ...e, color: r.s.color }));
      }
      all.push(...events);
      this.results.set(r.s.id, { ok: !r.error, error: r.error, count: events.length });
    }
    all.sort((a, b) => a.start - b.start);
    this.events = all;
    this.lastSync = Date.now();
    this.syncing = false;
    this.emit('changed', all);
    this.emit('status', this.status());
  }

  /**
   * Describes the feed for the sheet's status line.
   *
   * @returns {CalendarStatus} source counts, the time of the last finished read (0 = never) and
   *   the enabled sources whose last read failed, with plain-language reasons
   * @example
   * calendar.status(); // { total: 2, enabled: 2, lastSync: 1759312000000, syncing: false, errors: [] }
   */
  status() {
    const all = this.sources;
    const active = all.filter((s) => s.enabled);
    const errors = active.flatMap((s) => {
      const r = this.results.get(s.id);
      return r && !r.ok ? [{ id: s.id, name: s.name, error: r.error }] : [];
    });
    return { total: all.length, enabled: active.length, lastSync: this.lastSync, syncing: this.syncing, errors };
  }

  /**
   * Reads one calendar once without changing the widget: a saved source by id, or an address the
   * sheet has typed but not saved.
   *
   * @param {{id?: unknown, url?: unknown}} what - id of a saved source, or a typed http, https or webcal address
   * @returns {Promise<{ok: true, count: number}|{ok: false, error: string}>} the number of events in
   *   the feed, or a plain-language reason; never the address
   * @example
   * await calendar.test({ id: 'cal-1' }); // { ok: true, count: 42 }
   */
  async test(what) {
    let url;
    if (typeof what.id === 'string' && what.id) {
      const s = this.sources.find((x) => x.id === what.id);
      if (!s) return { ok: false, error: 'No saved calendar has that id. Close and reopen the settings, then try again.' };
      url = s.url;
    } else if (isIcsAddress(what.url)) url = String(what.url).trim();
    else return { ok: false, error: 'Paste the calendar\'s secret address first: it starts with https:// or webcal://.' };
    try {
      return { ok: true, count: veventsOf(await this.load(url)).length };
    } catch (e) {
      return { ok: false, error: e instanceof CalendarFetchError ? e.message : 'Could not read the calendar.' };
    }
  }

  /**
   * Opens the google meet of one of our own events in the default browser. The widget names an
   * event id, never a url, so nothing outside the parsed feeds can be launched; the stored link
   * is checked against the meet pattern again on the way out and passed as a single argv entry
   * with no shell.
   *
   * @param {string} id - the event id
   * @returns {boolean} false when the id is unknown (feed changed) or the event has no meet
   */
  open(id) {
    const ev = this.events.find((e) => e.id === id);
    if (!ev || !ev.meet || !MEET_ONLY.test(ev.meet)) return false;
    spawn('explorer.exe', [ev.meet], { detached: true, stdio: 'ignore' }).unref();
    this.log(`calendar: opened meet for "${ev.title}"`);
    return true;
  }

  /**
   * Stops the periodic reads.
   *
   * @returns {void}
   */
  stop() { clearInterval(this.timer); this.timer = null; }
}
