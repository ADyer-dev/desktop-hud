// which repo a draft lands in: the note naming a repo vs the one the widget sent (issue #39)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { namedRepo, draftRepo } from '../src/llm.js';

const HINTED = ['ADyer-dev/desktop-hud', 'ADyer-dev/sts2-spire-qol', 'ADyer-dev/sts2-event-atlas', 'ADyer-dev/sts2-mod-ideas'];

test('namedRepo matches full, bare and trimmed names', () => {
  assert.equal(namedRepo('desktop hud notifications do not scroll', HINTED), 'ADyer-dev/desktop-hud');
  assert.equal(namedRepo('desktop-hud: issues tab loses the repo', HINTED), 'ADyer-dev/desktop-hud');
  assert.equal(namedRepo('spire qol: map ping button', HINTED), 'ADyer-dev/sts2-spire-qol');
  assert.equal(namedRepo('notifications do not scroll', HINTED), null);
  assert.equal(namedRepo('port the event atlas odds into spire qol', HINTED), null, 'two repos named: no pin');
});

test('a kept repo gives way to the one the note names', () => {
  assert.equal(draftRepo('desktop hud notifications do not scroll', 'ADyer-dev/sts2-spire-qol', false, HINTED), 'ADyer-dev/desktop-hud');
});

test('a kept repo holds when the note names none', () => {
  assert.equal(draftRepo('notifications do not scroll', 'ADyer-dev/sts2-spire-qol', false, HINTED), 'ADyer-dev/sts2-spire-qol');
});

test('a picked repo always holds', () => {
  assert.equal(draftRepo('desktop hud notifications do not scroll', 'ADyer-dev/sts2-spire-qol', true, HINTED), 'ADyer-dev/sts2-spire-qol');
});

test('the note can only redirect within the given set', () => {
  assert.equal(draftRepo('sync the obsidian vault', 'ADyer-dev/desktop-hud', false, HINTED), 'ADyer-dev/desktop-hud');
});
