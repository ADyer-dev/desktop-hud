// unit tests for the todo widget's connection check (issue #14): GitHub.check() asks github who
// the stored token belongs to, which scopes it carries and how much rate limit is left, and
// reconfigure() takes a replaced token or repo list without a restart. github itself is never
// called: fetch is replaced by a stub that answers like the api does.
//   node --test companion/src/github.test.mjs
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { GitHub } from './github.js';

const TOKEN = 'github_pat_SECRETTOKEN789';
const realFetch = globalThis.fetch;
/** @type {Array<{url: string, auth: string}>} */
let calls = [];

/**
 * Replaces fetch with a stub that answers from a route table, recording every call.
 *
 * @param {Record<string, {status?: number, body?: unknown, headers?: Record<string, string>}|Error>} routes -
 *   path (with query) -> the answer; an Error makes the call fail like a network error
 * @returns {void}
 * @example
 * stubFetch({ '/user': { body: { login: 'octo' } } });
 */
function stubFetch(routes) {
  calls = [];
  globalThis.fetch = /** @param {string} url - the request url @param {RequestInit} init - options @returns {Promise<Response>} the stubbed answer */ async (url, init) => {
    const u = new URL(url);
    const headers = /** @type {Record<string, string>} */ (init && init.headers) || {};
    calls.push({ url: u.pathname + u.search, auth: headers.authorization || '' });
    const key = Object.keys(routes).find((k) => (u.pathname + u.search).startsWith(k));
    const r = key ? routes[key] : { status: 404, body: { message: 'Not Found' } };
    if (r instanceof Error) throw r;
    return new Response(JSON.stringify(r.body ?? {}), { status: r.status || 200, headers: { 'content-type': 'application/json', ...(r.headers || {}) } });
  };
}
afterEach(() => { globalThis.fetch = realFetch; });

const RATE = { 'x-ratelimit-remaining': '4990', 'x-ratelimit-limit': '5000', 'x-ratelimit-reset': '1790000000' };
const REPOS = [
  { full_name: 'octo/a', has_issues: true, archived: false, private: true },
  { full_name: 'octo/b', has_issues: true, archived: false, private: false },
  { full_name: 'octo/old', has_issues: true, archived: true, private: false },
];
const noLog = () => {};

test('a classic token: login, scopes, rate limit and the repos it can reach', async () => {
  stubFetch({ '/user/repos': { body: REPOS }, '/user': { body: { login: 'octo' }, headers: { ...RATE, 'x-oauth-scopes': 'repo, read:org' } } });
  const r = await new GitHub({ token: TOKEN }, noLog).check();
  assert.deepEqual(r, {
    configured: true, ok: true, login: 'octo', kind: 'classic', scopes: ['repo', 'read:org'],
    rate: { remaining: 4990, limit: 5000, reset: 1790000000 }, repos: 2, allowlist: false, problem: '',
  });
  assert.equal(calls[0].url, '/user');
  assert.equal(calls[0].auth, `Bearer ${TOKEN}`);
});

test('a fine-grained token lists no scopes; an allowlist counts its own repos without asking github for them', async () => {
  stubFetch({ '/user': { body: { login: 'octo' }, headers: RATE } });
  const r = await new GitHub({ token: TOKEN, repos: ['octo/a', 'octo/b', 'octo/c'] }, noLog).check();
  assert.equal(r.ok, true);
  assert.equal(r.kind, 'fine-grained');
  assert.equal(r.scopes, null);
  assert.equal(r.repos, 3);
  assert.equal(r.allowlist, true);
  assert.deepEqual(calls.map((c) => c.url), ['/user']);
});

test('no token: nothing is sent and the problem says what to do', async () => {
  stubFetch({});
  const saved = process.env.HUD_GITHUB_TOKEN;
  delete process.env.HUD_GITHUB_TOKEN;
  try {
    const r = await new GitHub({ token: '' }, noLog).check();
    assert.equal(r.configured, false);
    assert.equal(r.ok, false);
    assert.match(r.problem, /no github token/i);
    assert.equal(calls.length, 0);
  } finally { if (saved !== undefined) process.env.HUD_GITHUB_TOKEN = saved; }
});

test('a rejected token (401) is a plain problem that never quotes the token', async () => {
  stubFetch({ '/user': { status: 401, body: { message: 'Bad credentials' }, headers: RATE } });
  const r = await new GitHub({ token: TOKEN }, noLog).check();
  assert.equal(r.ok, false);
  assert.match(r.problem, /rejected the token/i);
  assert.ok(!JSON.stringify(r).includes(TOKEN));
});

test('a used-up rate limit says when it comes back', async () => {
  const reset = Math.floor(Date.now() / 1000) + 600;
  stubFetch({ '/user': { status: 403, body: { message: 'API rate limit exceeded' }, headers: { ...RATE, 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) } } });
  const r = await new GitHub({ token: TOKEN }, noLog).check();
  assert.equal(r.ok, false);
  assert.match(r.problem, /rate limit/i);
  assert.match(r.problem, /\d+ min/);
  assert.equal(r.rate.remaining, 0);
});

test('github out of reach is a plain problem', async () => {
  stubFetch({ '/user': new TypeError('fetch failed') });
  const r = await new GitHub({ token: TOKEN }, noLog).check();
  assert.equal(r.ok, false);
  assert.match(r.problem, /could not reach github/i);
});

test('a classic token without repo scope cannot file issues: that is the problem', async () => {
  stubFetch({ '/user/repos': { body: REPOS }, '/user': { body: { login: 'octo' }, headers: { ...RATE, 'x-oauth-scopes': 'read:org' } } });
  const r = await new GitHub({ token: TOKEN }, noLog).check();
  assert.equal(r.ok, false);
  assert.equal(r.login, 'octo');
  assert.match(r.problem, /repo scope/i);
});

test('reconfigure takes a new token and repo list, drops the caches, and says whether anything changed', async () => {
  stubFetch({ '/user/repos': { body: REPOS } });
  const gh = new GitHub({ token: TOKEN }, noLog);
  await gh.repos(false);
  assert.equal(gh.reconfigure({ token: TOKEN, repos: [], labels: [] }), false);
  assert.ok(gh.cache, 'an unchanged config keeps the cache');
  assert.equal(gh.reconfigure({ token: 'github_pat_OTHER', repos: ['octo/a', 'bad repo'], labels: ['hud'] }), true);
  assert.equal(gh.cache, null);
  assert.equal(gh.token, 'github_pat_OTHER');
  assert.deepEqual(gh.allowlist, ['octo/a']);
  assert.deepEqual(gh.baseLabels, ['hud']);
});
