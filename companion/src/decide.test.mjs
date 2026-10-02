// unit tests for the airhub decisions feed (src/decide.js): boundary validation, oldest-first
// order, the 5-minute poll, quiet offline logging and the fixed open-page path.
//   node --test companion/src/decide.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { DecideFeed, validateDecisions, decisionsUrl, fetchJson, pollMinutesFrom, PAGE_URL, POLL_MS } from './decide.js';

/**
 * Builds one decision in the live GET /api/decisions shape (2026-10-01).
 *
 * @param {number} number - the issue number
 * @param {string} createdAt - an ISO timestamp
 * @param {Record<string, unknown>} [over] - fields to override
 * @returns {Record<string, unknown>} the raw item
 */
const item = (number, createdAt, over = {}) => ({
  repo: 'polyframe', number, title: `Decide: thing ${number}`, url: `https://github.com/isruDev/polyframe/issues/${number}`,
  createdAt, kind: 'decide', question: `question ${number}`, recommendation: `rec ${number}`, reply: '', options: [], choices: [],
  choicesFrom: null, details: ['long detail'], spec: null, canAcceptAll: false, digest: 'abc', ...over,
});

const LIVE = {
  answeredHidden: 0,
  decisions: [
    item(28, '2026-09-26T01:29:07Z'),
    item(3, '2026-09-09T21:28:46Z', { repo: 'claude-code-config', recommendation: '', question: 'move spawn caps to the managed-settings tier on both machines' }),
    item(10, '2026-09-15T01:24:43Z', { recommendation: 'repo-canonical, one-way export to claude.ai.' }),
    item(11, '2026-09-15T01:24:44Z', { kind: 'needs-luke', title: 'Needs Luke: Codex sign-in route per machine' }),
  ],
};

/**
 * Creates a DecideFeed wired to fakes: a fetch that answers from a queue, timers that only
 * queue, a spawn that records calls and a log that collects lines.
 *
 * @param {{url?: string}} [cfg] - the airhub config block
 * @returns {{feed: DecideFeed, answers: Array<unknown>, fetched: string[], timers: Array<{fn: () => void, ms: number, cleared: boolean}>, logs: string[], spawned: Array<{cmd: string, args: string[]}>, changes: object[], clock: {now: number}}} the feed and its recorders; clock.now is the fake time
 */
function rig(cfg = { url: 'http://127.0.0.1:8790' }) {
  const answers = [], fetched = [], timers = [], logs = [], spawned = [], changes = [];
  const clock = { now: 1_000_000 };
  const feed = new DecideFeed(cfg, (l) => logs.push(l), {
    fetchJson: async (url) => {
      fetched.push(url);
      const a = answers.shift();
      if (a instanceof Error) throw a;
      return a;
    },
    setTimeout: (fn, ms) => { const t = { fn, ms, cleared: false }; timers.push(t); return t; },
    clearTimeout: (t) => { if (t) t.cleared = true; },
    spawn: (cmd, args) => { spawned.push({ cmd, args }); return { unref() {} }; },
    now: () => clock.now,
  });
  feed.on('changed', (v) => changes.push(v));
  return { feed, answers, fetched, timers, logs, spawned, changes, clock };
}

test('validateDecisions counts every item and keeps up to 6 oldest, oldest first', () => {
  const many = { decisions: Array.from({ length: 9 }, (_, i) => item(100 + i, `2026-09-0${i + 1}T00:00:00Z`)) };
  assert.deepEqual(validateDecisions(many).items.map((d) => d.number), [100, 101, 102, 103, 104, 105]);
  assert.equal(validateDecisions(many).count, 9);
  const v = validateDecisions(LIVE);
  assert.equal(v.count, 4);
  assert.deepEqual(v.items.map((d) => d.number), [3, 10, 11, 28]);
  assert.equal(v.items[0].question, 'move spawn caps to the managed-settings tier on both machines');
  assert.equal(v.items[0].recommendation, '');
  assert.equal(v.items[0].repo, 'claude-code-config');
  assert.equal(v.items[0].createdAt, Date.parse('2026-09-09T21:28:46Z'));
  assert.equal(v.items[1].recommendation, 'repo-canonical, one-way export to claude.ai.');
  assert.equal(v.items[2].title, 'Needs Luke: Codex sign-in route per machine');
  assert.equal(v.items[2].kind, 'needs-luke');
});

test('validateDecisions keeps only the fields the panel reads', () => {
  const v = validateDecisions(LIVE);
  assert.deepEqual(Object.keys(v.items[0]).sort(), ['createdAt', 'kind', 'number', 'question', 'recommendation', 'repo', 'title']);
});

test('validateDecisions rejects anything that is not a decisions answer', () => {
  assert.equal(validateDecisions(null), null);
  assert.equal(validateDecisions([]), null);
  assert.equal(validateDecisions({ decisions: 'x' }), null);
  assert.equal(validateDecisions({}), null);
});

test('items without a title are dropped; a missing question falls back to the title', () => {
  const v = validateDecisions({ decisions: [item(1, '2026-09-01T00:00:00Z', { title: 5 }), item(2, '2026-09-02T00:00:00Z', { question: null }), 'junk', null] });
  assert.equal(v.count, 1);
  assert.equal(v.items[0].question, 'Decide: thing 2');
});

test('long text is capped and an unparsable date sorts last', () => {
  const v = validateDecisions({ decisions: [item(1, 'not a date', { question: 'q'.repeat(2000) }), item(2, '2026-09-02T00:00:00Z', { recommendation: 'r'.repeat(2000) })] });
  assert.deepEqual(v.items.map((d) => d.number), [2, 1]);
  assert.equal(v.items[1].createdAt, null);
  assert.ok(v.items[1].question.length <= 300);
  assert.ok(v.items[0].recommendation.length <= 300);
});

test('decisionsUrl builds the api url and refuses other schemes', () => {
  assert.equal(decisionsUrl('http://127.0.0.1:8790'), 'http://127.0.0.1:8790/api/decisions');
  assert.equal(decisionsUrl('http://127.0.0.1:8790/'), 'http://127.0.0.1:8790/api/decisions');
  assert.throws(() => decisionsUrl('file:///c:/x'), /airhub.url/);
  assert.throws(() => decisionsUrl('not a url'), /airhub.url/);
});

test('start polls at once, goes online, and polls again every 5 minutes', async () => {
  const { feed, answers, fetched, timers, changes } = rig();
  answers.push(LIVE);
  await feed.start();
  assert.equal(POLL_MS, 5 * 60 * 1000);
  assert.deepEqual(fetched, ['http://127.0.0.1:8790/api/decisions']);
  assert.equal(feed.view().online, true);
  assert.equal(feed.view().count, 4);
  assert.equal(changes.length, 1);
  assert.equal(timers.at(-1).ms, POLL_MS);
  answers.push(LIVE);
  await timers.at(-1).fn();
  assert.equal(fetched.length, 2);
  assert.equal(changes.length, 2, 'every good answer is emitted, so the panel knows when airhub was last checked');
  assert.equal(timers.at(-1).ms, POLL_MS);
});

test('the view carries when airhub last answered, and keeps it through an outage', async () => {
  const { feed, answers, timers, clock } = rig();
  assert.equal(feed.view().checkedAt, null);
  answers.push(LIVE);
  await feed.start();
  assert.equal(feed.view().checkedAt, 1_000_000);
  clock.now = 1_300_000;
  answers.push(new Error('ECONNREFUSED'));
  await timers.at(-1).fn();
  assert.equal(feed.view().online, false);
  assert.equal(feed.view().checkedAt, 1_000_000);
});

test('setPollMinutes changes the pace at once, clamped to 1..60; junk restores 5 minutes', async () => {
  const { feed, answers, timers } = rig();
  answers.push(LIVE);
  await feed.start();
  const first = timers.at(-1);
  feed.setPollMinutes(15);
  assert.equal(first.cleared, true, 'the pending poll is replaced');
  assert.equal(timers.at(-1).ms, 15 * 60 * 1000);
  feed.setPollMinutes(500);
  assert.equal(timers.at(-1).ms, 60 * 60 * 1000);
  feed.setPollMinutes(0);
  assert.equal(timers.at(-1).ms, 60 * 1000);
  feed.setPollMinutes('x');
  assert.equal(timers.at(-1).ms, POLL_MS);
  const count = timers.length;
  feed.setPollMinutes(5);
  assert.equal(timers.length, count, 'an unchanged pace leaves the pending poll alone');
});

test('setPollMinutes before start only sets the pace', async () => {
  const { feed, answers, timers, fetched } = rig();
  feed.setPollMinutes(10);
  assert.equal(timers.length, 0);
  answers.push(LIVE);
  await feed.start();
  assert.equal(fetched.length, 1);
  assert.equal(timers.at(-1).ms, 10 * 60 * 1000);
});

test('pollMinutesFrom reads the waiting-on-you sheet setting from the settings store', () => {
  assert.equal(pollMinutesFrom({ decide_refresh_minutes: 12 }), 12);
  assert.equal(pollMinutesFrom({}), 5);
  assert.equal(pollMinutesFrom(null), 5);
  assert.equal(pollMinutesFrom({ decide_refresh_minutes: '7' }), 5);
});

test('a changed answer is emitted', async () => {
  const { feed, answers, timers, changes } = rig();
  answers.push(LIVE);
  await feed.start();
  answers.push({ decisions: LIVE.decisions.slice(0, 2) });
  await timers.at(-1).fn();
  assert.equal(changes.length, 2);
  assert.equal(changes[1].count, 2);
});

test('airhub down: offline is announced and logged once per outage, the poll keeps going', async () => {
  const { feed, answers, timers, logs, changes } = rig();
  answers.push(LIVE);
  await feed.start();
  for (let i = 0; i < 3; i++) {
    answers.push(new Error('ECONNREFUSED'));
    await timers.at(-1).fn();
  }
  assert.equal(feed.view().online, false);
  assert.equal(feed.view().count, 4, 'the last good answer stays for the dimmed panel');
  assert.equal(logs.filter((l) => /offline/.test(l)).length, 1, logs.join('\n'));
  assert.equal(changes.length, 2, 'online once, offline once');
  assert.equal(timers.at(-1).ms, POLL_MS);
  answers.push(LIVE);
  await timers.at(-1).fn();
  assert.equal(feed.view().online, true);
  assert.equal(logs.filter((l) => /connected/.test(l)).length, 2);
});

test('a malformed answer counts as offline, not as a crash', async () => {
  const { feed, answers, logs } = rig();
  answers.push({ decisions: 'nope' });
  await feed.start();
  assert.equal(feed.view().online, false);
  assert.match(logs.join('\n'), /offline/);
});

test('stop cancels the next poll', async () => {
  const { feed, answers, timers, fetched } = rig();
  answers.push(LIVE);
  await feed.start();
  feed.stop();
  await timers.at(-1).fn();
  assert.equal(fetched.length, 1);
});

test('a bad airhub.url logs one actionable line and never fetches', async () => {
  const { feed, fetched, logs } = rig({ url: 'ftp://x' });
  await feed.start();
  assert.equal(fetched.length, 0);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /airhub\.url/);
  assert.equal(feed.view().online, false);
});

test('openPage launches only the fixed decide page url', () => {
  const { feed, spawned } = rig();
  assert.equal(PAGE_URL, 'https://hub.isru.dev/decide.html');
  assert.equal(feed.openPage(), true);
  assert.deepEqual(spawned, [{ cmd: 'explorer.exe', args: [PAGE_URL] }]);
});

test('fetchJson reads a real json endpoint and reports a non-200 as an error', async () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/api/decisions') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(LIVE)); return; }
    res.writeHead(503).end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const got = await fetchJson(`${base}/api/decisions`);
    assert.equal(got.decisions.length, 4);
    await assert.rejects(fetchJson(`${base}/other`), /503/);
  } finally { server.close(); }
});
