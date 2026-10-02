// installed font families for the clock's font picker (issue #26): GET /fonts/list?token=.
//
// the names come from each font file's own name table (ttf, otf, ttc/otc collections), read
// with a few small reads per file instead of the whole file (a cjk font is 20 MB). a file that
// cannot be parsed falls back to a family guessed from its file name. no powershell, no
// registry: only C:/Windows/Fonts and the per-user fonts folder are read, and only names leave.
import { promises as fs } from 'node:fs';
import path from 'node:path';

const FONT_EXT = /\.(ttf|otf|ttc|otc)$/i;
const HEAD_BYTES = 64 * 1024;         // a collection header and every table directory fit in this
const MAX_NAME_TABLE = 1024 * 1024;   // a name table larger than this is junk, not a font
const MAX_NAME_LEN = 100;
const CONCURRENCY = 16;
const CACHE_MS = 10 * 60 * 1000;      // fonts are installed rarely; a restart or 10 min picks one up
const STYLE_WORDS = /^(regular|normal|book|roman|bold|italic|oblique|light|medium|semibold|demibold|extrabold|ultrabold|black|heavy|thin|hairline|extralight|ultralight|semilight|demi|extra|ultra|semi)$/i;

/**
 * Finds the name table of every font in a font file's first bytes (one for a plain font, one
 * per font for a collection).
 *
 * @param {Buffer} head - the file's first bytes (the whole file works too)
 * @returns {Array<{offset: number, length: number}>} name table locations, from the file start;
 *   empty for a file that is not a font or is cut short
 * @example
 * nameTableRefs(fs.readFileSync('C:/Windows/Fonts/arial.ttf')); // [{ offset: 1234, length: 5678 }]
 */
export function nameTableRefs(head) {
  if (head.length < 12) return [];
  const tag = head.toString('latin1', 0, 4);
  if (tag !== 'ttcf') return nameRefAt(head, 0);
  const count = head.readUInt32BE(8);
  const refs = [];
  for (let i = 0; i < count && 12 + i * 4 + 4 <= head.length; i++) refs.push(...nameRefAt(head, head.readUInt32BE(12 + i * 4)));
  return refs;
}

/**
 * Reads one font's table directory and returns its name table's location.
 *
 * @param {Buffer} head - the file's first bytes
 * @param {number} at - where the font's table directory starts
 * @returns {Array<{offset: number, length: number}>} zero or one location
 */
function nameRefAt(head, at) {
  if (at + 12 > head.length) return [];
  const version = head.readUInt32BE(at);
  if (version !== 0x00010000 && version !== 0x4f54544f /* OTTO */ && version !== 0x74727565 /* true */) return [];
  const tables = head.readUInt16BE(at + 4);
  for (let i = 0; i < tables; i++) {
    const rec = at + 12 + i * 16;
    if (rec + 16 > head.length) return [];
    if (head.toString('latin1', rec, rec + 4) !== 'name') continue;
    const length = head.readUInt32BE(rec + 12);
    return length > 0 && length <= MAX_NAME_TABLE ? [{ offset: head.readUInt32BE(rec + 8), length }] : [];
  }
  return [];
}

/**
 * Decodes a name record's bytes: UTF-16 big endian, or Mac Roman (read as latin1) on platform 1.
 *
 * @param {Buffer} bytes - the string bytes
 * @param {number} platform - the record's platform id
 * @returns {string} the text
 */
function decodeName(bytes, platform) {
  if (platform === 1) return bytes.toString('latin1');
  let s = '';
  for (let i = 0; i + 1 < bytes.length; i += 2) s += String.fromCharCode(bytes.readUInt16BE(i));
  return s;
}

/**
 * Ranks a name record: lower is better. English Windows names first, then other Windows names,
 * then Unicode-platform names, then Mac names.
 *
 * @param {number} platform - platform id
 * @param {number} language - language id
 * @returns {number} the rank; Infinity for a record this parser does not read
 */
function rank(platform, language) {
  if (platform === 3) return language === 0x409 ? 0 : 1;
  if (platform === 0) return 2;
  if (platform === 1) return language === 0 ? 3 : 4;
  return Infinity;
}

/**
 * Tells whether a decoded family name can be shown and used as a css font-family.
 *
 * @param {string} name - the decoded name
 * @returns {boolean} true for 1 to 100 printable characters
 */
const usableName = (name) => name.length > 0 && name.length <= MAX_NAME_LEN && !/[\u0000-\u001f\u007f]/.test(name);

/**
 * Picks a font's family name from its name table: the typographic family (name id 16) when the
 * font has one, else the legacy family (id 1), in the best-ranked language.
 *
 * @param {Buffer} table - the name table
 * @returns {string|null} the family, null when the table has no usable family name
 */
export function familyFromNameTable(table) {
  if (table.length < 6) return null;
  const count = table.readUInt16BE(2), strings = table.readUInt16BE(4);
  let best = null;
  for (let i = 0; i < count; i++) {
    const rec = 6 + i * 12;
    if (rec + 12 > table.length) break;
    const platform = table.readUInt16BE(rec), language = table.readUInt16BE(rec + 4), id = table.readUInt16BE(rec + 6);
    if (id !== 1 && id !== 16) continue;
    const score = (id === 16 ? 0 : 10) + rank(platform, language);
    if (!Number.isFinite(score) || (best && best.score <= score)) continue;
    const start = strings + table.readUInt16BE(rec + 10), end = start + table.readUInt16BE(rec + 8);
    if (end > table.length) continue;
    const name = decodeName(table.subarray(start, end), platform).trim();
    if (usableName(name)) best = { score, name };
  }
  return best ? best.name : null;
}

/**
 * Reads the family names of every font in a font file held in memory.
 *
 * @param {Buffer} buf - the whole font file
 * @returns {string[]} family names, one per font that has one; never throws
 * @example
 * familyNames(fs.readFileSync('C:/Windows/Fonts/cambria.ttc')); // ['Cambria', 'Cambria Math']
 */
export function familyNames(buf) {
  try {
    return nameTableRefs(buf)
      .map(/** @param {{offset: number, length: number}} r - a name table @returns {string|null} its family */ (r) => familyFromNameTable(buf.subarray(r.offset, r.offset + r.length)))
      .filter(/** @param {string|null} n - a family @returns {boolean} found */ (n) => n !== null);
  } catch { return []; }
}

/**
 * Reads the family names of every font in a font file on disk, with a few small reads.
 *
 * @param {string} file - the font file
 * @returns {Promise<string[]>} family names; empty for a file that is not a font or cannot be read
 */
async function familyNamesOfFile(file) {
  let fh;
  try {
    fh = await fs.open(file, 'r');
    const head = Buffer.alloc(HEAD_BYTES);
    const { bytesRead } = await fh.read(head, 0, HEAD_BYTES, 0);
    const names = [];
    for (const r of nameTableRefs(head.subarray(0, bytesRead))) {
      const table = Buffer.alloc(r.length);
      const got = await fh.read(table, 0, r.length, r.offset);
      const name = familyFromNameTable(table.subarray(0, got.bytesRead));
      if (name) names.push(name);
    }
    return names;
  } catch { return []; } finally { await fh?.close().catch(/** @returns {void} a failed close leaves nothing to do */ () => {}); }
}

/**
 * Guesses a family name from a font's file name: no extension, no style suffix, CamelCase split.
 *
 * @param {string} file - a file name, e.g. 'JetBrainsMono-BoldItalic.ttf'
 * @returns {string} the guess, e.g. 'Jet Brains Mono'; empty for a name with nothing left
 * @example
 * familyFromFileName('Inter-Regular.otf'); // 'Inter'
 */
export function familyFromFileName(file) {
  const base = path.basename(file).replace(/\.[^.]*$/, '');
  const words = base.replace(/([a-z])([A-Z])/g, '$1 $2').split(/[\s_-]+/).filter(Boolean);
  while (words.length > 1 && STYLE_WORDS.test(words[words.length - 1])) words.pop();
  const name = words.join(' ');
  return usableName(name) ? name : '';
}

/**
 * Runs an async function over items, at most `limit` at a time.
 *
 * @template T, R
 * @param {T[]} items - the inputs
 * @param {number} limit - how many run at once
 * @param {(item: T) => Promise<R>} fn - the work
 * @returns {Promise<R[]>} the results, in input order
 */
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  /**
   * Takes the next item until none is left.
   *
   * @returns {Promise<void>} resolves when the queue is empty
   */
  const worker = async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i]); } };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/**
 * Lists the font families installed in some folders.
 *
 * @param {string[]} dirs - font folders; a missing one is skipped
 * @returns {Promise<string[]>} family names, sorted case-blind, each once (first spelling wins)
 * @example
 * await listFontFamilies(systemFontDirs(process.env)); // ['Arial', 'Bahnschrift', ...]
 */
export async function listFontFamilies(dirs) {
  const files = [];
  for (const dir of dirs) {
    let names;
    try { names = await fs.readdir(dir); } catch { continue; }
    for (const n of names) if (FONT_EXT.test(n)) files.push(path.join(dir, n));
  }
  const found = await mapLimit(files, CONCURRENCY, /** @param {string} f - a font file @returns {Promise<string[]>} its families, or a file-name guess */ async (f) => {
    const names = await familyNamesOfFile(f);
    if (names.length) return names;
    const guess = familyFromFileName(f);
    return guess ? [guess] : [];
  });
  const byKey = new Map();
  for (const name of found.flat()) if (!byKey.has(name.toLowerCase())) byKey.set(name.toLowerCase(), name);
  return [...byKey.values()].sort(/** @param {string} a - a family @param {string} b - another @returns {number} case-blind order */ (a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' }));
}

/**
 * Names the folders Windows installs fonts into: the system one and the per-user one.
 *
 * @param {Record<string, string|undefined>} env - process.env
 * @returns {string[]} the folders
 * @example
 * systemFontDirs(process.env); // ['C:\\Windows\\Fonts', 'C:\\Users\\you\\AppData\\Local\\Microsoft\\Windows\\Fonts']
 */
export function systemFontDirs(env) {
  const dirs = [path.win32.join(env.WINDIR || env.SystemRoot || 'C:\\Windows', 'Fonts')];
  if (env.LOCALAPPDATA) dirs.push(path.win32.join(env.LOCALAPPDATA, 'Microsoft', 'Windows', 'Fonts'));
  return dirs;
}

/**
 * Sends a JSON answer.
 *
 * @param {import('node:http').ServerResponse} res - the response
 * @param {number} status - http status
 * @param {object} body - the JSON body
 * @param {Record<string, string>} headers - extra headers (cors)
 * @returns {void}
 */
function sendJson(res, status, body, headers) {
  res.writeHead(status, { ...headers, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

/**
 * Builds the http handler for GET /fonts/list: `{ families: string[] }`, cached for 10 minutes.
 *
 * @param {{tokenOk: (token: unknown) => boolean, dirs: () => string[], origins: Set<string>, log?: (msg: string) => void}} o -
 *   tokenOk: the companion's constant-time token check; dirs: the font folders, read when the
 *   cache is empty; origins: page origins that may read the answer (wallpaper engine's file://
 *   page reports "null"); log: where failures go
 * @returns {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => boolean}
 *   true when the request was this route's
 * @example
 * const fonts = createFontsRoute({ tokenOk, dirs: () => systemFontDirs(process.env), origins: ALLOWED_ORIGINS, log });
 * http.createServer((req, res) => { if (fonts(req, res)) return; ... });
 */
export function createFontsRoute({ tokenOk, dirs, origins, log = () => {} }) {
  let cached = null, cachedAt = 0;
  /**
   * Answers GET /fonts/list; leaves every other path to the next handler.
   *
   * @param {import('node:http').IncomingMessage} req - the request
   * @param {import('node:http').ServerResponse} res - the response
   * @returns {boolean} true when the request was this route's
   */
  return (req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname !== '/fonts/list') return false;
    const origin = req.headers.origin;
    const cors = typeof origin === 'string' && origins.has(origin) ? { 'access-control-allow-origin': origin, vary: 'origin' } : {};
    if (req.method !== 'GET') { sendJson(res, 405, { error: 'use GET' }, { ...cors, allow: 'GET' }); return true; }
    if (!tokenOk(url.searchParams.get('token'))) { sendJson(res, 403, { error: 'bad token' }, cors); return true; }
    if (!cached || Date.now() - cachedAt > CACHE_MS) {
      cachedAt = Date.now();
      cached = Promise.resolve().then(/** @returns {Promise<string[]>} the folders' families */ () => listFontFamilies(dirs()));
    }
    const mine = cached;
    mine.then(
      /** @param {string[]} families - the list @returns {void} */ (families) => sendJson(res, 200, { families }, cors),
      /** @param {unknown} e - the failure @returns {void} */ (e) => {
        if (cached === mine) cached = null; // a failure is never cached
        log(`fonts: ${e instanceof Error ? e.message : String(e)}`);
        sendJson(res, 500, { error: 'could not list the installed fonts (see data/companion.log)' }, cors);
      });
    return true;
  };
}
