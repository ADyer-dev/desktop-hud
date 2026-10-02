// issues tab: a draft tells the companion whether its repo was picked for this note or only
// kept from the last filed issue, so a note naming another repo can win over the kept one (#39)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { open } from './harness.mjs';

const KEPT = 'ADyer-dev/sts2-spire-qol', HUD_REPO = 'ADyer-dev/desktop-hud';
let hud, issueNo = 100;
before(async () => {
  hud = await open({
    // the store as an older wallpaper left it: a repo kept from the last filing, no repoPicked
    state: { llm: 'ready', github: { repo: KEPT, labels: [], title: '', body: '', note: '', recent: [] } },
    handlers: {
      'gh.repos': () => ({ t: 'gh.repos', repos: [{ repo: KEPT }, { repo: HUD_REPO }] }),
      'gh.labels': () => ({ t: 'gh.labels', labels: [{ name: 'bug', color: 'd73a4a' }] }),
      // the companion drafts wherever it decided; here, the repo it was sent
      'llm.draft': (m) => ({ t: 'llm.drafted', draft: { repo: m.repo, kind: 'bug', priority: 'P2', title: `draft of ${m.note}`, body: 'body', labels: ['bug'], enrichable: false } }),
      'gh.create': (m) => ({ t: 'gh.created', issue: { repo: m.repo, number: ++issueNo, url: `https://github.com/${m.repo}/issues/${issueNo}`, title: m.title } }),
      'gh.states': () => ({ t: 'gh.states', states: [] }),
    },
  });
  await hud.click('#w-todo .bar-tab[data-tab="issues"]');
});
after(() => hud?.close());

// types a note into the capture box and presses the relayed enter; resolves the llm.draft sent
async function draftNote(note) {
  const n = hud.sent.length;
  await hud.evaluate((text) => { const el = document.querySelector('#gh-note'); el.value = text; HUD.todo.edit(el); }, note);
  await hud.key(13);
  const m = await waitSent('llm.draft', n);
  await hud.waitFor(() => !document.querySelector('#gh-capture.busy'));
  return m;
}
async function waitSent(t, from) {
  for (let i = 0; i < 100; i++) {
    const m = hud.sent.slice(from).find((x) => x.t === t);
    if (m) return m;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`page never sent ${t}`);
}

test('a repo kept from an older store is sent as not picked', async () => {
  const m = await draftNote('desktop hud notifications do not scroll');
  assert.equal(m.repo, KEPT);
  assert.equal(m.picked, false);
});

test('a repo chosen in the picker is sent as picked', async () => {
  await hud.evaluate(() => { const el = document.querySelector('#gh-repo'); HUD.todo.edit(el); el.value = 'desktop'; el.dispatchEvent(new Event('input', { bubbles: true })); });
  await hud.key(13); // enter picks the highlighted row
  assert.equal(await hud.evaluate(() => document.querySelector('#gh-repo').value), HUD_REPO);
  const m = await draftNote('notifications do not scroll');
  assert.equal(m.repo, HUD_REPO);
  assert.equal(m.picked, true);
});

test('after filing, the kept repo goes back to being a default', async () => {
  const n = hud.sent.length;
  await hud.key(13, { ctrl: true }); // ctrl+enter files
  await waitSent('gh.create', n);
  await hud.waitFor(() => !document.querySelector('#gh-submit').disabled);
  const m = await draftNote('spire qol map ping button');
  assert.equal(m.repo, HUD_REPO);
  assert.equal(m.picked, false);
});

test('no page errors', () => { assert.deepEqual(hud.errors, []); });
