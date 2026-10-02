// unit tests for the airhub pulse feed (src/pulse.js): boundary validation, the sse parser,
// reconnect back-off, quiet offline logging and the fixed open-page path.
//   node --test companion/src/pulse.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Pulse, SseParser, validateSnapshot, airhubStreamUrl, httpConnect, PAGE_URL } from './pulse.js';

// the live shape from GET /api/pulse on 2026-10-01, plus a health source
const LIVE = {
  serverNow: 1790901184724,
  sources: {
    burn: { value: { date: '2026-10-01', todayUsd: 40.2, byModel: [{ model: 'claude-opus-5-5', usd: 38.51 }], ratePerHour: 18.75, monthUsd: 40.2, planUsd: 200, unpriced: [] }, at: 1790901141625, stale: false, error: null },
    limits: { value: { machine: 'pc', at: '2026-10-02T00:32:37Z', five_hour: { used_percentage: 8, resets_at: 1790907000 }, seven_day: { used_percentage: 24, resets_at: 1791144000 } }, at: 1790901157046, stale: false, error: null },
    health: { value: { score: 82, detractors: [{ key: 'ci', points: 10, reason: 'CI red on polyframe', fix: 'gh run list' }, { key: 'disk', points: 8, reason: 'C: 91% full', fix: 'clean temp' }] }, at: 1790901150000, stale: false, error: null },
  },
};

/**
 * Builds the sse text for one event.
 *
 * @param {string} event - the event name
 * @param {unknown} data - the payload, sent as one JSON data line
 * @returns {string} the framed event, ending in a blank line
 */
const sse = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

/**
 * Creates a Pulse wired to fakes: a connect that records each attempt, timers that only queue,
 * a spawn that records calls and a log that collects lines.
 *
 * @param {{url?: string}} [cfg] - the airhub config block
 * @returns {{pulse: Pulse, conns: Array<{url: string, h: {onChunk: (t: string) => void, onClose: (r: string) => void}, closed: boolean}>, timers: Array<{fn: () => void, ms: number}>, logs: string[], spawned: Array<{cmd: string, args: string[]}>, changes: object[]}} the pulse and its recorders
 */
function rig(cfg = { url: 'http://127.0.0.1:8790' }) {
  const conns = [], timers = [], logs = [], spawned = [], changes = [];
  const pulse = new Pulse(cfg, (l) => logs.push(l), {
    connect: (url, h) => { const c = { url, h, closed: false }; conns.push(c); return { close: () => { c.closed = true; } }; },
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout: () => {},
    spawn: (cmd, args) => { spawned.push({ cmd, args }); return { unref() {} }; },
    now: () => 1790901184724 - 500,
  });
  pulse.on('changed', (v) => changes.push(v));
  return { pulse, conns, timers, logs, spawned, changes };
}

test('validateSnapshot keeps the fields the panel needs from the live shape', () => {
  const s = validateSnapshot(LIVE);
  assert.equal(s.serverNow, 1790901184724);
  assert.equal(s.sources.burn.value.todayUsd, 40.2);
  assert.equal(s.sources.burn.value.ratePerHour, 18.75);
  assert.deepEqual(s.sources.limits.value.five_hour, { used_percentage: 8, resets_at: 1790907000 });
  assert.deepEqual(s.sources.limits.value.seven_day, { used_percentage: 24, resets_at: 1791144000 });
  assert.equal(s.sources.health.value.score, 82);
  assert.equal(s.sources.health.value.detractors[0].reason, 'CI red on polyframe');
  assert.equal(s.sources.burn.stale, false);
  assert.equal(s.sources.burn.error, null);
});

test('validateSnapshot rejects anything that is not a snapshot', () => {
  assert.equal(validateSnapshot(null), null);
  assert.equal(validateSnapshot([]), null);
  assert.equal(validateSnapshot({ sources: {} }), null, 'no serverNow');
  assert.equal(validateSnapshot({ serverNow: 1, sources: 'x' }), null);
});

test('a source with a malformed value becomes null with an error, the others survive', () => {
  const s = validateSnapshot({ ...LIVE, sources: { ...LIVE.sources, burn: { value: { todayUsd: 'lots' }, at: 1, stale: false, error: null } } });
  assert.equal(s.sources.burn.value, null);
  assert.match(s.sources.burn.error, /invalid/);
  assert.equal(s.sources.limits.value.five_hour.used_percentage, 8);
});

test('a missing source is left out; the starting state passes through', () => {
  const s = validateSnapshot({ serverNow: 5, sources: { burn: { value: null, at: null, stale: true, error: 'starting' } } });
  assert.deepEqual(s.sources.burn, { value: null, at: null, stale: true, error: 'starting' });
  assert.equal('health' in s.sources, false);
  assert.equal('limits' in s.sources, false);
});

test('health keeps at most 3 detractors and caps long text', () => {
  const many = Array.from({ length: 6 }, (_, i) => ({ key: `k${i}`, points: i, reason: 'r'.repeat(500), fix: 'f' }));
  const s = validateSnapshot({ serverNow: 1, sources: { health: { value: { score: 50, detractors: many }, at: 1, stale: false, error: null } } });
  assert.equal(s.sources.health.value.detractors.length, 3);
  assert.ok(s.sources.health.value.detractors[0].reason.length <= 200);
});

test('a limits window that is not an object or lacks numbers becomes null', () => {
  const s = validateSnapshot({ serverNow: 1, sources: { limits: { value: { five_hour: { used_percentage: 'x', resets_at: 1 }, seven_day: null }, at: 1, stale: false, error: null } } });
  assert.equal(s.sources.limits.value.five_hour, null);
  assert.equal(s.sources.limits.value.seven_day, null);
});

test('SseParser joins events split across chunks, skips comments, accepts CRLF', () => {
  const p = new SseParser();
  assert.deepEqual(p.push(': keep-alive\n\nevent: snap'), []);
  assert.deepEqual(p.push('shot\r\ndata: {"a":1}\r\n\r\n'), [{ event: 'snapshot', data: '{"a":1}' }]);
  assert.deepEqual(p.push('data: x\ndata: y\n\n'), [{ event: 'message', data: 'x\ny' }]);
});

test('airhubStreamUrl builds the stream url and refuses other schemes', () => {
  assert.equal(airhubStreamUrl('http://127.0.0.1:8790'), 'http://127.0.0.1:8790/api/pulse/stream');
  assert.equal(airhubStreamUrl('http://127.0.0.1:8790/'), 'http://127.0.0.1:8790/api/pulse/stream');
  assert.throws(() => airhubStreamUrl('file:///c:/x'), /airhub.url/);
  assert.throws(() => airhubStreamUrl('not a url'), /airhub.url/);
});

test('a snapshot event puts the pulse online and emits it with the clock skew', () => {
  const { pulse, conns, changes } = rig();
  pulse.start();
  assert.equal(conns[0].url, 'http://127.0.0.1:8790/api/pulse/stream');
  conns[0].h.onChunk(sse('snapshot', LIVE));
  const v = pulse.view();
  assert.equal(v.online, true);
  assert.equal(v.skew, 500);
  assert.equal(v.snapshot.sources.burn.value.todayUsd, 40.2);
  assert.equal(changes.length, 1);
});

test('a source event replaces that one source; a bad one is ignored', () => {
  const { pulse, conns, changes } = rig();
  pulse.start();
  conns[0].h.onChunk(sse('snapshot', LIVE));
  const burn = { ...LIVE.sources.burn, value: { ...LIVE.sources.burn.value, todayUsd: 41 } };
  conns[0].h.onChunk(sse('source', { name: 'burn', state: burn }));
  assert.equal(pulse.view().snapshot.sources.burn.value.todayUsd, 41);
  conns[0].h.onChunk(sse('source', { name: 'nope', state: burn }));
  conns[0].h.onChunk('event: source\ndata: {broken\n\n');
  assert.equal(changes.length, 2);
});

test('reconnects with 2 s doubling to 60 s and logs offline once, connected once', () => {
  const { pulse, conns, timers, logs, changes } = rig();
  pulse.start();
  const delays = [];
  for (let i = 0; i < 7; i++) {
    conns[conns.length - 1].h.onClose('ECONNREFUSED');
    delays.push(timers[timers.length - 1].ms);
    timers[timers.length - 1].fn();
  }
  assert.deepEqual(delays, [2000, 4000, 8000, 16000, 32000, 60000, 60000]);
  assert.equal(logs.filter((l) => /offline/.test(l)).length, 1, logs.join('\n'));
  assert.equal(pulse.view().online, false);
  assert.equal(changes.length, 1, 'offline is announced once');
  conns[conns.length - 1].h.onChunk(sse('snapshot', LIVE));
  assert.equal(logs.filter((l) => /connected/.test(l)).length, 1);
  conns[conns.length - 1].h.onClose('socket hang up');
  assert.equal(timers[timers.length - 1].ms, 2000, 'a good snapshot resets the back-off');
});

test('stop closes the stream and schedules nothing more', () => {
  const { pulse, conns, timers } = rig();
  pulse.start();
  pulse.stop();
  assert.equal(conns[0].closed, true);
  conns[0].h.onClose('closed');
  assert.equal(timers.length, 0);
});

test('a bad airhub.url logs one actionable line and never connects', () => {
  const { pulse, conns, logs } = rig({ url: 'ftp://x' });
  pulse.start();
  assert.equal(conns.length, 0);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /airhub\.url/);
  assert.equal(pulse.view().online, false);
});

test('openPage launches only the fixed pulse page url', () => {
  const { pulse, spawned } = rig();
  assert.equal(PAGE_URL, 'https://hub.isru.dev/pulse.html');
  assert.equal(pulse.openPage(), true);
  assert.deepEqual(spawned, [{ cmd: 'explorer.exe', args: [PAGE_URL] }]);
});

test('httpConnect streams chunks from a real sse endpoint and reports the close', async () => {
  const server = http.createServer((req, res) => {
    assert.equal(req.headers.accept, 'text/event-stream');
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(sse('snapshot', LIVE));
    setTimeout(() => res.end(), 50);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const got = [];
  const reason = await new Promise((resolve) => {
    httpConnect(`http://127.0.0.1:${server.address().port}/api/pulse/stream`, { onChunk: (t) => got.push(t), onClose: resolve });
  });
  server.close();
  assert.match(got.join(''), /event: snapshot/);
  assert.equal(typeof reason, 'string');
});

test('httpConnect reports a non-200 answer as a close with the status', async () => {
  const server = http.createServer((req, res) => { res.writeHead(503).end(); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const reason = await new Promise((resolve) => {
    httpConnect(`http://127.0.0.1:${server.address().port}/api/pulse/stream`, { onChunk: () => {}, onClose: resolve });
  });
  server.close();
  assert.match(reason, /503/);
});

test('httpConnect reports a refused connection as a close', async () => {
  const server = http.createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  await new Promise((r) => server.close(r));
  const reason = await new Promise((resolve) => {
    httpConnect(`http://127.0.0.1:${port}/api/pulse/stream`, { onChunk: () => {}, onClose: resolve });
  });
  assert.match(reason, /ECONNREFUSED/);
});
