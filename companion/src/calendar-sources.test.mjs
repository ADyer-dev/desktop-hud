// unit tests for calendar sources (issue #13): the list of calendars the calendar widget's sheet
// edits. each source has a name, a color, an enabled flag and a secret ics address that never
// leaves the companion. the old calendar.icsUrls list migrates into sources without loss.
//   node --test companion/src/calendar-sources.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PALETTE, guessName, sourcesFromUrls, effectiveSources, maskSources, checkSources,
  fetchIcs, CalendarFetchError, isIcsAddress,
} from './calendar-sources.js';

const G = 'https://calendar.google.com/calendar/ical/me%40example.com/private-SECRETG/basic.ics';
const O = 'https://outlook.office365.com/owa/calendar/abc/SECRETO/calendar.ics';
const I = 'webcal://p42-caldav.icloud.com/published/2/SECRETI';

test('guessName names a source after its provider, else "Calendar N"', () => {
  assert.equal(guessName(G, 0), 'Google Calendar');
  assert.equal(guessName(O, 1), 'Outlook');
  assert.equal(guessName('https://outlook.live.com/owa/calendar/x/y/calendar.ics', 1), 'Outlook');
  assert.equal(guessName(I, 2), 'iCloud');
  assert.equal(guessName('https://example.com/team.ics', 3), 'Calendar 4');
  assert.equal(guessName('not a url', 0), 'Calendar 1');
});

test('sourcesFromUrls migrates every old url, in order, with stable ids and palette colors', () => {
  const s = sourcesFromUrls([G, O, I]);
  assert.equal(s.length, 3);
  assert.deepEqual(s.map((x) => x.id), ['cal-1', 'cal-2', 'cal-3']);
  assert.deepEqual(s.map((x) => x.url), [G, O, I]);
  assert.deepEqual(s.map((x) => x.color), PALETTE.slice(0, 3));
  assert.ok(s.every((x) => x.enabled === true));
  assert.deepEqual(s.map((x) => x.name), ['Google Calendar', 'Outlook', 'iCloud']);
});

test('sourcesFromUrls numbers repeated provider names', () => {
  const s = sourcesFromUrls([G, G.replace('SECRETG', 'SECRETH')]);
  assert.deepEqual(s.map((x) => x.name), ['Google Calendar', 'Google Calendar 2']);
});

test('effectiveSources: a saved sources list wins; without one the old icsUrls migrate', () => {
  assert.deepEqual(effectiveSources({ icsUrls: [G] }).map((x) => x.url), [G]);
  const saved = [{ id: 'work', name: 'Work', color: '#112233', enabled: false, url: O }];
  assert.deepEqual(effectiveSources({ icsUrls: [G], sources: saved }), saved);
  assert.deepEqual(effectiveSources({ icsUrls: [G], sources: [] }), [], 'an emptied list stays empty');
  assert.deepEqual(effectiveSources({}), []);
  assert.deepEqual(effectiveSources(undefined), []);
});

test('effectiveSources repairs hand-edited entries: bad color, missing id, name or enabled', () => {
  const s = effectiveSources({ sources: [{ url: G, color: 'red' }, { id: 'x', name: '  Team ', url: O, enabled: 'yes' }, 'junk', { name: 'no url' }] });
  assert.equal(s.length, 2, 'entries without a url string are dropped');
  assert.match(s[0].id, /^[a-z0-9-]+$/);
  assert.equal(s[0].color, PALETTE[0]);
  assert.equal(s[0].name, 'Google Calendar');
  assert.equal(s[0].enabled, true);
  assert.equal(s[1].name, 'Team');
  assert.equal(s[1].enabled, true);
});

test('effectiveSources gives an entry without an id the same id on every read', () => {
  const cal = { sources: [{ url: G }, { id: 'cal-1', url: O }, { url: I }] };
  const a = effectiveSources(cal).map((s) => s.id);
  assert.deepEqual(effectiveSources(cal).map((s) => s.id), a);
  assert.equal(new Set(a).size, 3, 'ids stay unique');
});

test('maskSources replaces every address with { set } and keeps the rest', () => {
  const m = maskSources([{ id: 'a', name: 'A', color: '#000000', enabled: true, url: G }, { id: 'b', name: 'B', color: '#ffffff', enabled: false, url: '' }]);
  assert.deepEqual(m, [
    { id: 'a', name: 'A', color: '#000000', enabled: true, url: { set: true } },
    { id: 'b', name: 'B', color: '#ffffff', enabled: false, url: { set: false } },
  ]);
  assert.ok(!JSON.stringify(m).includes('SECRET'));
});

test('checkSources keeps the stored address for { set: true } or a missing url, and takes a new one', () => {
  const cur = sourcesFromUrls([G, O]);
  const out = checkSources([
    { id: 'cal-1', name: 'Home', color: '#123456', enabled: false, url: { set: true } },
    { id: 'cal-2', name: 'Work', color: '#654321', enabled: true },
    { name: '', color: '#abcdef', enabled: true, url: `  ${I}  ` },
  ], cur);
  assert.equal(out.length, 3);
  assert.deepEqual(out[0], { id: 'cal-1', name: 'Home', color: '#123456', enabled: false, url: G });
  assert.deepEqual(out[1], { id: 'cal-2', name: 'Work', color: '#654321', enabled: true, url: O });
  assert.equal(out[2].url, I, 'trimmed');
  assert.equal(out[2].name, 'iCloud', 'an empty name is guessed from the address');
  assert.match(out[2].id, /^cal-[a-z0-9]+$/, 'a new source gets an id');
  assert.ok(!cur.some((c) => c.id === out[2].id));
});

test('checkSources: a left-out source is removed', () => {
  const cur = sourcesFromUrls([G, O]);
  assert.deepEqual(checkSources([{ id: 'cal-2', url: { set: true } }], cur).map((s) => s.url), [O]);
  assert.deepEqual(checkSources([], cur), []);
});

test('checkSources refuses bad input with a message that names the entry, never the value', () => {
  const cur = sourcesFromUrls([G]);
  const bad = [
    ['nope', /list/],
    [[{ id: 'new', name: 'x', url: { set: true } }], /sources\[0\]\.url/],
    [[{ name: 'x' }], /sources\[0\]\.url/],
    [[{ url: 'javascript:alert(1)' }], /sources\[0\]\.url/],
    [[{ url: 'ftp://SECRET.example/x.ics' }], /sources\[0\]\.url/],
    [[{ id: 'cal-1', url: { set: true }, color: 'red' }], /sources\[0\]\.color/],
    [[{ id: 'cal-1', url: { set: true }, name: 'x'.repeat(200) }], /sources\[0\]\.name/],
    [[{ id: 'cal-1', url: { set: true }, enabled: 'yes' }], /sources\[0\]\.enabled/],
    [[{ id: 'cal-1', url: { set: true } }, { id: 'cal-1', url: { set: true } }], /sources\[1\]\.id/],
    [[{ id: '../etc', url: G }], /sources\[0\]\.id/],
    [Array.from({ length: 51 }, () => ({ url: G })), /50/],
  ];
  for (const [v, re] of bad) {
    assert.throws(() => checkSources(v, cur), (e) => e instanceof Error && re.test(e.message) && !e.message.includes('SECRET') && !e.message.includes('alert'), JSON.stringify(v).slice(0, 80));
  }
});

test('isIcsAddress takes http, https and webcal only', () => {
  assert.ok(isIcsAddress(G));
  assert.ok(isIcsAddress(I));
  assert.ok(!isIcsAddress('file:///C:/x.ics'));
  assert.ok(!isIcsAddress('C:\\x.ics'));
  assert.ok(!isIcsAddress(42));
});

/**
 * Builds a fake fetch that answers every call with one canned response.
 *
 * @param {{status?: number, body?: string, throws?: Error}} r - the canned answer
 * @returns {{fetchImpl: (url: string) => Promise<{ok: boolean, status: number, text: () => Promise<string>}>, calls: string[]}} the fake and the urls it saw
 */
function fakeFetch(r) {
  const calls = [];
  return {
    calls,
    fetchImpl: async (url) => {
      calls.push(url);
      if (r.throws) throw r.throws;
      const status = r.status ?? 200;
      return { ok: status >= 200 && status < 300, status, text: async () => r.body ?? '' };
    },
  };
}

const ICS = 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR\r\n';

test('fetchIcs turns webcal into https and returns the calendar text', async () => {
  const f = fakeFetch({ body: ICS });
  assert.equal(await fetchIcs(I, { fetchImpl: f.fetchImpl }), ICS);
  assert.match(f.calls[0], /^https:\/\/p42-caldav/);
});

test('fetchIcs explains each failure in plain words and never quotes the address', async () => {
  const cause = (code) => Object.assign(new TypeError('fetch failed'), { cause: { code } });
  const cases = [
    [{ status: 404 }, /not found|no calendar/i],
    [{ status: 403 }, /refused|reset/i],
    [{ status: 401 }, /refused|reset/i],
    [{ status: 500 }, /500/],
    [{ body: '<html>sign in</html>' }, /not .*calendar file|iCal/i],
    [{ throws: cause('ENOTFOUND') }, /could not find|check the address/i],
    [{ throws: cause('ECONNREFUSED') }, /refused/i],
    [{ throws: Object.assign(new Error('timed out'), { name: 'TimeoutError' }) }, /did not answer/i],
    [{ throws: new Error('weird') }, /could not download/i],
  ];
  for (const [r, re] of cases) {
    await assert.rejects(fetchIcs(G, { fetchImpl: fakeFetch(r).fetchImpl }), (e) => e instanceof CalendarFetchError && re.test(e.message) && !e.message.includes('SECRET') && !e.message.includes('google.com'), JSON.stringify(r));
  }
});
