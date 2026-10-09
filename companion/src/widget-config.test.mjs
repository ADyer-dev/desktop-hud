// unit tests for the per-widget config api (widget-config.js, issue #11): values that live in
// companion/config.json are read with secrets masked to { set: true|false }, and written back
// atomically without ever echoing or logging a secret.
//   node --test companion/src/widget-config.test.mjs
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { SECTIONS, WidgetConfigError, maskSection, applyPatch, readSection, writeSection, createWidgetConfigRoute } from './widget-config.js';
import { TOKEN_HEADER } from './http-auth.js';
import { effectiveSources } from './calendar-sources.js';

const ICS = 'https://calendar.google.com/calendar/ical/me%40example.com/private-SECRETVALUE123/basic.ics';
const GH = 'github_pat_SECRETTOKEN456';
const DEFAULTS = { token: '', calendar: { icsUrls: [], refreshMinutes: 10 }, github: { token: '', repos: [], labels: [], repoHints: {} } };

let dir, file;
/**
 * Writes a fresh config.json for one test: a companion token, a calendar with a secret url and a github token.
 *
 * @returns {void}
 */
function seed() {
  fs.writeFileSync(file, '﻿' + JSON.stringify({ port: 17865, token: 'companion-token', calendar: { icsUrls: [ICS] }, github: { token: GH, repos: ['me/a'] } }, null, 2));
}
before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-wcfg-'));
  file = path.join(dir, 'config.json');
});
beforeEach(seed);
after(() => fs.rmSync(dir, { recursive: true, force: true }));

/**
 * Reads config.json back as parsed json.
 *
 * @returns {Record<string, unknown>} the file's content
 */
const disk = () => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));

test('the calendar and github sections are known; ics urls and the github token are secret', () => {
  assert.equal(SECTIONS.calendar.icsUrls.secret, true);
  assert.equal(SECTIONS.github.token.secret, true);
  assert.equal(SECTIONS.calendar.refreshMinutes.secret, undefined);
  assert.equal(SECTIONS.token, undefined, 'the companion token is never a widget section');
});

test('maskSection: secrets become { set } and plain values pass through', () => {
  const masked = maskSection(SECTIONS.calendar, { icsUrls: [ICS], refreshMinutes: 15 });
  assert.deepEqual(masked, { icsUrls: { set: true }, refreshMinutes: 15 });
  assert.deepEqual(maskSection(SECTIONS.calendar, { icsUrls: [], refreshMinutes: 10 }).icsUrls, { set: false });
  assert.deepEqual(maskSection(SECTIONS.github, { token: '', repos: [] }).token, { set: false });
});

test('applyPatch: a patch without the secret keeps it; a masked echo keeps it too', () => {
  const cur = { icsUrls: [ICS], refreshMinutes: 10 };
  assert.deepEqual(applyPatch(SECTIONS.calendar, cur, { refreshMinutes: 20 }), { values: { refreshMinutes: 20 }, changed: ['refreshMinutes'] });
  assert.deepEqual(applyPatch(SECTIONS.calendar, cur, { icsUrls: { set: true }, refreshMinutes: 20 }).changed, ['refreshMinutes']);
});

test('applyPatch: a new secret replaces the old one, an empty one clears it', () => {
  const cur = { icsUrls: [ICS] };
  assert.deepEqual(applyPatch(SECTIONS.calendar, cur, { icsUrls: ['https://example.com/a.ics'] }).values, { icsUrls: ['https://example.com/a.ics'] });
  assert.deepEqual(applyPatch(SECTIONS.calendar, cur, { icsUrls: [] }).values, { icsUrls: [] });
});

test('applyPatch: unknown fields and bad values are a 400 that names the field, never the value', () => {
  const bad = [
    [{ nope: 1 }, /nope/],
    [{ refreshMinutes: 'often' }, /refreshMinutes/],
    [{ refreshMinutes: 0 }, /refreshMinutes/],
    [{ icsUrls: ['javascript:alert(1)'] }, /icsUrls/],
    [{ icsUrls: 'https://x.example/a.ics' }, /icsUrls/],
  ];
  for (const [patch, re] of bad) {
    assert.throws(() => applyPatch(SECTIONS.calendar, {}, patch), (e) => e instanceof WidgetConfigError && e.status === 400 && re.test(e.message) && !e.message.includes('alert'), JSON.stringify(patch));
  }
  assert.throws(() => applyPatch(SECTIONS.github, {}, { token: 42 }), (e) => e instanceof WidgetConfigError && e.status === 400 && /token/.test(e.message));
  assert.throws(() => applyPatch(SECTIONS.github, {}, { repoHints: { 'me/a': 3 } }), (e) => e.status === 400);
  assert.throws(() => applyPatch(SECTIONS.github, {}, null), (e) => e.status === 400);
});

test('readSection: config values over the defaults, only the fields the section declares', () => {
  const v = readSection(file, 'calendar', SECTIONS.calendar, DEFAULTS);
  assert.deepEqual(v.icsUrls, [ICS]);
  assert.equal(v.refreshMinutes, 10);
  assert.deepEqual(v.sources.map((s) => s.url), [ICS], 'sources derive from icsUrls until a list is saved');
});

test('writeSection: writes through a temp file, keeps every other key, leaves no temp file', () => {
  writeSection(file, 'calendar', { refreshMinutes: 30 });
  const d = disk();
  assert.equal(d.token, 'companion-token');
  assert.deepEqual(d.calendar, { icsUrls: [ICS], refreshMinutes: 30 });
  assert.deepEqual(d.github, { token: GH, repos: ['me/a'] });
  assert.deepEqual(fs.readdirSync(dir), ['config.json']);
});

test('writeSection: a config.json that is not json is a 500 that says to fix the file, and the file is left alone', () => {
  fs.writeFileSync(file, '{ broken');
  assert.throws(() => writeSection(file, 'calendar', { refreshMinutes: 30 }), (e) => e instanceof WidgetConfigError && e.status === 500 && /config\.json/.test(e.message));
  assert.equal(fs.readFileSync(file, 'utf8'), '{ broken');
});

// ---------------------------------------------------------------- http route
let server, base;
const logs = [];
const changes = [];
before(async () => {
  const route = createWidgetConfigRoute({
    tokenOk: (t) => t === 'tok', file, origins: new Set(['null', 'file://']), defaults: DEFAULTS,
    log: (m) => logs.push(m), onChange: (name, fields) => changes.push([name, fields]),
  });
  server = http.createServer((req, res) => { if (!route(req, res)) res.writeHead(418).end(); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server?.close());

/**
 * Sends a request to the test server.
 *
 * @param {string} p - path and query
 * @param {{method?: string, headers?: Record<string, string>, body?: string}} [o] - request options
 * @returns {Promise<{status: number, headers: http.IncomingHttpHeaders, text: string}>} the response
 */
function call(p, o = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(base + p, { method: o.method || 'GET', headers: o.headers || {} }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.end(o.body);
  });
}

/** The token header every allowed request carries. */
const AUTH = { [TOKEN_HEADER]: 'tok' };

/**
 * Sends a request to the test server with the right token in its header.
 *
 * @param {string} p - path and query
 * @param {{method?: string, headers?: Record<string, string>, body?: string}} [o] - request options; its headers are kept
 * @returns {Promise<{status: number, headers: http.IncomingHttpHeaders, text: string}>} the response
 */
const authed = (p, o = {}) => call(p, { ...o, headers: { ...AUTH, ...(o.headers || {}) } });

/**
 * Sends a json PUT with the right token.
 *
 * @param {string} section - the section name
 * @param {unknown} body - the json body
 * @returns {Promise<{status: number, headers: http.IncomingHttpHeaders, text: string}>} the response
 */
const put = (section, body) => authed(`/widget-config/${section}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

test('route: other paths are left to the static server', async () => {
  assert.equal((await call('/index.html')).status, 418);
});

test('route: a missing or wrong token is 403 for GET and PUT', async () => {
  for (const headers of [{}, { [TOKEN_HEADER]: 'bad' }]) {
    assert.equal((await call('/widget-config/calendar', { headers })).status, 403);
    assert.equal((await call('/widget-config/calendar', { method: 'PUT', headers: { ...headers, 'content-type': 'application/json' }, body: '{}' })).status, 403);
  }
});

test('route: the token is read from its header only; a token in the url is refused', async () => {
  for (const method of ['GET', 'PUT']) {
    const r = await call('/widget-config/calendar?token=tok', { method, headers: { 'content-type': 'application/json' }, body: method === 'PUT' ? '{}' : undefined });
    assert.equal(r.status, 403, method);
    assert.match(JSON.parse(r.text).error, new RegExp(TOKEN_HEADER), method);
  }
  assert.equal((await authed('/widget-config/calendar')).status, 200);
});

test('route: GET masks the secrets and never sends them', async () => {
  for (const section of ['calendar', 'github']) {
    const r = await authed(`/widget-config/${section}`);
    assert.equal(r.status, 200);
    assert.equal(r.headers['cache-control'], 'no-store');
    assert.ok(!r.text.includes('SECRET'), `${section} leaked a secret: ${r.text}`);
  }
  const cal = JSON.parse((await authed('/widget-config/calendar')).text);
  assert.deepEqual(cal.values.icsUrls, { set: true });
  assert.equal(cal.values.refreshMinutes, 10);
  const gh = JSON.parse((await authed('/widget-config/github')).text);
  assert.deepEqual(gh.values.token, { set: true });
  assert.deepEqual(gh.values.repos, ['me/a']);
});

test('route: an unknown section is 404, the companion token is not a section', async () => {
  assert.equal((await authed('/widget-config/token')).status, 404);
  assert.equal((await authed('/widget-config/nope')).status, 404);
  assert.equal((await authed('/widget-config/')).status, 404);
});

test('route: a PUT without the secret field keeps the stored secret', async () => {
  const r = await put('calendar', { refreshMinutes: 25 });
  assert.equal(r.status, 200);
  assert.deepEqual(JSON.parse(r.text).values.icsUrls, { set: true });
  assert.equal(JSON.parse(r.text).values.refreshMinutes, 25);
  assert.deepEqual(disk().calendar.icsUrls, [ICS]);
  const g = await put('github', { repos: ['me/b'] });
  assert.equal(g.status, 200);
  assert.equal(disk().github.token, GH);
});

test('route: a PUT with a new secret stores it and the reply only says it is set', async () => {
  const fresh = 'github_pat_NEWSECRET789abcdefghijklmnop';
  const r = await put('github', { token: fresh });
  assert.equal(r.status, 200);
  assert.ok(!r.text.includes('NEWSECRET'), r.text);
  assert.deepEqual(JSON.parse(r.text).values.token, { set: true });
  assert.equal(disk().github.token, fresh);
  assert.ok(!logs.join('\n').includes('NEWSECRET'), 'the secret reached the log');
  assert.ok(!logs.join('\n').includes('SECRET'), 'a secret reached the log');
  assert.deepEqual(changes.at(-1), ['github', ['token']]);
});

test('route: a bad value is a 400 json error that does not echo the value', async () => {
  const r = await put('calendar', { icsUrls: ['ftp://SECRET.example/x'] });
  assert.equal(r.status, 400);
  assert.match(JSON.parse(r.text).error, /icsUrls/);
  assert.ok(!r.text.includes('SECRET'));
  assert.deepEqual(disk().calendar.icsUrls, [ICS], 'nothing was written');
});

test('route: a body that is not json is 400, a wrong content type is 415, a huge body is 413', async () => {
  assert.equal((await authed('/widget-config/calendar', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: '{nope' })).status, 400);
  assert.equal((await authed('/widget-config/calendar', { method: 'PUT', headers: { 'content-type': 'text/plain' }, body: '{}' })).status, 415);
  const huge = JSON.stringify({ refreshMinutes: 5, pad: 'x'.repeat(100 * 1024) });
  assert.equal((await authed('/widget-config/calendar', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: huge })).status, 413);
});

// ---------------------------------------------------------------- calendar sources (issue #13)

test('calendar sources: a GET before any save migrates the old icsUrls, addresses masked', async () => {
  const r = await authed('/widget-config/calendar');
  assert.equal(r.status, 200);
  assert.ok(!r.text.includes('SECRET'), r.text);
  const { sources } = JSON.parse(r.text).values;
  assert.deepEqual(sources, [{ id: 'cal-1', name: 'Google Calendar', color: sources[0].color, enabled: true, url: { set: true } }]);
  assert.match(sources[0].color, /^#[0-9a-f]{6}$/i);
});

test('calendar sources: the first save keeps the migrated address, stores sources and keeps icsUrls in step', async () => {
  const r = await put('calendar', { sources: [{ id: 'cal-1', name: 'Personal', color: '#123456', enabled: true, url: { set: true } }] });
  assert.equal(r.status, 200);
  assert.ok(!r.text.includes('SECRET'), r.text);
  const d = disk().calendar;
  assert.deepEqual(d.sources, [{ id: 'cal-1', name: 'Personal', color: '#123456', enabled: true, url: ICS }]);
  assert.deepEqual(d.icsUrls, [ICS], 'icsUrls keeps every address so code that reads only icsUrls still works');
  assert.deepEqual(changes.at(-1), ['calendar', ['sources', 'icsUrls']]);
  assert.deepEqual(effectiveSources(d).map((s) => s.url), [ICS], 'both lists present: no address is read twice');
});

test('calendar sources: icsUrls mirrors every saved address, a disabled one too, and empties with the list', async () => {
  const fresh = 'webcal://p42-caldav.icloud.com/published/2/NEWSECRET';
  await put('calendar', { sources: [{ id: 'cal-1', url: { set: true } }, { name: 'Off', enabled: false, url: fresh }] });
  assert.deepEqual(disk().calendar.icsUrls, [ICS, fresh]);
  await put('calendar', { sources: [] });
  assert.deepEqual(disk().calendar.icsUrls, []);
  assert.deepEqual(effectiveSources(disk().calendar), [], 'an emptied list stays empty');
});

test('calendar sources: a new address is stored, the reply and the log only say it is set', async () => {
  const fresh = 'webcal://p42-caldav.icloud.com/published/2/NEWSECRET';
  const r = await put('calendar', { sources: [{ id: 'cal-1', url: { set: true } }, { name: '', color: '#abcdef', enabled: true, url: fresh }] });
  assert.equal(r.status, 200);
  assert.ok(!r.text.includes('SECRET'), r.text);
  const { sources } = JSON.parse(r.text).values;
  assert.equal(sources.length, 2);
  assert.equal(sources[1].name, 'iCloud');
  assert.deepEqual(sources[1].url, { set: true });
  assert.deepEqual(disk().calendar.sources.map((s) => s.url), [ICS, fresh]);
  assert.ok(!logs.join('\n').includes('SECRET'));
});

test('calendar sources: a source without an address is a 400 naming the entry; nothing is written', async () => {
  const r = await put('calendar', { sources: [{ id: 'brand-new', name: 'x', url: { set: true } }] });
  assert.equal(r.status, 400);
  assert.match(JSON.parse(r.text).error, /sources\[0\]\.url/);
  assert.deepEqual(disk().calendar, { icsUrls: [ICS] });
});

test('route: other methods are 405', async () => {
  assert.equal((await authed('/widget-config/calendar', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 405);
  assert.equal((await authed('/widget-config/calendar', { method: 'DELETE' })).status, 405);
});

test('route: the wallpaper engine page (origin null) may call it with a preflight; other origins are refused', async () => {
  const pre = await call('/widget-config/calendar', { method: 'OPTIONS', headers: { origin: 'null', 'access-control-request-method': 'PUT' } });
  assert.equal(pre.status, 204);
  assert.equal(pre.headers['access-control-allow-origin'], 'null');
  assert.match(pre.headers['access-control-allow-methods'], /PUT/);
  assert.match(pre.headers['access-control-allow-methods'], /GET/);
  assert.match(pre.headers['access-control-allow-headers'], new RegExp(TOKEN_HEADER, 'i'));
  assert.match(pre.headers['access-control-allow-headers'], /content-type/i);
  assert.equal((await authed('/widget-config/calendar', { headers: { origin: 'null' } })).headers['access-control-allow-origin'], 'null');
  assert.equal((await call('/widget-config/calendar', { method: 'OPTIONS', headers: { origin: 'https://evil.example' } })).status, 403);
  assert.equal((await authed('/widget-config/calendar', { headers: { origin: 'https://evil.example' } })).status, 403);
});

const GOOD_TOKEN = 'ghp_' + 'A1b2C3d4E5'.repeat(4);

test('applyPatch: a github token must look like one; an empty one clears it; a masked echo keeps it', () => {
  for (const t of [GOOD_TOKEN, 'github_pat_' + 'x_Y9'.repeat(20), 'gho_' + 'z'.repeat(36)]) {
    assert.deepEqual(applyPatch(SECTIONS.github, {}, { token: t }).values, { token: t });
  }
  assert.deepEqual(applyPatch(SECTIONS.github, {}, { token: `  ${GOOD_TOKEN}${String.fromCharCode(10)}` }).values, { token: GOOD_TOKEN }, 'outer whitespace trimmed');
  assert.deepEqual(applyPatch(SECTIONS.github, {}, { token: '' }).values, { token: '' });
  assert.deepEqual(applyPatch(SECTIONS.github, { token: GH }, { token: { set: true } }).changed, []);
  const bad = ['SECRETVALUE_no_prefix_0123456789abcdef', 'ghp_SECRET', `ghp_SECRET ${'a'.repeat(30)}`, `ghp_SECRET${String.fromCharCode(1)}${'a'.repeat(30)}`, `ghp_SECRET${'a'.repeat(300)}`, 'ghp_SECRET-' + 'a'.repeat(30), ['ghp_x'], 42];
  for (const t of bad) {
    assert.throws(() => applyPatch(SECTIONS.github, {}, { token: t }), (e) => e instanceof WidgetConfigError && e.status === 400 && /token/.test(e.message) && !e.message.includes('SECRET'), String(t).slice(0, 20));
  }
});

test('applyPatch: repos must be owner/name, are deduplicated and capped', () => {
  assert.deepEqual(applyPatch(SECTIONS.github, {}, { repos: [' me/a ', 'Me/A', 'org-1/x.y_z', 'me/a'] }).values, { repos: ['me/a', 'org-1/x.y_z'] });
  assert.deepEqual(applyPatch(SECTIONS.github, {}, { repos: [] }).values, { repos: [] });
  const bad = [['me'], ['me/a/b'], ['me/../x'], ['-me/a'], ['me/a b'], ['me/'], ['https://github.com/me/a'], [42], 'me/a', Array.from({ length: 101 }, (_, i) => `me/r${i}`)];
  for (const repos of bad) {
    assert.throws(() => applyPatch(SECTIONS.github, {}, { repos }), (e) => e instanceof WidgetConfigError && e.status === 400 && /repos/.test(e.message), JSON.stringify(repos).slice(0, 40));
  }
});

test('route: an unknown github key is a 400 naming the known fields; nothing is written', async () => {
  const r = await put('github', { allowAll: true, repos: ['me/z'] });
  assert.equal(r.status, 400);
  assert.match(JSON.parse(r.text).error, /allowAll.*token, repos, labels, repoHints/);
  assert.deepEqual(disk().github.repos, ['me/a']);
});

test('route: a malformed token is a 400 that never echoes it, and is neither written nor logged', async () => {
  const before = disk().github.token;
  const r = await put('github', { token: 'not a token SECRETLEAK' });
  assert.equal(r.status, 400);
  assert.match(JSON.parse(r.text).error, /token/);
  assert.ok(!r.text.includes('SECRETLEAK'), r.text);
  assert.ok(!logs.join(String.fromCharCode(10)).includes('SECRETLEAK'));
  assert.equal(disk().github.token, before);
  const g = await authed('/widget-config/github');
  assert.ok(!g.text.includes(before), 'the stored token came back on a read');
});
