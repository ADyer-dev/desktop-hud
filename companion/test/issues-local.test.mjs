// issues tab with a local-only repo: issues filed into git-bug carry a hex id instead of a
// number and no url, so the card, the click and the open/closed check use { repo, id }
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { open } from './harness.mjs';

const LOCAL = 'local/print-o-matic';
let hud;
before(async () => {
  hud = await open({
    // the plain form (no drafting model), a repo picked, a title typed, and one older local issue
    state: {
      llm: 'off',
      github: { repo: LOCAL, repoPicked: true, labels: [], title: 'printer jams on duplex', body: 'body', note: '', recent: [
        { repo: LOCAL, id: 'aaaaaaa', title: 'old local issue', labels: [], at: Date.now() - 60_000 },
      ] },
    },
    handlers: {
      'gh.repos': () => ({ t: 'gh.repos', repos: [{ repo: LOCAL, local: true }] }),
      'gh.labels': () => ({ t: 'gh.labels', labels: [{ name: 'bug', color: '888888', description: '' }] }),
      'gh.create': (m) => ({ t: 'gh.created', issue: { repo: m.repo, id: '92fc429', title: m.title, local: true } }),
      'gh.states': () => ({ t: 'gh.states', states: [] }),
    },
  });
  await hud.click('#w-todo .bar-tab[data-tab="issues"]');
});
after(() => hud?.close());

/**
 * Waits for the page to send a message of a type, looking only at messages after an index.
 *
 * @param {string} t - message type
 * @param {number} from - index into hud.sent to start from
 * @returns {Promise<Record<string, unknown>>} the first matching message
 * @throws {Error} when none arrives within 3 s
 */
async function waitSent(t, from) {
  for (let i = 0; i < 100; i++) {
    const m = hud.sent.slice(from).find((x) => x.t === t);
    if (m) return m;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`page never sent ${t}`);
}

test('the open/closed check sends a local issue by its id', async () => {
  const m = await waitSent('gh.states', 0);
  assert.deepEqual(m.issues, [{ repo: LOCAL, id: 'aaaaaaa' }]);
});

test('a filed local issue shows as <folder>#<id>, in the status line and on its card', async () => {
  const n = hud.sent.length;
  await hud.evaluate(() => HUD.todo.edit(document.querySelector('#gh-title')));
  await hud.key(13, { ctrl: true }); // ctrl+enter files
  await waitSent('gh.create', n);
  await hud.waitFor(() => document.querySelector('#gh-recent .ref')?.textContent === 'print-o-matic#92fc429');
  const refs = await hud.evaluate(() => [...document.querySelectorAll('#gh-recent .ref')].map((el) => el.textContent));
  assert.deepEqual(refs, ['print-o-matic#92fc429', 'print-o-matic#aaaaaaa']);
});

test('clicking a local card asks the companion to open { repo, id }, with no url', async () => {
  const n = hud.sent.length;
  // after filing, the widget fits the form and the list sits below the fold: scroll to the card
  // first, as a user would, or the click lands outside the widget
  await hud.evaluate(() => document.querySelector('#gh-recent .gh-recent-card').scrollIntoView({ block: 'nearest' }));
  await hud.click('#gh-recent .gh-recent-card');
  const m = await waitSent('gh.open', n);
  assert.equal(m.repo, LOCAL);
  assert.equal(m.id, '92fc429');
  assert.equal(m.url, undefined);
});

test('no page errors', () => { assert.deepEqual(hud.errors, []); });
