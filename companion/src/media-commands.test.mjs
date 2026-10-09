// unit tests for the helper media command lines (id optional, old id-less form unchanged).
//   node --test companion/src/media-commands.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mediaLine, seekLine, followLine, cleanId } from './media-commands.js';

test('mediaLine without an id keeps the old form', () => {
  assert.equal(mediaLine('playpause'), 'media playpause');
  assert.equal(mediaLine('next', ''), 'media next');
  assert.equal(mediaLine('prev', null), 'media prev');
});

test('mediaLine appends the session id, spaces and # kept', () => {
  assert.equal(mediaLine('next', 'Chrome#2'), 'media next Chrome#2');
  assert.equal(mediaLine('prev', 'C:\Program Files\a.exe'), 'media prev C:\Program Files\a.exe');
});

test('mediaLine rejects unknown actions', () => {
  assert.equal(mediaLine('explode'), null);
  assert.equal(mediaLine(undefined), null);
});

test('seekLine formats seconds, with optional id', () => {
  assert.equal(seekLine(12.5), 'seek 12.500');
  assert.equal(seekLine(3, 'Spotify'), 'seek 3.000 Spotify');
});

test('seekLine rejects negative and non-numeric positions', () => {
  assert.equal(seekLine(-1), null);
  assert.equal(seekLine('abc'), null);
  assert.equal(seekLine(Infinity), null);
});

test('followLine: id pins, empty returns to automatic', () => {
  assert.equal(followLine('Spotify'), 'follow Spotify');
  assert.equal(followLine(''), 'follow');
  assert.equal(followLine(undefined), 'follow');
});

test('cleanId drops non-strings and line breaks so an id cannot inject a command', () => {
  assert.equal(cleanId(42), '');
  assert.equal(cleanId({}), '');
  assert.equal(cleanId('a\nclipget'), '');
  assert.equal(cleanId('a\rb'), '');
  assert.equal(cleanId('  Chrome#2 '), 'Chrome#2');
  assert.equal(followLine('x\ncapture 1'), 'follow');
});
