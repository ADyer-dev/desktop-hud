// unit tests for hostConflict (the warning when two HUDs of different kinds connect).
//   node --test companion/src/host-kind.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hostConflict } from './host-kind.js';

test('the same kind twice is not a conflict', () => {
  assert.equal(hostConflict([{ role: 'widget', host: 'desktop' }], { role: 'widget', host: 'desktop' }), null);
});

test('Wallpaper Engine plus the desktop host is a conflict', () => {
  const w = hostConflict([{ role: 'widget', host: 'we' }], { role: 'widget', host: 'desktop' });
  assert.match(w, /two HUDs are connected \(we and desktop\)/);
  assert.match(w, /turn one off/);
});

test('attach windows are ignored on either side', () => {
  assert.equal(hostConflict([{ role: 'widget', host: 'we' }], { role: 'attach' }), null);
  assert.equal(hostConflict([{ role: 'attach' }], { role: 'widget', host: 'desktop' }), null);
});

test('the first HUD never conflicts', () => {
  assert.equal(hostConflict([], { role: 'widget', host: 'we' }), null);
});

test('a page that sends no host kind counts as unknown', () => {
  assert.match(hostConflict([{ role: 'widget' }], { role: 'widget', host: 'desktop' }), /unknown and desktop/);
});
