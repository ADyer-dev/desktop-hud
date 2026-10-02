// unit tests for wallpaper/js/clock-style.js (issue #26): the clock's style settings, their
// defaults, the date and time formats, and the css variables the clock sets from them. defaults
// must set no variable at all, so the clock keeps today's look until a setting changes.
//   node --test companion/tools/clock-style.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const JS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'wallpaper', 'js');

/**
 * Loads clock-style.js in a vm context with an empty HUD.
 *
 * @returns {Record<string, unknown> & {DEFAULTS: Record<string, unknown>}} HUD.clockStyle
 */
function load() {
  const ctx = vm.createContext({ HUD: {}, Intl, Date, Math, Number, String, Object, Array, JSON });
  vm.runInContext(fs.readFileSync(path.join(JS, 'clock-style.js'), 'utf8'), ctx, { filename: 'clock-style.js' });
  return ctx.HUD.clockStyle;
}
const S = load();
const plain = (o) => JSON.parse(JSON.stringify(o));

test('every part has the same style settings; the widget has alignment, spacing and the date pattern', () => {
  const keys = Object.keys(S.DEFAULTS);
  for (const part of ['day', 'date', 'time']) {
    for (const prop of ['font', 'size', 'weight', 'tracking', 'upper', 'color', 'opacity', 'shadow_color', 'shadow_opacity', 'shadow_blur', 'shadow_x', 'shadow_y', 'outline_width', 'outline_color']) {
      assert.ok(keys.includes(`clock_${part}_${prop}`), `clock_${part}_${prop}`);
    }
  }
  for (const k of ['clock_align', 'clock_spacing', 'clock_pattern']) assert.ok(keys.includes(k), k);
  assert.equal(keys.length, 3 * 14 + 3);
});

test('defaults describe today\'s look', () => {
  const d = S.DEFAULTS;
  assert.equal(d.clock_day_font, '');
  assert.equal(d.clock_day_tracking, 18);
  assert.equal(d.clock_date_tracking, 28);
  assert.equal(d.clock_day_weight, 400);
  assert.equal(d.clock_time_weight, 700);
  assert.equal(d.clock_day_color, '#f4f4f4');
  assert.equal(d.clock_date_opacity, 82);
  assert.equal(d.clock_day_upper, true);
  assert.equal(d.clock_align, 'center');
  assert.equal(d.clock_pattern, 'MMM DD YYYY');
});

test('defaults, or no settings at all, set no css variable', () => {
  for (const v of Object.values(S.styleVars(S.DEFAULTS))) assert.equal(v, null);
  for (const v of Object.values(S.styleVars({}))) assert.equal(v, null);
});

test('formatDate: the default pattern gives the old date line', () => {
  for (const d of [new Date(2026, 9, 1), new Date(2025, 0, 9), new Date(2024, 11, 31)]) {
    const old = d.toLocaleDateString('en-US', { month: 'short', day: '2-digit', year: 'numeric' }).replace(',', '');
    assert.equal(S.formatDate(d, 'MMM DD YYYY'), old);
  }
});

test('formatDate: tokens, literal text in brackets, other characters as they are', () => {
  const d = new Date(2026, 9, 1);
  assert.equal(S.formatDate(d, 'YYYY-MM-DD'), '2026-10-01');
  assert.equal(S.formatDate(d, 'dddd, MMMM D'), 'Thursday, October 1');
  assert.equal(S.formatDate(d, 'DD.MM.YY'), '01.10.26');
  assert.equal(S.formatDate(d, 'ddd M/D'), 'Thu 10/1');
  assert.equal(S.formatDate(d, '[Day] D [of] MMMM'), 'Day 1 of October');
  assert.equal(S.formatDate(d, 'Q!'), 'Q!');
  assert.equal(S.formatDate(d, ''), 'Oct 01 2026', 'an empty pattern falls back to the default');
  assert.equal(S.formatDate(d, 42), 'Oct 01 2026', 'junk falls back to the default');
});

test('every preset pattern formats, and the default is the first preset', () => {
  assert.equal(S.PATTERNS[0].value, 'MMM DD YYYY');
  for (const p of S.PATTERNS) assert.ok(S.formatDate(new Date(2026, 9, 1), p.value).length > 0, p.value);
});

test('formatTime: 12 and 24 hours, with and without seconds', () => {
  const t = new Date(2026, 9, 1, 18, 5, 9);
  assert.equal(S.formatTime(t, { h24: false, seconds: false }), '6:05 PM');
  assert.equal(S.formatTime(t, { h24: true, seconds: false }), '18:05');
  assert.equal(S.formatTime(t, { h24: true, seconds: true }), '18:05:09');
  assert.equal(S.formatTime(t, { h24: false, seconds: true }), '6:05:09 PM');
  assert.equal(S.formatTime(new Date(2026, 9, 1, 0, 0, 0), { h24: false, seconds: false }), '12:00 AM');
  assert.equal(S.formatTime(new Date(2026, 9, 1, 0, 0, 0), { h24: true, seconds: false }), '00:00');
});

test('dayName: the full english weekday, in natural case (css does the upper case)', () => {
  assert.equal(S.dayName(new Date(2026, 9, 1)), 'Thursday');
});

test('styleVars: each changed setting sets its own variable', () => {
  const v = plain(S.styleVars({
    ...S.DEFAULTS,
    clock_day_size: 150, clock_day_tracking: 40, clock_day_weight: 300, clock_day_upper: false,
    clock_day_color: '#ff0000', clock_day_opacity: 50,
    clock_date_opacity: 60,
    clock_time_font: 'Arial',
    clock_align: 'left', clock_spacing: 150,
  }));
  assert.equal(v['--clock-day-size'], '1.5');
  assert.equal(v['--clock-day-tracking'], '0.4em');
  assert.equal(v['--clock-day-weight'], '300');
  assert.equal(v['--clock-day-case'], 'none');
  assert.equal(v['--clock-day-color'], 'rgb(255 0 0 / 0.5)');
  assert.equal(v['--clock-date-color'], 'rgb(255 255 255 / 0.6)', 'opacity alone recolours with the default colour');
  assert.equal(v['--clock-time-font'], '"Arial", sans-serif');
  assert.equal(v['--clock-align'], 'flex-start');
  assert.equal(v['--clock-text-align'], 'left');
  assert.equal(v['--clock-spacing'], '1.5');
  assert.equal(v['--clock-date-size'], null);
  assert.equal(v['--clock-time-color'], null);
});

test('styleVars: a shadow shows once it has blur or an offset; the day\'s carries a leading comma', () => {
  const none = plain(S.styleVars({ ...S.DEFAULTS, clock_day_shadow_color: '#ff0000' }));
  assert.equal(none['--clock-day-shadow'], null, 'a colour alone with no blur and no offset draws nothing');
  const v = plain(S.styleVars({ ...S.DEFAULTS, clock_day_shadow_blur: 4, clock_time_shadow_x: 2, clock_time_shadow_y: -3, clock_time_shadow_opacity: 100, clock_time_shadow_color: '#112233' }));
  assert.equal(v['--clock-day-shadow'], ', 0px 0px 4px rgb(0 0 0 / 0.6)');
  assert.equal(v['--clock-time-shadow'], '2px -3px 0px rgb(17 34 51 / 1)');
});

test('styleVars: an outline is a width in tenths of a pixel and a colour', () => {
  const v = plain(S.styleVars({ ...S.DEFAULTS, clock_date_outline_width: 15, clock_date_outline_color: '#00ff00' }));
  assert.equal(v['--clock-date-stroke'], '1.5px #00ff00');
  assert.equal(plain(S.styleVars({ ...S.DEFAULTS, clock_date_outline_color: '#00ff00' }))['--clock-date-stroke'], null);
});

test('styleVars: junk from the store falls back to the default or the nearest allowed value', () => {
  const v = plain(S.styleVars({
    ...S.DEFAULTS,
    clock_day_size: 'big', clock_date_size: 9999, clock_day_color: 'red', clock_align: 'diagonal',
    clock_day_font: 'Evil"; } body { x: "', clock_date_font: 'Ctrl\u0001', clock_time_font: 'x'.repeat(101),
  }));
  assert.equal(v['--clock-day-size'], null);
  assert.equal(v['--clock-date-size'], '2.5');
  assert.equal(v['--clock-day-color'], null);
  assert.equal(v['--clock-align'], null);
  assert.equal(v['--clock-day-font'], null);
  assert.equal(v['--clock-date-font'], null);
  assert.equal(v['--clock-time-font'], null);
});

test('fontStack: a usable family is quoted with a generic fallback; anything else is null', () => {
  assert.equal(S.fontStack('Segoe UI'), '"Segoe UI", sans-serif');
  assert.equal(S.fontStack('HUD Display'), '"HUD Display", sans-serif');
  assert.equal(S.fontStack(''), null);
  assert.equal(S.fontStack('a\\b'), null);
  assert.equal(S.fontStack(5), null);
});

test('BUNDLED names the fonts the page ships with', () => {
  assert.deepEqual(plain(S.BUNDLED), ['HUD Display', 'HUD Label', 'HUD Figure']);
});
