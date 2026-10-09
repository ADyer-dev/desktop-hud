// the todo widget's settings sheet (issue #14): what Todo, Notes and Issues are connected to
// (github token, its login and scopes, rate limit, repos, the local filer model), Replace token
// (write-only), Test connection, and the repos and default labels lists with Undo. The issues
// tab names the voice-note key (issue #17). GitHub is never called: the fake companion answers
// gh.check and the /widget-config/github route from memory.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { open } from './harness.mjs';

const SECRET = 'github_pat_NEWSECRET123';
const OK = {
  github: { configured: true, ok: true, login: 'octo', kind: 'classic', scopes: ['repo', 'read:org'], rate: { remaining: 4990, limit: 5000, reset: 1790000000 }, repos: 2, allowlist: true, problem: '' },
  llm: { status: 'asleep', reason: '', model: 'Qwen3-4B-Q4_K_M.gguf' },
};
let checkReply = OK;
/** @type {{token: {set: boolean}, repos: string[], labels: string[], repoHints: Record<string, string>}} */
let cfg;
/** @type {Array<Record<string, unknown>>} */
const puts = [];
let hud;

before(async () => {
  hud = await open({
    state: { voiceChord: 'ctrl+alt+v', llm: 'asleep' },
    handlers: { 'gh.check': () => ({ t: 'gh.check', ...checkReply }) },
    routes: {
      /**
       * Stands in for the companion's /widget-config/github: masked token, PUTs merged into memory.
       *
       * @param {URL} url - the request url
       * @param {import('node:http').ServerResponse} res - the response
       * @param {import('node:http').IncomingMessage} req - the request
       * @returns {void}
       */
      '/widget-config/github': (url, res, req) => {
        let body = '';
        req.on('data', /** @param {Buffer} c - a chunk @returns {void} */ (c) => { body += c; });
        req.on('end', /** @returns {void} */ () => {
          if (req.method === 'PUT') {
            const patch = JSON.parse(body);
            puts.push(patch);
            const { token, ...rest } = patch;
            cfg = { ...cfg, ...rest, token: token === undefined ? cfg.token : { set: !!token } };
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ section: 'github', values: cfg }));
        });
      },
    },
  });
});
after(() => hud?.close());
beforeEach(async () => {
  checkReply = OK;
  cfg = { token: { set: true }, repos: ['octo/a', 'octo/b'], labels: ['hud'], repoHints: {} };
  puts.length = 0;
  await hud.evaluate(() => { HUD.widgets.closeSheet(); HUD.toast.clear(); HUD.widgets.openSheet('todo'); });
  await hud.waitFor(() => document.querySelector('#widget-sheet .todo-cfg-list li'));
});

/**
 * Reads the sheet's status line.
 *
 * @returns {Promise<{state: string, text: string}>} its state and text
 */
const status = () => hud.evaluate(() => ({ state: document.querySelector('#widget-sheet .sheet-status').dataset.state, text: document.querySelector('#widget-sheet .sheet-status-text').textContent }));

/**
 * Reads the text of one part of the sheet.
 *
 * @param {string} sel - a selector inside the sheet
 * @returns {Promise<string>} its text, '' when missing
 */
const text = (sel) => hud.evaluate((s) => document.querySelector(`#widget-sheet ${s}`)?.textContent || '', sel);

test('the status line says GitHub is ok, as whom, with how many repos', async () => {
  await hud.waitFor(() => /GitHub ok/.test(document.querySelector('#widget-sheet .sheet-status-text').textContent));
  assert.deepEqual(await status(), { state: 'ok', text: 'GitHub ok as octo, 2 repos' });
});

test('the connections block shows the token, login, scopes, rate limit, repos and the filer model', async () => {
  await hud.waitFor(() => /octo/.test(document.querySelector('#widget-sheet .todo-conn')?.textContent || ''));
  const t = await text('.todo-conn');
  for (const part of ['Token set', 'octo', 'repo, read:org', '4990 of 5000', '2 repos', 'Idle', 'Qwen3-4B-Q4_K_M.gguf']) assert.ok(t.includes(part), `"${part}" in: ${t}`);
});

test('a plain paragraph says what Todo, Notes and Issues do and where the data lives', async () => {
  const t = await text('.todo-about');
  for (const part of ['Todo', 'Notes', 'Issues', 'store.json', 'config.json']) assert.ok(t.includes(part), `"${part}" in: ${t}`);
});

test('Test connection asks again and shows a problem in plain words', async () => {
  checkReply = { ...OK, github: { ...OK.github, ok: false, login: null, repos: null, problem: 'GitHub rejected the token (wrong, expired or revoked): replace it.' } };
  const n = hud.sent.filter((m) => m.t === 'gh.check').length;
  await hud.click('#widget-sheet .todo-test');
  await hud.waitFor(() => /rejected/.test(document.querySelector('#widget-sheet .sheet-status-text').textContent));
  assert.equal(hud.sent.filter((m) => m.t === 'gh.check').length, n + 1);
  assert.equal((await status()).state, 'warn');
});

test('Replace token is write-only: sent once, the box empties, the value is nowhere on the page, then it tests', async () => {
  assert.equal(await hud.evaluate(() => document.querySelector('#todo-token').type), 'password');
  const n = hud.sent.filter((m) => m.t === 'gh.check').length;
  await hud.evaluate((v) => { document.querySelector('#todo-token').value = v; }, SECRET);
  await hud.click('#widget-sheet .todo-token-save');
  await hud.waitFor(() => /Token replaced/.test(document.querySelector('#toasts')?.textContent || ''));
  assert.deepEqual(puts, [{ token: SECRET }]);
  assert.equal(await hud.evaluate(() => document.querySelector('#todo-token').value), '');
  assert.equal(await hud.evaluate((v) => document.documentElement.outerHTML.includes(v), SECRET), false);
  for (let i = 0; i < 50 && hud.sent.filter((m) => m.t === 'gh.check').length <= n; i++) await new Promise((r) => setTimeout(r, 30));
  assert.ok(hud.sent.filter((m) => m.t === 'gh.check').length > n, 'a new token is tested at once');
});

test('repos: add one, remove one, Undo puts it back in its place', async () => {
  await hud.evaluate(() => { document.querySelector('#todo-repo-add').value = 'octo/c'; });
  await hud.click('#widget-sheet .todo-repos .todo-cfg-add');
  await hud.waitFor(() => document.querySelectorAll('#widget-sheet .todo-repos li').length === 3);
  assert.deepEqual(puts.at(-1), { repos: ['octo/a', 'octo/b', 'octo/c'] });
  await hud.click('#widget-sheet .todo-repos li:first-child .todo-cfg-del');
  await hud.waitFor(() => document.querySelectorAll('#widget-sheet .todo-repos li').length === 2);
  assert.deepEqual(puts.at(-1), { repos: ['octo/b', 'octo/c'] });
  assert.match(await hud.evaluate(() => document.querySelector('#toasts .toast:last-child .toast-text').textContent), /Removed octo\/a/);
  await hud.click('#toasts .toast:last-child .toast-undo');
  await hud.waitFor(() => document.querySelectorAll('#widget-sheet .todo-repos li').length === 3);
  assert.deepEqual(puts.at(-1), { repos: ['octo/a', 'octo/b', 'octo/c'] });
});

test('a repo that is not owner/name is refused with the reason, and nothing is written', async () => {
  await hud.evaluate(() => { document.querySelector('#todo-repo-add').value = 'not a repo'; });
  await hud.click('#widget-sheet .todo-repos .todo-cfg-add');
  await hud.waitFor(() => document.querySelector('#toasts .toast[data-kind="error"]'));
  assert.match(await text('.todo-repos') + await hud.evaluate(() => document.querySelector('#toasts').textContent), /owner\/name/);
  assert.deepEqual(puts, []);
});

test('default labels: add one; Undo of the add takes it away again', async () => {
  await hud.evaluate(() => { document.querySelector('#todo-label-add').value = 'from-hud'; });
  await hud.click('#widget-sheet .todo-labels .todo-cfg-add');
  await hud.waitFor(() => document.querySelectorAll('#widget-sheet .todo-labels li').length === 2);
  assert.deepEqual(puts.at(-1), { labels: ['hud', 'from-hud'] });
  await hud.click('#toasts .toast-undo');
  await hud.waitFor(() => document.querySelectorAll('#widget-sheet .todo-labels li').length === 1);
  assert.deepEqual(puts.at(-1), { labels: ['hud'] });
});

test('relayed keys (wallpaper engine) type into the sheet\'s boxes and Enter adds', async () => {
  await hud.click('#todo-repo-add');
  for (const ch of 'x/y') await hud.key(ch === '/' ? 191 : ch.toUpperCase().charCodeAt(0), { ch });
  await hud.key(13);
  await hud.waitFor(() => document.querySelectorAll('#widget-sheet .todo-repos li').length === 3);
  assert.deepEqual(puts.at(-1), { repos: ['octo/a', 'octo/b', 'x/y'] });
});

test('the issues tab names the voice-note key', async () => {
  await hud.evaluate(() => HUD.widgets.closeSheet());
  await hud.click('#w-todo .bar-tab[data-tab="issues"]');
  const hint = await hud.evaluate(() => { const el = document.querySelector('#gh-voice-hint'); return el && !el.classList.contains('hidden') && el.offsetParent ? el.textContent : ''; });
  assert.match(hint, /Ctrl\+Alt\+V/);
  await hud.click('#w-todo .bar-tab[data-tab="todos"]');
});

test('no page errors', () => { assert.deepEqual(hud.errors, []); });
