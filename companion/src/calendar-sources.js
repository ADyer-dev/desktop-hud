// Calendar sources (issue #13): the calendars the calendar widget reads, as config.json keeps
// them under calendar.sources:
//
//   { id, name, color, enabled, url }   url = the calendar's secret ics address (a secret)
//
// The widget's settings sheet edits this list through /widget-config/calendar (widget-config.js
// wires the functions below in as the `sources` field). Addresses are write-only: a page only
// ever sees { set: true|false }, and no message here quotes an address. A config.json written
// before sources existed has a plain calendar.icsUrls list; it reads as sources (effectiveSources)
// until the sheet first saves, and that save moves the addresses into sources.
import crypto from 'node:crypto';

/** Colors given to sources in order: distinct on the dark glass of the hud. */
export const PALETTE = ['#7aa2f7', '#9ece6a', '#e0af68', '#f7768e', '#bb9af7', '#7dcfff', '#ff9e64', '#c0caf5'];

const MAX_SOURCES = 50;
const MAX_NAME = 80;
const ID_RE = /^[A-Za-z0-9-]{1,40}$/;
const COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const SCHEMES = new Set(['http:', 'https:', 'webcal:']);

/**
 * @typedef {{id: string, name: string, color: string, enabled: boolean, url: string}} CalendarSource
 * @typedef {{id: string, name: string, color: string, enabled: boolean, url: {set: boolean}}} MaskedSource
 */

/** A source list the sheet sent that cannot be stored; the message names the entry, never a value. */
export class SourceError extends Error {
  /**
   * Creates a source error.
   *
   * @param {string} message - what is wrong and with which entry
   */
  constructor(message) {
    super(message);
    this.name = 'SourceError';
  }
}

/** A calendar that could not be read, with a plain-language reason that never quotes its address. */
export class CalendarFetchError extends Error {
  /**
   * Creates a fetch error.
   *
   * @param {string} message - what went wrong and what to do about it
   */
  constructor(message) {
    super(message);
    this.name = 'CalendarFetchError';
  }
}

/**
 * Tells whether a value is a plain object (not null, not an array).
 *
 * @param {unknown} v - any value
 * @returns {v is Record<string, unknown>} true for a plain object
 */
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * Tells whether a string is an address the companion may download a calendar from.
 *
 * @param {unknown} s - the candidate
 * @returns {boolean} true for an http, https or webcal url
 * @example
 * isIcsAddress('webcal://p42-caldav.icloud.com/published/2/abc'); // true
 */
export function isIcsAddress(s) {
  if (typeof s !== 'string' || s.length > 4096) return false;
  try { return SCHEMES.has(new URL(s.trim()).protocol); } catch { return false; }
}

/**
 * Names a calendar after its provider, read from the address's host.
 *
 * @param {string} url - the calendar's address
 * @param {number} index - its place in the list (0-based), for the fallback name
 * @returns {string} 'Google Calendar', 'Outlook', 'iCloud' or 'Calendar <index + 1>'
 * @example
 * guessName('https://calendar.google.com/calendar/ical/x/basic.ics', 0); // 'Google Calendar'
 */
export function guessName(url, index) {
  let host = '';
  try { host = new URL(String(url)).hostname.toLowerCase(); } catch { host = ''; }
  if (/(^|\.)google\.com$/.test(host)) return 'Google Calendar';
  if (/(^|\.)(outlook\.com|office365\.com|office\.com|live\.com|hotmail\.com)$/.test(host)) return 'Outlook';
  if (/(^|\.)(icloud\.com|me\.com)$/.test(host)) return 'iCloud';
  return `Calendar ${index + 1}`;
}

/**
 * Makes a name unique within a list by numbering repeats ('Outlook', 'Outlook 2').
 *
 * @param {string} name - the wanted name
 * @param {Set<string>} taken - names already used; the result is added to it
 * @returns {string} the name, numbered when it was taken
 */
function uniqueName(name, taken) {
  let out = name, n = 2;
  while (taken.has(out)) out = `${name} ${n++}`;
  taken.add(out);
  return out;
}

/**
 * Turns the old calendar.icsUrls list into sources, keeping every address in order.
 *
 * @param {unknown} urls - calendar.icsUrls as config.json has it
 * @returns {CalendarSource[]} one enabled source per address, ids cal-1, cal-2, ...
 * @example
 * sourcesFromUrls(['https://calendar.google.com/.../basic.ics']); // [{ id: 'cal-1', name: 'Google Calendar', ... }]
 */
export function sourcesFromUrls(urls) {
  if (!Array.isArray(urls)) return [];
  const taken = new Set();
  return urls.filter((u) => typeof u === 'string' && u.trim()).map((u, i) => ({
    id: `cal-${i + 1}`, name: uniqueName(guessName(u, i), taken), color: PALETTE[i % PALETTE.length], enabled: true, url: u.trim(),
  }));
}

/**
 * Makes a new source id that is not in use.
 *
 * @param {Set<string>} used - ids already in the list; the new id is added to it
 * @returns {string} e.g. 'cal-3f9a1c'
 */
function newId(used) {
  let id;
  do { id = `cal-${crypto.randomBytes(3).toString('hex')}`; } while (used.has(id));
  used.add(id);
  return id;
}

/**
 * Makes an id for a hand-edited entry without one: the same on every read of the same file, so
 * the status and the Test button can name the entry between reads.
 *
 * @param {number} index - the entry's place in the list (0-based)
 * @param {Set<string>} used - ids already in the list; the new id is added to it
 * @returns {string} 'cal-<index + 1>', or 'cal-<index + 1>-<n>' when that is taken
 */
function stableId(index, used) {
  let id = `cal-${index + 1}`, n = 2;
  while (used.has(id)) id = `cal-${index + 1}-${n++}`;
  used.add(id);
  return id;
}

/**
 * Reads the calendar section's sources: the saved list, or the old icsUrls migrated. A hand-edited
 * entry is repaired (missing id, name or enabled; a color that is not #rrggbb); one without an
 * address is dropped.
 *
 * @param {unknown} cal - the calendar section of config.json
 * @returns {CalendarSource[]} the sources to read, in order
 * @example
 * effectiveSources({ icsUrls: [url] }); // [{ id: 'cal-1', ..., url }]
 */
export function effectiveSources(cal) {
  if (!isObj(cal)) return [];
  if (!Array.isArray(cal.sources)) return sourcesFromUrls(cal.icsUrls);
  const used = new Set(cal.sources.filter(isObj).map((s) => s.id).filter((id) => typeof id === 'string' && ID_RE.test(id)));
  const seen = new Set();
  const out = [];
  cal.sources.forEach((s, i) => {
    if (!isObj(s) || typeof s.url !== 'string' || !s.url.trim()) return;
    const id = typeof s.id === 'string' && ID_RE.test(s.id) && !seen.has(s.id) ? s.id : stableId(i, used);
    seen.add(id);
    const name = typeof s.name === 'string' && s.name.trim() ? s.name.trim().slice(0, MAX_NAME) : guessName(s.url, i);
    out.push({ id, name, color: typeof s.color === 'string' && COLOR_RE.test(s.color) ? s.color : PALETTE[i % PALETTE.length], enabled: s.enabled !== false, url: s.url.trim() });
  });
  return out;
}

/**
 * Lists every source's address in order, for the old calendar.icsUrls field.
 *
 * @param {unknown} list - checked sources (checkSources output)
 * @returns {string[]} each source's address, a disabled one too; [] when there is no list
 * @remarks icsUrls is kept in step with sources so code that reads only icsUrls still finds
 *   every calendar. effectiveSources reads sources whenever it is a list, so no address is read twice.
 * @example
 * sourceUrls([{ id: 'a', name: 'A', color: '#000000', enabled: true, url: 'https://...' }]); // ['https://...']
 */
export function sourceUrls(list) {
  if (!Array.isArray(list)) return [];
  return list.filter((s) => isObj(s) && typeof s.url === 'string' && s.url.trim()).map((s) => s.url.trim());
}

/**
 * Replaces every source's address with { set } for a page to see.
 *
 * @param {unknown} list - sources (effectiveSources output)
 * @returns {MaskedSource[]|undefined} the masked list; undefined when there is no list
 * @example
 * maskSources([{ id: 'a', name: 'A', color: '#000000', enabled: true, url: 'https://...' }]); // [{ ..., url: { set: true } }]
 */
export function maskSources(list) {
  if (!Array.isArray(list)) return undefined;
  return list.filter(isObj).map((s) => ({ id: s.id, name: s.name, color: s.color, enabled: s.enabled, url: { set: typeof s.url === 'string' && s.url.trim() !== '' } }));
}

/**
 * Checks a source list the sheet sent and resolves kept addresses. A source's url may be a new
 * address (stored), or { set: true } / left out (the stored address of the source with that id is
 * kept). A source left out of the list is removed. A new source without an id gets one; one
 * without a name is named after its provider.
 *
 * @param {unknown} v - the list from the request body
 * @param {unknown} current - the stored sources (effectiveSources), whose addresses are kept
 * @returns {CalendarSource[]} the list to store
 * @throws {SourceError} for a value that is not a list, too many sources, or a bad entry; the
 *   message names the entry and field (e.g. sources[2].url), never a value
 * @example
 * checkSources([{ id: 'cal-1', name: 'Home', color: '#123456', enabled: true, url: { set: true } }], stored);
 */
export function checkSources(v, current) {
  if (!Array.isArray(v)) throw new SourceError('sources must be a list of calendars');
  if (v.length > MAX_SOURCES) throw new SourceError(`sources can hold at most ${MAX_SOURCES} calendars`);
  const stored = new Map((Array.isArray(current) ? current : []).filter(isObj).map((s) => [s.id, s]));
  const used = new Set(v.filter(isObj).map((s) => s.id).filter((id) => typeof id === 'string'));
  const ids = new Set();
  const names = new Set();
  return v.map((s, i) => {
    const at = `sources[${i}]`;
    if (!isObj(s)) throw new SourceError(`${at} must be an object with name, color, enabled and url`);
    let id;
    if (s.id === undefined) id = newId(used);
    else if (typeof s.id !== 'string' || !ID_RE.test(s.id)) throw new SourceError(`${at}.id must be 1 to 40 letters, digits or dashes`);
    else id = s.id;
    if (ids.has(id)) throw new SourceError(`${at}.id is used by another calendar in the list`);
    ids.add(id);

    let url;
    if (s.url === undefined || (isObj(s.url) && s.url.set === true)) {
      const prev = stored.get(id);
      if (!prev || typeof prev.url !== 'string' || !prev.url) throw new SourceError(`${at}.url is missing: paste the calendar's secret address`);
      url = prev.url;
    } else if (isIcsAddress(s.url)) url = String(s.url).trim();
    else throw new SourceError(`${at}.url must be an http, https or webcal address`);

    if (s.name !== undefined && (typeof s.name !== 'string' || s.name.length > MAX_NAME)) throw new SourceError(`${at}.name must be text of at most ${MAX_NAME} characters`);
    if (s.color !== undefined && (typeof s.color !== 'string' || !COLOR_RE.test(s.color))) throw new SourceError(`${at}.color must be a color like #7aa2f7`);
    if (s.enabled !== undefined && typeof s.enabled !== 'boolean') throw new SourceError(`${at}.enabled must be true or false`);
    const prev = stored.get(id);
    const typed = typeof s.name === 'string' ? s.name.trim() : '';
    const kept = typed || (prev && prev.name) || '';
    if (kept) names.add(kept);
    const name = kept || uniqueName(guessName(url, i), names);
    return { id, name, color: s.color || (prev && prev.color) || PALETTE[i % PALETTE.length], enabled: s.enabled ?? (prev ? prev.enabled !== false : true), url };
  });
}

/**
 * Explains a failed download in plain words.
 *
 * @param {unknown} e - what fetch threw
 * @param {number} timeoutMs - the time limit, for the message
 * @returns {string} the reason and what to do; never the address
 */
function networkMessage(e, timeoutMs) {
  const err = /** @type {{name?: string, code?: string, cause?: {code?: string}}} */ (isObj(e) || e instanceof Error ? e : {});
  if (err.name === 'TimeoutError' || err.name === 'AbortError') return `The calendar server did not answer within ${Math.round(timeoutMs / 1000)} s. Try again later.`;
  const code = (err.cause && err.cause.code) || err.code || '';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'Could not find that server. Check the address, and that this PC is online.';
  if (code === 'ECONNREFUSED' || code === 'ECONNRESET') return 'The calendar server refused the connection. Check the address.';
  if (/CERT|SSL|TLS/i.test(code)) return 'The calendar server\'s security certificate is not valid. Check the address.';
  return 'Could not download the calendar. Check the address and the internet connection.';
}

/**
 * Explains an http error status in plain words.
 *
 * @param {number} status - the http status
 * @returns {string} the reason and what to do
 */
function httpMessage(status) {
  if (status === 401 || status === 403) return `The calendar refused access (HTTP ${status}). The secret address may have been reset; copy it again.`;
  if (status === 404 || status === 410) return `No calendar at that address (HTTP ${status}). Copy the secret address again.`;
  return `The calendar server answered HTTP ${status}. Try again later.`;
}

/**
 * Downloads one calendar's ics text. webcal:// (iCloud, Outlook) is https underneath.
 *
 * @param {string} url - an http, https or webcal address
 * @param {{fetchImpl?: (url: string, init: object) => Promise<{ok: boolean, status: number, text: () => Promise<string>}>, timeoutMs?: number}} [o] -
 *   fetchImpl: the fetch to use (tests pass a fake); timeoutMs: time limit, default 20 s
 * @returns {Promise<string>} the calendar text
 * @throws {CalendarFetchError} with a plain-language reason that never quotes the address
 * @example
 * const text = await fetchIcs(source.url);
 */
export async function fetchIcs(url, { fetchImpl = globalThis.fetch, timeoutMs = 20000 } = {}) {
  const src = String(url).trim().replace(/^webcal:/i, 'https:');
  let res;
  try {
    res = await fetchImpl(src, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: 'text/calendar, text/plain;q=0.9, */*;q=0.5' }, redirect: 'follow' });
  } catch (e) {
    throw new CalendarFetchError(networkMessage(e, timeoutMs));
  }
  if (!res.ok) throw new CalendarFetchError(httpMessage(res.status));
  let text;
  try { text = await res.text(); } catch (e) { throw new CalendarFetchError(networkMessage(e, timeoutMs)); }
  if (!/BEGIN:VCALENDAR/i.test(text.slice(0, 4096))) {
    throw new CalendarFetchError('That address did not return a calendar file. Use the secret address in iCal (.ics) format, not the link to the calendar page.');
  }
  return text;
}
