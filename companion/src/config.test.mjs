// unit tests for the shipped defaults in config.js.
//   node --test companion/src/config.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULTS, validateDesktopHost } from './config.js';

test('the filer model unloads within 30 s idle: wake is about 1.6 s, idle vram is wasted', () => {
  const s = DEFAULTS.llm.sleepSeconds;
  assert.ok(s > 0 && s <= 30, `sleepSeconds=${s}`);
});

test('the loopback audio feed is off by default: output capture starts only when config.json opts in', () => {
  assert.equal(DEFAULTS.audio.loopback, false);
});

test('desktop mode is on by default (no Wallpaper Engine needed) and aims at the single non-primary monitor', () => {
  assert.deepEqual(DEFAULTS.desktopHost, { enabled: true, monitor: 'secondary' });
});

test('no background folder ships: config.json backgrounds.folder names one per machine', () => {
  assert.deepEqual(DEFAULTS.backgrounds, { folder: '' });
});

test('validateDesktopHost accepts the defaults and a monitor name', () => {
  assert.deepEqual(validateDesktopHost({ enabled: false, monitor: 'secondary' }), []);
  assert.deepEqual(validateDesktopHost({ enabled: true, monitor: 'MSI MP165 E6' }), []);
});

test('validateDesktopHost rejects an enabled that is not a boolean', () => {
  const problems = validateDesktopHost({ enabled: 'yes', monitor: 'secondary' });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /desktopHost.enabled must be true or false/);
});

test('validateDesktopHost rejects an empty or missing monitor', () => {
  assert.match(validateDesktopHost({ enabled: true, monitor: '  ' })[0], /desktopHost.monitor must be/);
  assert.match(validateDesktopHost({ enabled: true })[0], /desktopHost.monitor must be/);
});

test('validateDesktopHost rejects a desktopHost that is not an object', () => {
  assert.match(validateDesktopHost(null)[0], /desktopHost must be an object/);
  assert.match(validateDesktopHost([])[0], /desktopHost must be an object/);
});

test('no local-only repo is listed by default: config.json github.localRepos opts each one in', () => {
  assert.deepEqual(DEFAULTS.github.localRepos, []);
});
