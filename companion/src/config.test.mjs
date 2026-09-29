// unit tests for the shipped defaults in config.js.
//   node --test companion/src/config.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULTS } from './config.js';

test('the filer model unloads within 30 s idle: wake is about 1.6 s, idle vram is wasted', () => {
  const s = DEFAULTS.llm.sleepSeconds;
  assert.ok(s > 0 && s <= 30, `sleepSeconds=${s}`);
});

test('the loopback audio feed is off by default: output capture starts only when config.json opts in', () => {
  assert.equal(DEFAULTS.audio.loopback, false);
});
