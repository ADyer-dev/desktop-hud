// unit tests for the pure half of the model matrix bench (model-matrix.js).
//   node --test companion/tools/model-matrix.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseManifest, summaryFor, renderMarkdown, footprintFromSamples } from './model-matrix.js';

test('parseManifest keeps valid entries and fills defaults', () => {
  const rows = parseManifest(JSON.stringify([
    { tag: 'qwen', model: 'D:/models/q.gguf' },
    { tag: 'moe', model: 'D:/models/m.gguf', cpuMoe: 36, gpuLayers: 99 },
  ]));
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], { tag: 'qwen', model: 'D:/models/q.gguf', cpuMoe: 0, gpuLayers: 99, ctx: 4096 });
  assert.equal(rows[1].cpuMoe, 36);
});

test('parseManifest rejects entries without a tag or model path', () => {
  assert.throws(() => parseManifest(JSON.stringify([{ model: 'x.gguf' }])), /tag/);
  assert.throws(() => parseManifest(JSON.stringify([{ tag: 'a' }])), /model/);
  assert.throws(() => parseManifest('{"not":"a list"}'), /list/);
});

test('summaryFor returns the last summary line with the tag and route flag', () => {
  const lines = [
    JSON.stringify({ tag: 'a', route: false, exact: 1 }),
    JSON.stringify({ tag: 'a', route: true, exact: 5 }),
    JSON.stringify({ tag: 'a', route: false, exact: 9 }),
    'garbage',
  ].join('\n');
  assert.equal(summaryFor(lines, 'a', false).exact, 9);
  assert.equal(summaryFor(lines, 'a', true).exact, 5);
  assert.equal(summaryFor(lines, 'zzz', false), null);
});

test('footprintFromSamples derives ram, vram and idle cpu percent', () => {
  const fp = footprintFromSamples({
    vramBaseMiB: 2000,
    loaded: { vramMiB: 5100, wsMiB: 3300, privMiB: 600, cpuMs: 1000, at: 0 },
    asleep: { vramMiB: 2300, wsMiB: 400, privMiB: 500, cpuMs: 1010, at: 5000 },
    asleepLater: { vramMiB: 2300, wsMiB: 400, privMiB: 500, cpuMs: 1030, at: 10000 },
    afterKill: { vramMiB: 2010 },
  });
  assert.equal(fp.vramLoadedMiB, 3100);
  assert.equal(fp.vramAsleepMiB, 300);
  assert.equal(fp.vramLeakMiB, 10);
  assert.equal(fp.ramLoadedMiB, 3300);
  assert.equal(fp.ramAsleepMiB, 400);
  assert.equal(fp.idleCpuPct, 0.4); // 20 ms of cpu over 5000 ms wall
});

test('renderMarkdown prints one row per model with the key numbers', () => {
  const md = renderMarkdown([{
    tag: 'qwen3.5-4b', sizeGB: 2.7, exact: 25, primary: 28, n: 32, avgExtraLabels: 0.13,
    p50: 470, p90: 530, coldMs: 1700, vramLoadedMiB: 3100, vramAsleepMiB: 300, ramLoadedMiB: 3300, ramAsleepMiB: 400, idleCpuPct: 0.4,
    cpuP50: 4200, repoOk: 30, routeExact: 18, error: '',
  }]);
  assert.match(md, /\| qwen3\.5-4b \|/);
  assert.match(md, /25\/32/);
  assert.match(md, /0\.47 s/);
  assert.match(md, /3\.1 GB/);
  assert.match(md, /Model \|/);
});

test('renderMarkdown shows an error row instead of numbers when a model failed', () => {
  const md = renderMarkdown([{ tag: 'broken', error: 'llama-server keeps exiting' }]);
  assert.match(md, /broken/);
  assert.match(md, /keeps exiting/);
});
