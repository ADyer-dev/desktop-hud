// Per-widget config api (issue #11): the values a widget's settings sheet edits that live in
// companion/config.json rather than the store (calendar ics urls, the github token).
//
//   GET /widget-config/<section>?token=   -> { section, values }; every secret field is { set: true|false }
//   PUT /widget-config/<section>?token=   json body of fields to change -> the same masked shape
//
// A secret is write-only: it never leaves the companion and never reaches the log. A PUT that
// leaves a secret out, or sends back the masked { set } object it was given, keeps the stored
// value; an empty string or empty list clears it. Only the sections and fields declared in
// SECTIONS can be read or written, so the companion token and every other key of config.json
// stay out of reach. Writes go to a temp file that is then renamed over config.json.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { effectiveSources, maskSources, checkSources } from './calendar-sources.js';

/**
 * @typedef {{type: 'string'|'strings'|'urls'|'number'|'bool'|'map'|'custom', secret?: boolean, min?: number, max?: number,
 *   mask?: (v: unknown) => unknown, check?: (v: unknown, current: unknown) => unknown,
 *   derive?: (section: Record<string, unknown>) => unknown, also?: Record<string, unknown>}} FieldSpec
 *   A 'custom' field brings its own rules: mask (what a page sees; for a field that holds secrets
 *   inside it), check (validates a new value against the stored one; throws an Error whose message
 *   names the field, never a value), derive (its value while config.json has none, from the raw
 *   section) and also (fields written along with it when the patch does not set them)
 * @typedef {Record<string, FieldSpec>} SectionSpec
 */

/**
 * The config.json sections a widget may read and write, field by field.
 *
 * @type {Record<string, SectionSpec>}
 * @remarks Add a section here when a widget's sheet needs a config.json value; mark anything a
 *   stranger could use (urls with a key in them, tokens) secret. The companion re-reads the
 *   calendar section by itself (server.js watches config.json); other sections apply on restart.
 */
export const SECTIONS = {
  calendar: {
    icsUrls: { type: 'urls', secret: true }, // google's "secret address in ical format" (before sources)
    refreshMinutes: { type: 'number', min: 1, max: 1440 },
    // the sheet's calendar list (calendar-sources.js): each source's address is a secret. until
    // the first save it reads as the migrated icsUrls; that save empties icsUrls
    sources: {
      type: 'custom', secret: true, mask: maskSources, check: checkSources,
      derive: /** @param {Record<string, unknown>} section - the raw calendar section @returns {unknown} the migrated list */ (section) => effectiveSources(section),
      also: { icsUrls: [] },
    },
  },
  github: {
    token: { type: 'string', secret: true },
    repos: { type: 'strings' },
    labels: { type: 'strings' },
    repoHints: { type: 'map' },
  },
};

const MAX_BODY = 64 * 1024;
const URL_SCHEMES = new Set(['http:', 'https:', 'webcal:']);

/** A refused or failed widget config request, with the http status to answer it with. */
export class WidgetConfigError extends Error {
  /**
   * Creates a widget config error.
   *
   * @param {number} status - http status: 400 bad input, 404 unknown section, 413/415 bad body, 500 file trouble
   * @param {string} message - actionable text; names fields, never their values
   */
  constructor(status, message) {
    super(message);
    this.name = 'WidgetConfigError';
    this.status = status;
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
 * Tells whether a secret field holds something.
 *
 * @param {unknown} v - the stored value
 * @returns {boolean} true for a non-empty string, list or object
 */
function hasValue(v) {
  if (typeof v === 'string') return v.trim() !== '';
  if (Array.isArray(v)) return v.length > 0;
  if (isObj(v)) return Object.keys(v).length > 0;
  return v != null && v !== false;
}

/**
 * Replaces every secret field of a section with { set: true|false }.
 *
 * @param {SectionSpec} spec - the section's fields
 * @param {Record<string, unknown>} values - the section's real values
 * @returns {Record<string, unknown>} the values a page may see
 * @example
 * maskSection(SECTIONS.calendar, { icsUrls: ['https://...'], refreshMinutes: 10 }); // { icsUrls: { set: true }, refreshMinutes: 10 }
 */
export function maskSection(spec, values) {
  const out = {};
  for (const [k, f] of Object.entries(spec)) {
    if (f.mask) { if (values[k] !== undefined) out[k] = f.mask(values[k]); continue; }
    out[k] = f.secret ? { set: hasValue(values[k]) } : values[k];
  }
  return out;
}

/**
 * Checks one field's new value against its spec.
 *
 * @param {string} name - the field name (used in the message)
 * @param {FieldSpec} f - the field's spec
 * @param {unknown} v - the new value
 * @returns {unknown} the value to store
 * @throws {WidgetConfigError} 400 naming the field and what it must be; the value itself is never quoted
 */
function checkField(name, f, v) {
  const bad = (what) => new WidgetConfigError(400, `${name} must be ${what}`);
  switch (f.type) {
    case 'string':
      if (typeof v !== 'string' || v.length > 4096) throw bad('a string of at most 4096 characters');
      return v.trim();
    case 'strings':
      if (!Array.isArray(v) || v.length > 100 || v.some((s) => typeof s !== 'string' || s.length > 512)) throw bad('a list of at most 100 strings');
      return v.map((s) => s.trim()).filter(Boolean);
    case 'urls': {
      if (!Array.isArray(v) || v.length > 50) throw bad('a list of at most 50 http, https or webcal urls');
      return v.map((s) => {
        let u = null;
        try { u = typeof s === 'string' && s.length <= 4096 ? new URL(s.trim()) : null; } catch { u = null; }
        if (!u || !URL_SCHEMES.has(u.protocol)) throw bad('a list of http, https or webcal urls');
        return s.trim();
      });
    }
    case 'number':
      if (typeof v !== 'number' || !Number.isFinite(v) || (f.min != null && v < f.min) || (f.max != null && v > f.max)) {
        throw bad(`a number from ${f.min ?? '-inf'} to ${f.max ?? 'inf'}`);
      }
      return v;
    case 'bool':
      if (typeof v !== 'boolean') throw bad('true or false');
      return v;
    case 'map':
      if (!isObj(v) || Object.keys(v).length > 100 || Object.entries(v).some(([k, s]) => k.length > 200 || typeof s !== 'string' || s.length > 1000)) {
        throw bad('an object of at most 100 string values');
      }
      return { ...v };
    default:
      throw new WidgetConfigError(500, `${name} has an unknown field type in widget-config.js`);
  }
}

/**
 * Works out what a PUT changes: validates every field and drops the secrets it keeps.
 *
 * @param {SectionSpec} spec - the section's fields
 * @param {Record<string, unknown>} current - the section's current values (unused today; kept for field rules that compare)
 * @param {unknown} patch - the request body
 * @returns {{values: Record<string, unknown>, changed: string[]}} the fields to write and their names
 * @throws {WidgetConfigError} 400 for a body that is not an object, an unknown field or a bad value
 * @example
 * applyPatch(SECTIONS.calendar, { icsUrls: [url] }, { refreshMinutes: 20 }); // { values: { refreshMinutes: 20 }, changed: ['refreshMinutes'] }
 */
export function applyPatch(spec, current, patch) {
  if (!isObj(patch)) throw new WidgetConfigError(400, 'the body must be a json object of fields to change');
  const values = {};
  for (const [k, v] of Object.entries(patch)) {
    if (!Object.hasOwn(spec, k)) throw new WidgetConfigError(400, `${k} is not a field of this section; known: ${Object.keys(spec).join(', ')}`);
    const f = spec[k];
    if (f.check) {
      try { values[k] = f.check(v, isObj(current) ? current[k] : undefined); } catch (e) {
        throw new WidgetConfigError(400, e instanceof Error ? e.message : `${k} is not valid`);
      }
      continue;
    }
    if (f.secret && isObj(v) && 'set' in v) continue; // the masked echo of a GET: keep what is stored
    values[k] = checkField(k, f, v);
  }
  for (const k of Object.keys(values)) {
    const also = spec[k].also;
    if (also) for (const [ak, av] of Object.entries(also)) if (!Object.hasOwn(patch, ak)) values[ak] = av;
  }
  return { values, changed: Object.keys(values) };
}

/**
 * Reads config.json, BOM tolerated.
 *
 * @param {string} file - path of config.json
 * @returns {Record<string, unknown>} the parsed file; {} when it does not exist
 * @throws {WidgetConfigError} 500 when the file is not valid json
 */
function readConfigFile(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) {
    if (e && e.code === 'ENOENT') return {};
    throw new WidgetConfigError(500, 'could not read companion/config.json; check its permissions');
  }
  try {
    const v = JSON.parse(text.replace(/^﻿/, ''));
    return isObj(v) ? v : {};
  } catch {
    throw new WidgetConfigError(500, 'companion/config.json is not valid json; fix it by hand, then try again');
  }
}

/**
 * Reads one section's values: config.json over the defaults, only the fields the spec declares.
 *
 * @param {string} file - path of config.json
 * @param {string} name - section name
 * @param {SectionSpec} spec - the section's fields
 * @param {Record<string, unknown>} defaults - config.js DEFAULTS (the whole object)
 * @returns {Record<string, unknown>} field -> value
 * @throws {WidgetConfigError} 500 when config.json is unreadable
 */
export function readSection(file, name, spec, defaults) {
  const fromFile = readConfigFile(file)[name];
  const fromDefaults = isObj(defaults) ? defaults[name] : undefined;
  const out = {};
  for (const [k, f] of Object.entries(spec)) {
    if (isObj(fromFile) && Object.hasOwn(fromFile, k)) out[k] = f.derive ? f.derive(fromFile) : fromFile[k];
    else if (f.derive) out[k] = f.derive(isObj(fromFile) ? fromFile : {});
    else if (isObj(fromDefaults) && Object.hasOwn(fromDefaults, k)) out[k] = fromDefaults[k];
  }
  return out;
}

/**
 * Writes changed fields into one section of config.json: a temp file next to it, then a rename.
 *
 * @param {string} file - path of config.json
 * @param {string} name - section name
 * @param {Record<string, unknown>} values - checked field values (applyPatch)
 * @returns {void}
 * @throws {WidgetConfigError} 500 when the file is not json or cannot be written; the file is left as it was
 * @remarks Read, merge and write run in one synchronous stretch, so two requests cannot interleave.
 * @example
 * writeSection(path.join(ROOT, 'config.json'), 'calendar', { refreshMinutes: 30 });
 */
export function writeSection(file, name, values) {
  const all = readConfigFile(file);
  all[name] = { ...(isObj(all[name]) ? all[name] : {}), ...values };
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(tmp, JSON.stringify(all, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch {
    try { fs.rmSync(tmp, { force: true }); } catch { /* nothing left to clean */ }
    throw new WidgetConfigError(500, 'could not write companion/config.json; check that it is not read-only or locked');
  }
}

/**
 * Writes a json response.
 *
 * @param {import('node:http').ServerResponse} res - the response
 * @param {number} status - http status
 * @param {object} body - json body
 * @param {Record<string, string>} headers - extra headers (cors)
 * @returns {void}
 */
function sendJson(res, status, body, headers) {
  res.writeHead(status, { ...headers, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

/**
 * Reads a request body up to a size limit.
 *
 * @param {import('node:http').IncomingMessage} req - the request
 * @returns {Promise<string>} the body text
 * @throws {WidgetConfigError} 413 past MAX_BODY
 */
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', /** @param {Buffer} c - a chunk @returns {void} */ (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(new WidgetConfigError(413, `the body is over ${MAX_BODY / 1024} KB`)); req.pause(); return; }
      chunks.push(c);
    });
    req.on('end', /** @returns {void} */ () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', /** @returns {void} */ () => reject(new WidgetConfigError(400, 'the request body could not be read')));
  });
}

/**
 * Builds the http handler for GET and PUT /widget-config/<section> (and its cors preflight).
 *
 * @param {{tokenOk: (token: unknown) => boolean, file: string, origins: Set<string>, defaults: Record<string, unknown>,
 *   sections?: Record<string, SectionSpec>, log?: (msg: string) => void, onChange?: (name: string, fields: string[]) => void}} o -
 *   tokenOk: the companion's constant-time token check (?token=); file: path of config.json;
 *   origins: page origins allowed to call it (wallpaper engine's file:// page reports "null");
 *   defaults: config.js DEFAULTS; sections: the allowlist (SECTIONS); log: field names only, never
 *   values; onChange: called after a write with the section and the changed field names
 * @returns {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => boolean}
 *   a handler that answers and returns true for a /widget-config/ path, and returns false otherwise
 * @example
 * const widgetConfig = createWidgetConfigRoute({ tokenOk, file: path.join(ROOT, 'config.json'), origins: ALLOWED_ORIGINS, defaults: DEFAULTS, log });
 * http.createServer((req, res) => { if (widgetConfig(req, res)) return; ... });
 */
export function createWidgetConfigRoute({ tokenOk, file, origins, defaults, sections = SECTIONS, log = () => {}, onChange = () => {} }) {
  return (req, res) => {
    const url = new URL(req.url, 'http://x');
    const m = /^\/widget-config\/([^/]*)$/.exec(url.pathname);
    if (!m) return false;
    // every answer but a PUT that reaches readBody leaves the body unread: drain it, or the
    // client sees a reset instead of the answer
    if (req.method !== 'PUT') req.resume();
    const origin = req.headers.origin;
    if (typeof origin === 'string' && !origins.has(origin)) { sendJson(res, 403, { error: 'origin not allowed' }, {}); return true; }
    const cors = typeof origin === 'string' ? { 'access-control-allow-origin': origin, vary: 'origin' } : {};
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { ...cors, 'access-control-allow-methods': 'GET, PUT, OPTIONS', 'access-control-allow-headers': 'content-type', 'access-control-max-age': '600' });
      res.end();
      return true;
    }
    if (req.method !== 'GET' && req.method !== 'PUT') { sendJson(res, 405, { error: 'use GET or PUT' }, { ...cors, allow: 'GET, PUT' }); return true; }
    if (!tokenOk(url.searchParams.get('token'))) { sendJson(res, 403, { error: 'bad token' }, cors); return true; }
    const name = m[1];
    const spec = Object.hasOwn(sections, name) ? sections[name] : null;
    if (!spec) { sendJson(res, 404, { error: `no widget config section "${name.slice(0, 40)}"; known: ${Object.keys(sections).join(', ')}` }, cors); return true; }

    /**
     * Answers a failure: a WidgetConfigError with its status, anything else as a logged 500.
     *
     * @param {unknown} e - the failure
     * @returns {void}
     */
    const fail = (e) => {
      if (req.readableEnded === false && !(e instanceof WidgetConfigError && e.status === 413)) req.resume();
      // an oversized body is not drained: the answer closes the connection, so no client reuses it
      if (e instanceof WidgetConfigError && e.status === 413) { sendJson(res, 413, { error: e.message }, { ...cors, connection: 'close' }); res.on('finish', /** @returns {void} */ () => req.destroy()); return; }
      if (e instanceof WidgetConfigError) { sendJson(res, e.status, { error: e.message }, cors); return; }
      log(`widget-config: ${name}: ${e instanceof Error ? e.name : 'error'}`);
      sendJson(res, 500, { error: 'could not handle the widget config request (see data/logs/companion.log)' }, cors);
    };

    /**
     * Answers with the section's masked values.
     *
     * @returns {void}
     */
    const reply = () => sendJson(res, 200, { section: name, values: maskSection(spec, readSection(file, name, spec, defaults)) }, cors);

    if (req.method === 'GET') {
      try { reply(); } catch (e) { fail(e); }
      return true;
    }
    if (!/^application\/json\b/i.test(String(req.headers['content-type'] || ''))) { fail(new WidgetConfigError(415, 'send the body as application/json')); return true; }
    readBody(req).then(/** @param {string} text - the body @returns {void} */ (text) => {
      let patch;
      try { patch = JSON.parse(text); } catch { throw new WidgetConfigError(400, 'the body is not valid json'); }
      const { values, changed } = applyPatch(spec, readSection(file, name, spec, defaults), patch);
      if (changed.length) {
        writeSection(file, name, values);
        log(`widget-config: ${name} updated (${changed.join(', ')})`);
        onChange(name, changed);
      }
      reply();
    }).catch(fail);
    return true;
  };
}
