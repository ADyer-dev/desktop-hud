// unit tests for the rotating log files in data/logs (issue #25). Every test writes into its own
// folder under the os temp dir, never into companion/data.
//   node --test companion/src/logs.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { LOG_DIR, MAX_BYTES, KEEP, rotationSteps, shouldRotate, formatLine, LogFile, createLogger, readLines, tailLines } from './logs.js';
import { DATA_DIR } from './config.js';

/**
 * Makes an empty folder under the os temp dir for one test.
 *
 * @returns {string} the folder path
 */
function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'hud-logs-'));
}

test('the logs folder is data/logs, the cap is 2 MiB, and 5 old files are kept', () => {
  assert.equal(LOG_DIR, path.join(DATA_DIR, 'logs'));
  assert.equal(MAX_BYTES, 2 * 1024 * 1024);
  assert.equal(KEEP, 5);
});

test('rotationSteps drops the oldest, shifts the rest up by one, and moves the live file to .1', () => {
  assert.deepEqual(rotationSteps('/l/a.log', 3), [
    { remove: '/l/a.log.3' },
    { from: '/l/a.log.2', to: '/l/a.log.3' },
    { from: '/l/a.log.1', to: '/l/a.log.2' },
    { from: '/l/a.log', to: '/l/a.log.1' },
  ]);
});

test('rotationSteps with keep 0 only removes the live file', () => {
  assert.deepEqual(rotationSteps('/l/a.log', 0), [{ remove: '/l/a.log' }]);
});

test('shouldRotate is true only when a non-empty file would pass the cap', () => {
  assert.equal(shouldRotate(0, 5000, 100), false, 'an empty file takes one oversized line');
  assert.equal(shouldRotate(90, 10, 100), false, 'exactly at the cap is fine');
  assert.equal(shouldRotate(90, 11, 100), true);
  assert.equal(shouldRotate(200, 1, 100), true);
});

test('formatLine stamps one line with an ISO time and ends it with a newline', () => {
  assert.equal(formatLine('hi', new Date('2026-10-01T12:00:00.000Z')), '[2026-10-01T12:00:00.000Z] hi\n');
});

test('LogFile creates its folder and appends lines', () => {
  const dir = path.join(tempDir(), 'logs');
  const f = new LogFile('part', { dir });
  f.write('one\n');
  f.write('two\n');
  assert.equal(f.path, path.join(dir, 'part.log'));
  assert.equal(fs.readFileSync(f.path, 'utf8'), 'one\ntwo\n');
});

test('LogFile rotates at the cap and keeps only `keep` old files', () => {
  const dir = tempDir();
  const f = new LogFile('part', { dir, maxBytes: 10, keep: 2 });
  for (const n of ['aaaaaaaa\n', 'bbbbbbbb\n', 'cccccccc\n', 'dddddddd\n']) f.write(n);
  assert.equal(fs.readFileSync(path.join(dir, 'part.log'), 'utf8'), 'dddddddd\n');
  assert.equal(fs.readFileSync(path.join(dir, 'part.log.1'), 'utf8'), 'cccccccc\n');
  assert.equal(fs.readFileSync(path.join(dir, 'part.log.2'), 'utf8'), 'bbbbbbbb\n');
  assert.equal(fs.existsSync(path.join(dir, 'part.log.3')), false);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['part.log', 'part.log.1', 'part.log.2']);
});

test('LogFile counts the size an earlier run left behind', () => {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, 'part.log'), 'x'.repeat(9));
  const f = new LogFile('part', { dir, maxBytes: 10, keep: 1 });
  f.write('yy\n');
  assert.equal(fs.readFileSync(path.join(dir, 'part.log'), 'utf8'), 'yy\n');
  assert.equal(fs.readFileSync(path.join(dir, 'part.log.1'), 'utf8'), 'x'.repeat(9));
});

test('LogFile never throws when the folder cannot be written', () => {
  const dir = tempDir();
  const blocker = path.join(dir, 'file');
  fs.writeFileSync(blocker, '');
  const f = new LogFile('part', { dir: path.join(blocker, 'logs') });
  assert.doesNotThrow(() => f.write('lost\n'));
});

test('createLogger writes stamped lines to <name>.log and echoes them when asked', () => {
  const dir = tempDir();
  const echoed = [];
  const log = createLogger('companion', { dir, echo: { write: (s) => echoed.push(s) } });
  log('hello');
  const text = fs.readFileSync(path.join(dir, 'companion.log'), 'utf8');
  assert.match(text, /^\[\d{4}-\d\d-\d\dT[^\]]+\] hello\n$/);
  assert.deepEqual(echoed, [text]);
});

test('tailLines forwards every line to out and keeps the last `keep` lines for a crash message', () => {
  const stream = Object.assign(new EventEmitter(), { setEncoding() {} });
  const out = [];
  const tail = tailLines(stream, (l) => out.push(l), 2);
  stream.emit('data', 'a\nb\nc\n');
  assert.deepEqual(out, ['a', 'b', 'c']);
  assert.deepEqual(tail(), ['b', 'c']);
});

test('tailLines without out only keeps the tail', () => {
  const stream = Object.assign(new EventEmitter(), { setEncoding() {} });
  const tail = tailLines(stream, null);
  stream.emit('data', '1\n2\n3\n4\n5\n6\n7\n');
  assert.deepEqual(tail(), ['3', '4', '5', '6', '7']);
});

test('readLines hands over complete, trimmed, non-empty lines across chunks', () => {
  const stream = Object.assign(new EventEmitter(), { setEncoding() {} });
  const lines = [];
  readLines(stream, (l) => lines.push(l));
  stream.emit('data', 'one\r\ntw');
  stream.emit('data', 'o\n\n  three  \nfour');
  assert.deepEqual(lines, ['one', 'two', 'three']);
});
