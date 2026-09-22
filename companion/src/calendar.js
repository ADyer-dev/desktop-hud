import ical from 'node-ical';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';

const DAY = 86400000;

// google's ics export carries a meeting's meet link up to three ways: an X-GOOGLE-CONFERENCE
// property (node-ical drops the "X-" and stores it as GOOGLE-CONFERENCE), the location, and a
// "Join with Google Meet: …" line in the description. the first hit wins, in that order.
// only meet.google.com links are kept: the widget hands an event id back and the companion
// launches the stored url in the browser, so the url must be nothing but a meet link
// (no commas either: explorer.exe splits its command line on them). the query string is
// kept because ?authuser=N picks the google account when several are signed in.
const MEET_URL = /https:\/\/meet\.google\.com\/[A-Za-z0-9][A-Za-z0-9/_-]*(?:\?[A-Za-z0-9=&_.%-]*)?/;
const MEET_ONLY = new RegExp(`^${MEET_URL.source}$`);

// node-ical stores a property either as a string or as { params, val } when it had parameters
const text = (v) => String(v?.val ?? v ?? '');

// the meet link of one occurrence: an overridden instance (src) may carry its own, otherwise
// the master event's (ev) applies. '' when the event has no google meet.
function meetLink(src, ev) {
  const fields = [src['GOOGLE-CONFERENCE'], ev['GOOGLE-CONFERENCE'], src.location, src.description, ev.description];
  for (const f of fields) {
    const m = text(f).match(MEET_URL);
    if (m) return m[0];
  }
  return '';
}

// Expands one VEVENT (including RRULE recurrences, EXDATEs and overridden
// instances) into concrete occurrences inside [from, to).
function occurrences(ev, from, to) {
  const durationMs = ev.end ? ev.end - ev.start : (ev.datetype === 'date' ? DAY : 0);
  const allDay = ev.datetype === 'date';
  const out = [];
  const push = (start, src = ev) => {
    const s = new Date(start);
    out.push({
      id: `${ev.uid}@${s.toISOString()}`,
      title: String(src.summary?.val ?? src.summary ?? '(no title)'),
      location: String(src.location?.val ?? src.location ?? ''),
      start: s.getTime(),
      end: src.end && src !== ev ? new Date(src.end).getTime() : s.getTime() + durationMs,
      allDay,
      meet: meetLink(src, ev), // '' = not a google meet; the widget makes rows with one clickable
    });
  };

  if (!ev.rrule) {
    if (ev.start < to && new Date(ev.start.getTime() + durationMs) > from) push(ev.start);
    return out;
  }
  const exdates = new Set(Object.values(ev.exdate || {}).map((d) => new Date(d).toISOString().slice(0, 10)));
  for (const date of ev.rrule.between(new Date(from.getTime() - durationMs), to, true)) {
    const key = date.toISOString().slice(0, 10);
    if (exdates.has(key)) continue;
    const override = ev.recurrences?.[key];
    if (override) {
      if (override.status !== 'CANCELLED') push(override.start, override);
    } else {
      push(date);
    }
  }
  return out;
}

export class Calendar extends EventEmitter {
  constructor(cfg, log) {
    super();
    this.cfg = cfg;
    this.log = log;
    this.events = [];
    this.timer = null;
  }

  start() {
    if (!this.cfg.icsUrls.length) return;
    this.refresh();
    this.timer = setInterval(() => this.refresh(), this.cfg.refreshMinutes * 60000);
  }

  // applies an edited calendar section without a companion restart (a restart would end
  // every terminal session). no-op when nothing changed; an emptied list clears the widget.
  reconfigure(cfg) {
    if (JSON.stringify(cfg) === JSON.stringify(this.cfg)) return false;
    this.stop();
    this.cfg = cfg;
    if (cfg.icsUrls.length) this.start();
    else { this.events = []; this.emit('changed', this.events); }
    return true;
  }

  async refresh() {
    const now = new Date();
    const from = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const to = new Date(now.getFullYear(), now.getMonth() + 3, 1);
    const all = [];
    for (const url of this.cfg.icsUrls) {
      try {
        // a published ics link, or a path to an exported .ics file on disk
        // (icloud and outlook hand out webcal:// links, which are plain https underneath)
        const src = url.replace(/^webcal:/i, 'https:');
        const data = /^https?:\/\//i.test(src) ? await ical.async.fromURL(src) : await ical.async.parseFile(src);
        for (const ev of Object.values(data)) {
          if (ev.type === 'VEVENT' && ev.start && ev.status !== 'CANCELLED') all.push(...occurrences(ev, from, to));
        }
      } catch (e) {
        this.log(`calendar ${url.slice(0, 40)}…: ${e.message}`);
      }
    }
    all.sort((a, b) => a.start - b.start);
    this.events = all;
    this.emit('changed', all);
  }

  // opens the google meet of one of our own events in the default browser. the widget names
  // an event id, never a url, so nothing outside the parsed feeds can be launched; the stored
  // link is checked against the meet pattern again on the way out and passed as a single argv
  // entry with no shell. false when the id is unknown (feed changed) or the event has no meet.
  open(id) {
    const ev = this.events.find((e) => e.id === id);
    if (!ev || !ev.meet || !MEET_ONLY.test(ev.meet)) return false;
    spawn('explorer.exe', [ev.meet], { detached: true, stdio: 'ignore' }).unref();
    this.log(`calendar: opened meet for "${ev.title}"`);
    return true;
  }

  stop() { clearInterval(this.timer); }
}
