// unit tests for the calendar feed (calendar.js, issue #13): it reads every enabled source,
// tags each event with its source's color, keeps a status for the sheet's status line and tests
// one address on request. addresses are secrets: they never reach the log or a reply.
//   node --test companion/src/calendar.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Calendar } from './calendar.js';

const G = 'https://calendar.google.com/calendar/ical/me%40example.com/private-SECRETG/basic.ics';
const W = 'https://outlook.office365.com/owa/calendar/abc/SECRETW/calendar.ics';

/**
 * Formats a date as an ics UTC timestamp.
 *
 * @param {Date} d - the moment
 * @returns {string} e.g. 20261001T090000Z
 */
const stamp = (d) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');

/**
 * Builds an ics feed with one event per title, each tomorrow at a different hour.
 *
 * @param {string[]} titles - the event titles
 * @returns {string} the calendar text
 */
function feed(titles) {
  const base = new Date(); base.setDate(base.getDate() + 1); base.setUTCHours(9, 0, 0, 0);
  const evs = titles.map((t, i) => {
    const s = new Date(base.getTime() + i * 3600000), e = new Date(s.getTime() + 1800000);
    return ['BEGIN:VEVENT', `UID:${t.replace(/\W/g, '')}@test`, `DTSTAMP:${stamp(s)}`, `DTSTART:${stamp(s)}`, `DTEND:${stamp(e)}`, `SUMMARY:${t}`, 'END:VEVENT'].join('\r\n');
  });
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', ...evs, 'END:VCALENDAR', ''].join('\r\n');
}

/**
 * Builds a fake fetch that answers by url.
 *
 * @param {Record<string, {status?: number, body?: string}>} byUrl - canned answers keyed by url
 * @returns {(url: string) => Promise<{ok: boolean, status: number, text: () => Promise<string>}>} the fake
 */
function fakeFetch(byUrl) {
  return async (url) => {
    const r = byUrl[url] || { status: 404 };
    const status = r.status ?? 200;
    return { ok: status === 200, status, text: async () => r.body ?? '' };
  };
}

/**
 * Makes a calendar with a log it records into.
 *
 * @param {Record<string, unknown>} cfg - the calendar config section
 * @param {Record<string, {status?: number, body?: string}>} byUrl - canned answers
 * @returns {{cal: Calendar, logs: string[]}} the calendar and its log lines
 */
function make(cfg, byUrl) {
  const logs = [];
  const cal = new Calendar({ refreshMinutes: 10, icsUrls: [], ...cfg }, (m) => logs.push(m), { fetchImpl: fakeFetch(byUrl) });
  return { cal, logs };
}

test('old icsUrls still work: they read as migrated sources', async () => {
  const { cal } = make({ icsUrls: [G] }, { [G]: { body: feed(['Standup']) } });
  assert.equal(cal.configured, true);
  await cal.refresh();
  assert.deepEqual(cal.events.map((e) => e.title), ['Standup']);
  assert.equal(cal.events[0].source, 'cal-1');
});

test('each event carries its source id and color; a disabled source is not read', async () => {
  const sources = [
    { id: 'home', name: 'Home', color: '#112233', enabled: true, url: G },
    { id: 'work', name: 'Work', color: '#445566', enabled: true, url: W },
    { id: 'off', name: 'Off', color: '#778899', enabled: false, url: 'https://example.com/SECRETOFF.ics' },
  ];
  const { cal } = make({ sources }, { [G]: { body: feed(['Gym']) }, [W]: { body: feed(['Review', 'Retro']) }, 'https://example.com/SECRETOFF.ics': { body: feed(['Hidden']) } });
  await cal.refresh();
  const byTitle = Object.fromEntries(cal.events.map((e) => [e.title, e]));
  assert.deepEqual(Object.keys(byTitle).sort(), ['Gym', 'Retro', 'Review']);
  assert.equal(byTitle.Gym.color, '#112233');
  assert.equal(byTitle.Review.color, '#445566');
  assert.equal(byTitle.Review.source, 'work');
  assert.notEqual(byTitle.Gym.id, byTitle.Review.id);
});

test('status: how many calendars, when they last synced, and which failed in plain words', async () => {
  const sources = [
    { id: 'home', name: 'Home', color: '#112233', enabled: true, url: G },
    { id: 'work', name: 'Work', color: '#445566', enabled: true, url: W },
    { id: 'off', name: 'Off', color: '#778899', enabled: false, url: W },
  ];
  const { cal, logs } = make({ sources }, { [G]: { body: feed(['Gym']) }, [W]: { status: 404 } });
  const seen = [];
  cal.on('status', (s) => seen.push(s));
  const before = Date.now();
  await cal.refresh();
  const s = cal.status();
  assert.equal(s.total, 3);
  assert.equal(s.enabled, 2);
  assert.ok(s.lastSync >= before);
  assert.equal(s.errors.length, 1);
  assert.equal(s.errors[0].name, 'Work');
  assert.match(s.errors[0].error, /404/);
  assert.equal(seen.length, 1, 'a refresh announces the new status');
  const text = JSON.stringify(s) + logs.join('\n');
  assert.ok(!text.includes('SECRET'), `an address leaked: ${text}`);
  assert.ok(logs.some((l) => l.includes('Work')), 'the log names the failing source');
});

test('a failed read keeps that source\'s last good events and still reports the error', async () => {
  const sources = [
    { id: 'home', name: 'Home', color: '#112233', enabled: true, url: G },
    { id: 'work', name: 'Work', color: '#445566', enabled: true, url: W },
  ];
  const byUrl = { [G]: { body: feed(['Gym']) }, [W]: { body: feed(['Review']) } };
  const { cal } = make({ sources }, byUrl);
  await cal.refresh();
  byUrl[G] = { status: 503 }; // a network blip on one source
  byUrl[W] = { body: feed(['Review', 'Retro']) };
  await cal.refresh();
  assert.deepEqual(cal.events.map((e) => e.title).sort(), ['Gym', 'Retro', 'Review']);
  assert.equal(cal.status().errors.length, 1);
  assert.equal(cal.status().errors[0].name, 'Home');
  assert.equal(cal.results.get('home').count, 1, 'the count reflects the events still shown');
});

test('a source that never read successfully shows no events after a failure', async () => {
  const { cal } = make({ sources: [{ id: 'home', name: 'Home', color: '#112233', enabled: true, url: G }] }, { [G]: { status: 503 } });
  await cal.refresh();
  assert.deepEqual(cal.events, []);
});

test('test({ id }) reads a saved source once and reports its event count', async () => {
  const sources = [{ id: 'home', name: 'Home', color: '#112233', enabled: false, url: G }];
  const { cal } = make({ sources }, { [G]: { body: feed(['A', 'B', 'C']) } });
  assert.deepEqual(await cal.test({ id: 'home' }), { ok: true, count: 3 });
  assert.equal(cal.events.length, 0, 'a test does not change the widget');
});

test('test({ url }) checks a typed address; bad ones get a plain reason, never the address', async () => {
  const { cal, logs } = make({ sources: [] }, { [W]: { body: feed(['X']) }, [G]: { status: 403 } });
  assert.deepEqual(await cal.test({ url: W }), { ok: true, count: 1 });
  const denied = await cal.test({ url: G });
  assert.equal(denied.ok, false);
  assert.match(denied.error, /refused|reset/i);
  const file = await cal.test({ url: 'C:\\Users\\me\\SECRET.ics' });
  assert.equal(file.ok, false);
  assert.match(file.error, /https|webcal/);
  const unknown = await cal.test({ id: 'nope' });
  assert.equal(unknown.ok, false);
  assert.match(unknown.error, /no calendar|not found|saved/i);
  assert.ok(!JSON.stringify([denied, file, unknown]).includes('SECRET'));
  assert.ok(!logs.join('\n').includes('SECRET'));
});

test('reconfigure with an emptied sources list clears the events and the status', async () => {
  const sources = [{ id: 'home', name: 'Home', color: '#112233', enabled: true, url: G }];
  const { cal } = make({ sources }, { [G]: { body: feed(['Gym']) } });
  await cal.refresh();
  assert.equal(cal.events.length, 1);
  assert.equal(cal.reconfigure({ refreshMinutes: 10, icsUrls: [], sources: [] }), true);
  assert.equal(cal.events.length, 0);
  assert.equal(cal.configured, false);
  assert.equal(cal.status().total, 0);
  assert.equal(cal.status().errors.length, 0);
  cal.stop();
});
