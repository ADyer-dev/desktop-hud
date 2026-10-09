// unit tests for the installed-fonts route (fonts.js, issue #26): family names come from each font
// file's name table (ttf, otf, ttc), a file that cannot be parsed falls back to its file name,
// and the route answers GET /fonts/list with the token in its header only.
//   node --test companion/src/fonts.test.mjs
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { familyNames, familyFromFileName, listFontFamilies, systemFontDirs, createFontsRoute } from './fonts.js';
import { TOKEN_HEADER } from './http-auth.js';

/**
 * Encodes a string as UTF-16 big endian, the way Windows name records store it.
 *
 * @param {string} s - the text
 * @returns {Buffer} the bytes
 */
function utf16be(s) {
  const b = Buffer.alloc(s.length * 2);
  for (let i = 0; i < s.length; i++) b.writeUInt16BE(s.charCodeAt(i), i * 2);
  return b;
}

/**
 * Builds a name table from records.
 *
 * @param {Array<{platform: number, encoding: number, language: number, id: number, text: string}>} records - the name records
 * @returns {Buffer} the table
 */
function nameTable(records) {
  const strings = records.map((r) => (r.platform === 1 ? Buffer.from(r.text, 'latin1') : utf16be(r.text)));
  const head = Buffer.alloc(6 + records.length * 12);
  head.writeUInt16BE(0, 0);
  head.writeUInt16BE(records.length, 2);
  head.writeUInt16BE(head.length, 4);
  let off = 0;
  records.forEach((r, i) => {
    const at = 6 + i * 12;
    head.writeUInt16BE(r.platform, at); head.writeUInt16BE(r.encoding, at + 2); head.writeUInt16BE(r.language, at + 4);
    head.writeUInt16BE(r.id, at + 6); head.writeUInt16BE(strings[i].length, at + 8); head.writeUInt16BE(off, at + 10);
    off += strings[i].length;
  });
  return Buffer.concat([head, ...strings]);
}

/**
 * Builds one sfnt font (table directory plus a name table, and a dummy table before it).
 *
 * @param {Buffer} name - the name table
 * @param {number} [base] - where this font starts inside a larger file (a collection)
 * @param {string} [version] - the sfnt version tag: '\0\x01\0\0' for TrueType, 'OTTO' for CFF
 * @returns {Buffer} the font bytes, with table offsets counted from the file start
 */
function sfnt(name, base = 0, version = '\0\x01\0\0') {
  const dir = Buffer.alloc(12 + 2 * 16);
  dir.write(version, 0, 'latin1');
  dir.writeUInt16BE(2, 4);
  const dummy = Buffer.alloc(8);
  const dummyAt = base + dir.length, nameAt = dummyAt + dummy.length;
  dir.write('head', 12, 'latin1'); dir.writeUInt32BE(dummyAt, 12 + 8); dir.writeUInt32BE(dummy.length, 12 + 12);
  dir.write('name', 28, 'latin1'); dir.writeUInt32BE(nameAt, 28 + 8); dir.writeUInt32BE(name.length, 28 + 12);
  return Buffer.concat([dir, dummy, name]);
}

/**
 * Builds a TrueType collection of fonts.
 *
 * @param {Buffer[]} names - one name table per font
 * @returns {Buffer} the collection bytes
 */
function ttc(names) {
  const head = Buffer.alloc(12 + names.length * 4);
  head.write('ttcf', 0, 'latin1');
  head.writeUInt32BE(0x00010000, 4);
  head.writeUInt32BE(names.length, 8);
  const fonts = [];
  let at = head.length;
  names.forEach((n, i) => {
    head.writeUInt32BE(at, 12 + i * 4);
    const f = sfnt(n, at);
    fonts.push(f);
    at += f.length;
  });
  return Buffer.concat([head, ...fonts]);
}

const win = (id, text, language = 0x409) => ({ platform: 3, encoding: 1, language, id, text });

let dir, userDir;
before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-fonts-'));
  userDir = path.join(dir, 'user');
  fs.mkdirSync(userDir);
  fs.writeFileSync(path.join(dir, 'inter-bold.ttf'), sfnt(nameTable([win(1, 'Inter Bold'), win(16, 'Inter')])));
  fs.writeFileSync(path.join(dir, 'plain.otf'), sfnt(nameTable([win(1, 'Plain Sans')]), 0, 'OTTO'));
  fs.writeFileSync(path.join(dir, 'pair.ttc'), ttc([nameTable([win(1, 'Pair One')]), nameTable([win(1, 'Pair Two')])]));
  fs.writeFileSync(path.join(dir, 'Broken-Italic.ttf'), Buffer.from('not a font'));
  fs.writeFileSync(path.join(dir, 'readme.txt'), 'Inter is nice');
  fs.writeFileSync(path.join(userDir, 'mine.otf'), sfnt(nameTable([win(1, 'Plain Sans')]), 0, 'OTTO'));
  fs.writeFileSync(path.join(userDir, 'other.ttf'), sfnt(nameTable([win(1, 'Zeta Mono')])));
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('familyNames: the typographic family wins over the legacy one', () => {
  assert.deepEqual(familyNames(sfnt(nameTable([win(1, 'Segoe UI Semibold'), win(16, 'Segoe UI')]))), ['Segoe UI']);
});

test('familyNames: english windows names win over other languages and mac roman names', () => {
  const t = nameTable([{ platform: 1, encoding: 0, language: 0, id: 1, text: 'Mac Name' }, win(1, 'Deutsch', 0x407), win(1, 'English')]);
  assert.deepEqual(familyNames(sfnt(t)), ['English']);
  assert.deepEqual(familyNames(sfnt(nameTable([{ platform: 1, encoding: 0, language: 0, id: 1, text: 'Mac Only' }]))), ['Mac Only']);
  assert.deepEqual(familyNames(sfnt(nameTable([win(1, 'Nur Deutsch', 0x407)]))), ['Nur Deutsch']);
});

test('familyNames: a collection names every font in it; CFF fonts work too', () => {
  assert.deepEqual(familyNames(ttc([nameTable([win(1, 'A')]), nameTable([win(1, 'B')])])), ['A', 'B']);
  assert.deepEqual(familyNames(sfnt(nameTable([win(1, 'Cff')]), 0, 'OTTO')), ['Cff']);
});

test('familyNames: junk, truncated tables and control characters give no names, never a throw', () => {
  assert.deepEqual(familyNames(Buffer.from('nope')), []);
  assert.deepEqual(familyNames(Buffer.alloc(0)), []);
  assert.deepEqual(familyNames(sfnt(nameTable([win(1, 'Fine')])).subarray(0, 40)), []);
  assert.deepEqual(familyNames(sfnt(nameTable([win(1, 'Bad\u0000Name')]))), []);
});

test('familyFromFileName: drops the extension and a style suffix, splits CamelCase', () => {
  assert.equal(familyFromFileName('Broken-Italic.ttf'), 'Broken');
  assert.equal(familyFromFileName('JetBrainsMono-BoldItalic.ttf'), 'Jet Brains Mono');
  assert.equal(familyFromFileName('my_font_regular.otf'), 'my font');
  assert.equal(familyFromFileName('.ttf'), '');
});

test('listFontFamilies: every folder, parsed names, a file-name fallback, sorted and without repeats', async () => {
  const families = await listFontFamilies([dir, userDir, path.join(dir, 'missing')]);
  assert.deepEqual(families, ['Broken', 'Inter', 'Pair One', 'Pair Two', 'Plain Sans', 'Zeta Mono']);
});

test('systemFontDirs: the windows fonts folder and the per-user one', () => {
  const dirs = systemFontDirs({ WINDIR: 'C:\\Windows', LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' });
  assert.deepEqual(dirs.map((d) => d.replace(/\\/g, '/')), ['C:/Windows/Fonts', 'C:/Users/me/AppData/Local/Microsoft/Windows/Fonts']);
  assert.deepEqual(systemFontDirs({}).map((d) => d.replace(/\\/g, '/')), ['C:/Windows/Fonts']);
});

test('the real windows fonts folder lists Arial and Segoe UI', { skip: process.platform !== 'win32' }, async () => {
  const families = await listFontFamilies(systemFontDirs(process.env));
  assert.ok(families.includes('Arial'), 'Arial');
  assert.ok(families.includes('Segoe UI'), 'Segoe UI');
  assert.ok(!families.some((f) => /\.(ttf|otf|ttc)$/i.test(f)), 'no file names');
});

/**
 * Calls the route in a throwaway server.
 *
 * @param {(req: http.IncomingMessage, res: http.ServerResponse) => boolean} route - the handler
 * @param {string} url - the path and query
 * @param {RequestInit} [init] - fetch options
 * @returns {Promise<{status: number, body: Record<string, unknown>|null, cors: string|null, headers: Headers}>} the answer
 */
async function call(route, url, init = {}) {
  const server = http.createServer((req, res) => { if (!route(req, res)) res.writeHead(404).end(); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const r = await fetch(`http://127.0.0.1:${server.address().port}${url}`, init);
    const text = await r.text();
    return { status: r.status, body: text ? JSON.parse(text) : null, cors: r.headers.get('access-control-allow-origin'), headers: r.headers };
  } finally { server.close(); }
}

/** The token header every allowed request carries. */
const AUTH = { [TOKEN_HEADER]: 'tok' };

test('the route lists families with the token, refuses without it, and leaves other paths alone', async () => {
  let reads = 0;
  const route = createFontsRoute({
    tokenOk: (t) => t === 'tok',
    dirs: () => { reads++; return [dir]; },
    origins: new Set(['null']),
  });
  const ok = await call(route, '/fonts/list', { headers: { ...AUTH, origin: 'null' } });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body, { families: ['Broken', 'Inter', 'Pair One', 'Pair Two', 'Plain Sans'] });
  assert.equal(ok.cors, 'null');
  assert.equal((await call(route, '/fonts/list')).status, 403);
  assert.equal((await call(route, '/fonts/list', { headers: { [TOKEN_HEADER]: 'no' } })).status, 403);
  assert.equal((await call(route, '/fonts/list', { method: 'POST', headers: AUTH })).status, 405);
  assert.equal((await call(route, '/fonts/other', { headers: AUTH })).status, 404);
  await call(route, '/fonts/list', { headers: AUTH });
  assert.equal(reads, 1, 'the list is cached between calls');
});

test('the route answers a failure as a json 500 without the reason', async () => {
  const logged = [];
  const route = createFontsRoute({ tokenOk: () => true, dirs: () => { throw new Error('C:/secret/path exploded'); }, origins: new Set(), log: (m) => logged.push(m) });
  const r = await call(route, '/fonts/list', { headers: { [TOKEN_HEADER]: 'x' } });
  assert.equal(r.status, 500);
  assert.match(String(r.body.error), /could not list the installed fonts/);
  assert.doesNotMatch(String(r.body.error), /secret/);
  assert.equal(logged.length, 1);
});

test('the route reads the token from its header only; a token in the url is refused', async () => {
  const route = createFontsRoute({ tokenOk: (t) => t === 'tok', dirs: () => [dir], origins: new Set(['null']) });
  const r = await call(route, '/fonts/list?token=tok');
  assert.equal(r.status, 403);
  assert.match(String(r.body.error), new RegExp(TOKEN_HEADER));
});

test('the route answers a cors preflight from the wallpaper engine page; other origins are refused', async () => {
  const route = createFontsRoute({ tokenOk: (t) => t === 'tok', dirs: () => [dir], origins: new Set(['null']) });
  const pre = { method: 'OPTIONS', headers: { origin: 'null', 'access-control-request-method': 'GET', 'access-control-request-headers': TOKEN_HEADER } };
  const r = await call(route, '/fonts/list', pre);
  assert.equal(r.status, 204);
  assert.equal(r.cors, 'null');
  assert.match(String(r.headers.get('access-control-allow-methods')), /GET/);
  assert.match(String(r.headers.get('access-control-allow-headers')), new RegExp(TOKEN_HEADER, 'i'));
  const evil = await call(route, '/fonts/list', { ...pre, headers: { ...pre.headers, origin: 'https://evil.example' } });
  assert.equal(evil.status, 403);
  assert.equal(evil.cors, null);
});
