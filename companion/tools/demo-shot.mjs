// renders the wallpaper with made-up data and saves a screenshot, for the readme and wallpaper
// engine's preview. runs the real ui through the test harness, so no real terminals,
// notifications, calendar or store data can appear in the image.
//
//   node tools/demo-shot.mjs [out.png] [width] [height]
import path from 'node:path';
import { open } from '../test/harness.mjs';

const [out = 'demo.png', width = '1920', height = '1080'] = process.argv.slice(2);
const now = Date.now();
/**
 * builds a timestamp for today at a local wall-clock time
 *
 * @param {number} hours - hour of the day, 0-23
 * @param {number} [minutes=0] - minute of the hour
 * @returns {number} epoch milliseconds
 */
const at = (hours, minutes = 0) => { const d = new Date(now); d.setHours(hours, minutes, 0, 0); return d.getTime(); };
/**
 * builds a timestamp a number of minutes before now
 *
 * @param {number} minutes - how long ago
 * @returns {number} epoch milliseconds
 */
const ago = (minutes) => now - minutes * 60_000;

const state = {
  terms: [{ id: 't1', title: 'MINGW64:/c/dev/desktop-hud', profile: 'bash', popped: false }],
  todos: [
    { id: 'a', text: 'Review the calendar retry change', done: false },
    { id: 'b', text: 'Ship the voice-note drafts', done: false },
    { id: 'c', text: 'Record a demo for the README', done: false },
    { id: 'd', text: 'Rotate the GitHub token', done: true },
  ],
  notes: [{ id: 'n1', text: 'Standup: demo the terminal split grid' }],
  events: [
    { id: 'c/1', title: 'Design review', location: '', start: at(10), end: at(10, 45), allDay: false, meet: '', source: 'c', color: '#5b8def' },
    { id: 'c/2', title: 'Lunch with Sam', location: '', start: at(12, 30), end: at(13, 30), allDay: false, meet: '', source: 'c', color: '#3fb37f' },
    { id: 'c/3', title: '1:1', location: '', start: at(15), end: at(15, 30), allDay: false, meet: '', source: 'c', color: '#e0a03a' },
  ],
  calendarConfigured: true,
  nowPlaying: { active: true, title: 'Night Drive', artist: 'Sample Artist', album: 'Demo Album', app: 'Spotify', playing: true, position: 74, duration: 213 },
  notifs: [
    { id: 'x1', app: 'GitHub', time: ago(4), title: 'CI passed on main', body: 'test: 395 passed' },
    { id: 'x2', app: 'Calendar', time: ago(12), title: 'Design review in 15 minutes', body: '' },
  ],
};

const hud = await open({ state, viewport: { width: Number(width), height: Number(height) } });
try {
  // a scripted prompt; the real companion streams pty output the same way
  const prompt = '\x1b[32mdev@hud\x1b[0m \x1b[35mMINGW64\x1b[0m \x1b[33m~/dev/desktop-hud\x1b[0m (main)\r\n$ ';
  await hud.push({ t: 'term.data', id: 't1', data: prompt + 'npm test\r\n\x1b[32m✔\x1b[0m tests 395  pass 395  fail 0\r\n' + prompt });
  await new Promise((r) => setTimeout(r, 800));
  console.log(await hud.screenshot(path.resolve(out)));
  const errors = hud.errors ?? [];
  if (errors.length) console.error('page errors:', errors);
} finally {
  await hud.close();
}
