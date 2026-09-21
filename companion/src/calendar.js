import ical from 'node-ical';
import { EventEmitter } from 'node:events';

const DAY = 86400000;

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

  stop() { clearInterval(this.timer); }
}
