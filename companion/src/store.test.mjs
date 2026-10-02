// unit tests for the companion store's accepted keys (store.js). Store.prototype.set runs on a
// stand-in object, so no test ever writes data/store.json.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from './store.js';

/**
 * Builds a stand-in store whose flush writes nothing.
 *
 * @returns {{data: Record<string, unknown>, saveTimer: null, flush: () => void, set: (k: string, v: unknown) => boolean}} the stand-in
 */
function fakeStore() {
  const s = { data: {}, saveTimer: null, flush() {} };
  s.set = (k, v) => { const ok = Store.prototype.set.call(s, k, v); clearTimeout(s.saveTimer); return ok; };
  return s;
}

test('the wallpaper widget\'s favourites, hidden pictures and pause are a store key (#12)', () => {
  const s = fakeStore();
  const value = { favorites: { 'beach.jpg': true }, hidden: { 'city.png': true }, paused: false };
  assert.equal(s.set('wallpaper', value), true);
  assert.deepEqual(s.data.wallpaper, value);
});

test('an unknown key is refused', () => {
  const s = fakeStore();
  assert.equal(s.set('nope', 1), false);
  assert.equal('nope' in s.data, false);
});
