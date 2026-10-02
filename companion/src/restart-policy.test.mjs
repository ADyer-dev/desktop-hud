// unit tests for the respawn back-off used by host.js (no clock: the times are passed in).
//   node --test companion/src/restart-policy.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RestartPolicy, DELAYS_MS, RESET_AFTER_MS } from './restart-policy.js';

test('delays grow 2, 4, 8, 16, 32 s, then stay at 60 s', () => {
  const p = new RestartPolicy();
  const got = [];
  for (let i = 0; i < 7; i++) got.push(p.nextDelay(i * 1000, i * 1000 + 500));
  assert.deepEqual(got, [2000, 4000, 8000, 16000, 32000, 60000, 60000]);
});

test('the policy never gives up: the 100th quick crash still gets a 60 s retry', () => {
  const p = new RestartPolicy();
  let last = 0;
  for (let i = 0; i < 100; i++) last = p.nextDelay(0, 100);
  assert.equal(last, 60000);
});

test('10 minutes of uptime resets the back-off to 2 s', () => {
  const p = new RestartPolicy();
  for (let i = 0; i < 4; i++) p.nextDelay(0, 100);
  assert.equal(p.nextDelay(1_000_000, 1_000_000 + RESET_AFTER_MS), 2000);
  assert.equal(p.nextDelay(0, 100), 4000);
});

test('an uptime 1 ms under 10 minutes does not reset', () => {
  const p = new RestartPolicy();
  p.nextDelay(0, 100);
  p.nextDelay(0, 100);
  assert.equal(p.nextDelay(0, RESET_AFTER_MS - 1), 8000);
});

test('the shipped constants match the spec', () => {
  assert.deepEqual(DELAYS_MS, [2000, 4000, 8000, 16000, 32000, 60000]);
  assert.equal(RESET_AFTER_MS, 600000);
});

test('reset starts the back-off over at 2 s (pulse.js calls it on a good snapshot)', () => {
  const p = new RestartPolicy();
  p.nextDelay(0, 1);
  p.nextDelay(0, 1);
  p.reset();
  assert.equal(p.nextDelay(0, 1), 2000);
});
