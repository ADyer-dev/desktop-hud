// clock style customization in a real browser (issue #26): the clock's sheet edits the day name,
// the date and the time separately, plus alignment, line spacing and the date format. Changes
// show at once on the clock and in the sheet's preview, are saved in the settings store, and a
// section's Reset puts that section back. With no setting changed the clock looks as it did.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { open } from './harness.mjs';

const FONTS = ['Arial', 'Bahnschrift', 'Segoe UI'];
let hud, fontCalls = 0;
before(async () => {
  hud = await open({
    routes: {
      /**
       * Stands in for the companion's installed-font list.
       *
       * @param {URL} url - the request url
       * @param {import('node:http').ServerResponse} res - the response
       * @param {import('node:http').IncomingMessage} req - the request; the token comes in its header, never the url
       * @returns {void}
       */
      '/fonts/list': (url, res, req) => {
        fontCalls++;
        res.writeHead(req.headers['x-hud-token'] === 'harness' && !url.searchParams.has('token') ? 200 : 403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ families: FONTS }));
      },
    },
  });
});
after(() => hud?.close());
beforeEach(() => hud.evaluate(() => {
  HUD.widgets.closeSheet();
  for (const k of Object.keys(HUD.clockStyle.DEFAULTS)) if (k in HUD.settings.get()) HUD.settings.reset(k);
  document.documentElement.classList.remove('bg-photo');
}));

/**
 * Reads the computed styles that make the clock's look, for the day, the date and the time.
 *
 * @param {string} [root] - the clock root: the widget or the sheet's preview
 * @returns {Promise<Record<string, Record<string, string>>>} part -> style name -> value
 */
const looks = (root = '#w-clock') => hud.evaluate((r) => {
  const props = ['fontFamily', 'fontSize', 'fontWeight', 'letterSpacing', 'color', 'textShadow', 'webkitTextStrokeWidth', 'webkitTextStrokeColor', 'marginTop', 'marginRight'];
  const el = document.querySelector(r);
  const pick = (sel) => { const cs = getComputedStyle(el.querySelector(sel)); return Object.fromEntries(props.map((p) => [p, cs[p]])); };
  const cs = getComputedStyle(el);
  // chrome 159+ reports flex-start/flex-end as flow-start/flow-end; both render the same
  const align = (v) => v.replace(/^flow-/, 'flex-');
  return { day: pick('.hero-day'), meta: pick('.hero-meta'), date: pick('.hero-date'), time: pick('.hero-time'), root: { alignItems: align(cs.alignItems), textAlign: cs.textAlign } };
}, root);

/**
 * Opens the clock sheet with every section expanded.
 *
 * @returns {Promise<void>} resolves once open
 */
const openSheet = () => hud.evaluate(() => {
  HUD.widgets.openSheet('clock');
  for (const d of document.querySelectorAll('#widget-sheet .clock-group')) d.open = true;
});

/**
 * Scrolls an element of the sheet into view, as a user would, then clicks it.
 *
 * @param {object} page - the harness page
 * @param {string} selector - the element
 * @returns {Promise<void>} resolves once clicked
 */
const clickIn = async (page, selector) => {
  await page.evaluate((s) => document.querySelector(s).scrollIntoView({ block: 'center' }), selector);
  await page.click(selector);
};

/**
 * Moves a range input in the sheet the way a drag does: one input event per step.
 *
 * @param {string} key - the setting key of the row
 * @param {number[]} values - the values passed while dragging
 * @returns {Promise<void>} resolves once all events were handled
 */
const drag = (key, values) => hud.evaluate((k, vs) => {
  const r = document.querySelector(`#widget-sheet .clock-row[data-key="${k}"] input[type=range]`);
  for (const v of vs) { r.value = String(v); r.dispatchEvent(new Event('input', { bubbles: true })); }
}, key, values);

/**
 * Picks a colour in the sheet's colour input for a setting.
 *
 * @param {string} key - the setting key of the row
 * @param {string} hex - '#rrggbb'
 * @returns {Promise<void>} resolves once handled
 */
const pickColor = (key, hex) => hud.evaluate((k, v) => {
  const c = document.querySelector(`#widget-sheet .clock-row[data-key="${k}"] input[type=color]`);
  c.value = v; c.dispatchEvent(new Event('input', { bubbles: true }));
}, key, hex);

/**
 * Returns the newest settings the page saved to the companion store.
 *
 * @returns {Record<string, unknown>} the saved overrides
 */
const saved = () => hud.sent.filter((m) => m.t === 'store.set' && m.key === 'settings').at(-1)?.value || {};

test('with no setting changed the clock keeps today\'s look', async () => {
  const l = await looks();
  const px = (v) => parseFloat(v);
  const hero = px(l.day.fontSize);
  assert.ok(hero > 0);
  assert.equal(l.day.fontFamily, '"HUD Display", "Segoe UI Variable Display", sans-serif');
  assert.equal(l.day.fontWeight, '400');
  assert.ok(Math.abs(px(l.day.letterSpacing) - hero * 0.18) < 0.01, l.day.letterSpacing);
  assert.equal(px(l.day.marginRight), -px(l.day.letterSpacing));
  assert.equal(l.day.color, 'rgb(244, 244, 244)');
  assert.equal(l.day.textShadow, 'rgba(255, 60, 60, 0.55) 0px 0px 0px, rgba(60, 200, 255, 0.55) 0px 0px 0px');
  assert.equal(l.day.webkitTextStrokeWidth, '0px');
  assert.ok(Math.abs(px(l.meta.marginTop) - hero * 0.28) < 0.01, l.meta.marginTop);
  for (const part of ['date', 'time']) {
    assert.equal(l[part].fontFamily, '"HUD Figure", "Segoe UI Variable Display", "Segoe UI", sans-serif');
    assert.ok(Math.abs(px(l[part].fontSize) - hero * 0.22) < 0.01, l[part].fontSize);
    assert.equal(l[part].fontWeight, '700');
    assert.ok(Math.abs(px(l[part].letterSpacing) - hero * 0.22 * 0.28) < 0.01, l[part].letterSpacing);
    assert.equal(l[part].color, 'rgba(255, 255, 255, 0.82)');
    assert.equal(l[part].textShadow, 'none');
    assert.equal(l[part].webkitTextStrokeWidth, '0px');
  }
  assert.deepEqual(l.root, { alignItems: 'center', textAlign: 'center' });
  const text = await hud.evaluate(() => ({ day: document.querySelector('#clock-day').innerText, date: document.querySelector('#clock-date').innerText }));
  assert.equal(text.day, new Date().toLocaleDateString('en-US', { weekday: 'long' }).toUpperCase());
  assert.equal(text.date, new Date().toLocaleDateString('en-US', { month: 'short', day: '2-digit', year: 'numeric' }).replace(',', '').toUpperCase());
  assert.deepEqual(await hud.evaluate(() => [...document.querySelector('#w-clock').style].filter((p) => p.startsWith('--clock-'))), [], 'no style variable at defaults');
});

test('over a photo, untouched parts keep the photo shadow and brighter grey', async () => {
  await hud.evaluate(() => document.documentElement.classList.add('bg-photo'));
  const l = await looks();
  assert.equal(l.day.textShadow, 'rgba(255, 60, 60, 0.55) 0px 0px 0px, rgba(60, 200, 255, 0.55) 0px 0px 0px, rgba(0, 0, 0, 0.45) 0px 1px 2px, rgba(0, 0, 0, 0.3) 0px 2px 16px');
  assert.equal(l.date.textShadow, 'rgba(0, 0, 0, 0.45) 0px 1px 2px, rgba(0, 0, 0, 0.3) 0px 2px 16px');
  assert.equal(l.time.color, 'rgba(255, 255, 255, 0.9)');
});

test('the sheet keeps 24-hour and seconds, then a preview and four style sections', async () => {
  await openSheet();
  const s = await hud.evaluate(() => {
    const sheet = document.querySelector('#widget-sheet');
    return {
      rows: [...sheet.querySelectorAll('.settings-row')].map((r) => r.dataset.key),
      groups: [...sheet.querySelectorAll('.clock-group')].map((g) => [g.dataset.group, g.querySelector('summary').textContent.includes('Reset')]),
      preview: !!sheet.querySelector('.clock-preview .hero-day') && sheet.querySelector('.clock-preview .hero-day').textContent === document.querySelector('#clock-day').textContent,
      previewTime: sheet.querySelector('.clock-preview .hero-time').textContent === document.querySelector('#clock-time').textContent,
      dayKeys: [...sheet.querySelectorAll('.clock-group[data-group=day] .clock-row')].map((r) => r.dataset.key),
      help: sheet.querySelector('.clock-help')?.textContent || '',
      selects: sheet.querySelectorAll('select').length,
    };
  });
  assert.deepEqual(s.rows, ['clock_24h', 'clock_seconds']);
  assert.deepEqual(s.groups, [['widget', true], ['day', true], ['date', true], ['time', true]]);
  assert.equal(s.preview, true);
  assert.equal(s.previewTime, true);
  assert.deepEqual(s.dayKeys, ['font', 'size', 'weight', 'tracking', 'upper', 'color', 'opacity', 'shadow_color', 'shadow_opacity', 'shadow_blur', 'shadow_x', 'shadow_y', 'outline_width', 'outline_color'].map((p) => `clock_day_${p}`));
  assert.match(s.help, /YYYY/);
  assert.match(s.help, /\[text\]/);
  assert.equal(s.selects, 0, 'no <select>: it crashes wallpaper engine\'s renderer');
});

test('dragging a slider changes the clock and the preview at every step, and saves the value', async () => {
  await openSheet();
  const before = parseFloat((await looks()).day.fontSize);
  await drag('clock_day_size', [110, 130, 150]);
  const after = await looks();
  assert.ok(Math.abs(parseFloat(after.day.fontSize) - before * 1.5) < 0.1, `${after.day.fontSize} vs ${before}`);
  const preview = await looks('#widget-sheet .clock-preview');
  assert.ok(Math.abs(parseFloat(preview.day.fontSize) / 40 - 1.5) < 0.01, preview.day.fontSize);
  assert.equal(await hud.evaluate(() => HUD.props.clock_day_size), 150);
  assert.equal(saved().clock_day_size, 150);
  assert.equal(await hud.evaluate(() => document.querySelector('#widget-sheet .clock-row[data-key=clock_day_size] .settings-readout').textContent), '150%');
});

test('time: colour, opacity, weight, letter spacing, shadow and outline show on the time only', async () => {
  await openSheet();
  await pickColor('clock_time_color', '#ff8000');
  await drag('clock_time_opacity', [50]);
  await drag('clock_time_weight', [300]);
  await drag('clock_time_tracking', [5]);
  await pickColor('clock_time_shadow_color', '#0000ff');
  await drag('clock_time_shadow_opacity', [100]);
  await drag('clock_time_shadow_blur', [6]);
  await drag('clock_time_shadow_x', [2]);
  await drag('clock_time_shadow_y', [3]);
  await drag('clock_time_outline_width', [15]);
  await pickColor('clock_time_outline_color', '#00ff00');
  const l = await looks();
  assert.equal(l.time.color, 'rgba(255, 128, 0, 0.5)');
  assert.equal(l.time.fontWeight, '300');
  assert.ok(Math.abs(parseFloat(l.time.letterSpacing) - parseFloat(l.time.fontSize) * 0.05) < 0.01, l.time.letterSpacing);
  assert.equal(l.time.textShadow, 'rgb(0, 0, 255) 2px 3px 6px');
  assert.equal(l.time.webkitTextStrokeWidth, '1.5px');
  assert.equal(l.time.webkitTextStrokeColor, 'rgb(0, 255, 0)');
  assert.equal(l.date.color, 'rgba(255, 255, 255, 0.82)', 'the date is untouched');
  assert.equal(l.date.textShadow, 'none');
  const s = saved();
  assert.equal(s.clock_time_color, '#ff8000');
  assert.equal(s.clock_time_outline_width, 15);
});

test('the day keeps its beat glitch under a custom shadow; uppercase off shows natural case', async () => {
  await openSheet();
  await drag('clock_day_shadow_blur', [4]);
  assert.equal((await looks()).day.textShadow, 'rgba(255, 60, 60, 0.55) 0px 0px 0px, rgba(60, 200, 255, 0.55) 0px 0px 0px, rgba(0, 0, 0, 0.6) 0px 0px 4px');
  await clickIn(hud, '#widget-sheet .clock-row[data-key=clock_day_upper] .settings-switch-wrap');
  assert.equal(await hud.evaluate(() => HUD.props.clock_day_upper), false);
  assert.equal(await hud.evaluate(() => document.querySelector('#clock-day').innerText), new Date().toLocaleDateString('en-US', { weekday: 'long' }));
});

test('a section\'s Reset puts only that section back to today\'s look', async () => {
  const today = await looks();
  await openSheet();
  await drag('clock_day_size', [180]);
  await drag('clock_day_tracking', [40]);
  await pickColor('clock_day_color', '#ff0000');
  await drag('clock_date_size', [150]);
  await clickIn(hud, '#widget-sheet .clock-group[data-group=day] .clock-reset');
  const o = await hud.evaluate(() => HUD.settings.get());
  assert.ok(!Object.keys(o).some((k) => k.startsWith('clock_day_')), JSON.stringify(o));
  assert.equal(o.clock_date_size, 150, 'other sections keep their changes');
  assert.equal(await hud.evaluate(() => document.querySelector('#widget-sheet .clock-group[data-group=day]').open), true, 'Reset does not fold the section');
  assert.deepEqual((await looks()).day, today.day);
  assert.equal(await hud.evaluate(() => document.querySelector('#widget-sheet .clock-row[data-key=clock_day_size] input').value), '100', 'the controls show the defaults again');
});

test('alignment and line spacing apply to the whole clock', async () => {
  await openSheet();
  const gap = parseFloat((await looks()).meta.marginTop);
  await clickIn(hud, '#widget-sheet .clock-row[data-key=clock_align] [data-value=left]');
  await drag('clock_spacing', [200]);
  const l = await looks();
  assert.deepEqual(l.root, { alignItems: 'flex-start', textAlign: 'left' });
  assert.ok(Math.abs(parseFloat(l.meta.marginTop) - gap * 2) < 0.01, l.meta.marginTop);
  assert.deepEqual((await looks('#widget-sheet .clock-preview')).root, { alignItems: 'flex-start', textAlign: 'left' });
});

test('date format: a preset applies at once; a custom pattern takes typed and relayed keys', async () => {
  await openSheet();
  await clickIn(hud, '#widget-sheet .clock-row[data-key=clock_pattern] [data-value="YYYY-MM-DD"]');
  assert.match(await hud.evaluate(() => document.querySelector('#clock-date').textContent), /^\d{4}-\d\d-\d\d$/);
  assert.equal(await hud.evaluate(() => document.querySelector('#widget-sheet .clock-pattern').value), 'YYYY-MM-DD');
  await hud.evaluate(() => { const t = document.querySelector('#widget-sheet .clock-pattern'); t.value = '[Week] ddd'; t.dispatchEvent(new Event('input', { bubbles: true })); });
  assert.match(await hud.evaluate(() => document.querySelector('#clock-date').textContent), /^Week (Mon|Tue|Wed|Thu|Fri|Sat|Sun)$/);
  // wallpaper engine: keys come relayed by the helper, not as browser key events
  await clickIn(hud, '#widget-sheet .clock-pattern');
  await hud.evaluate(() => { const t = document.querySelector('#widget-sheet .clock-pattern'); t.setSelectionRange(t.value.length, t.value.length); });
  await hud.key(32, { ch: ' ' });
  await hud.key(68, { ch: 'D', shift: true });
  assert.equal(await hud.evaluate(() => HUD.props.clock_pattern), '[Week] ddd D');
  assert.equal(saved().clock_pattern, '[Week] ddd D');
  await hud.key(27);
  assert.equal(await hud.evaluate(() => document.querySelector('#widget-sheet').classList.contains('hidden')), true, 'Esc still closes the sheet');
});

test('the font picker lists theme fonts and installed fonts, filters, and applies a pick', async () => {
  await openSheet();
  await clickIn(hud, '#widget-sheet .clock-row[data-key=clock_time_font] .clock-font-btn');
  await hud.waitFor(() => document.querySelectorAll('#widget-sheet .clock-row[data-key=clock_time_font] .clock-font-opt').length > 4);
  const names = await hud.evaluate(() => [...document.querySelectorAll('#widget-sheet .clock-row[data-key=clock_time_font] .clock-font-opt')].map((b) => b.dataset.font));
  assert.deepEqual(names, ['', 'HUD Display', 'HUD Label', 'HUD Figure', ...FONTS]);
  await hud.evaluate(() => { const f = document.querySelector('#widget-sheet .clock-row[data-key=clock_time_font] .clock-font-filter'); f.value = 'bahn'; f.dispatchEvent(new Event('input', { bubbles: true })); });
  const shown = await hud.evaluate(() => [...document.querySelectorAll('#widget-sheet .clock-row[data-key=clock_time_font] .clock-font-opt')].filter((b) => !b.classList.contains('hidden')).map((b) => b.dataset.font));
  assert.deepEqual(shown, ['Bahnschrift']);
  await clickIn(hud, '#widget-sheet .clock-row[data-key=clock_time_font] .clock-font-opt[data-font=Bahnschrift]');
  assert.equal(await hud.evaluate(() => HUD.props.clock_time_font), 'Bahnschrift');
  assert.match((await looks()).time.fontFamily, /^"?Bahnschrift"?, sans-serif$/);
  assert.equal(await hud.evaluate(() => document.querySelector('#widget-sheet .clock-row[data-key=clock_time_font] .clock-font-btn').textContent), 'Bahnschrift');
  assert.equal(fontCalls, 1);
});

test('without the companion\'s font list the picker still offers the theme fonts and says why', async () => {
  const other = await open({});
  try {
    await other.evaluate(() => { HUD.widgets.openSheet('clock'); for (const d of document.querySelectorAll('#widget-sheet .clock-group')) d.open = true; });
    await clickIn(other, '#widget-sheet .clock-row[data-key=clock_day_font] .clock-font-btn');
    await other.waitFor(() => /restart the companion/i.test(document.querySelector('#widget-sheet .clock-row[data-key=clock_day_font] .clock-font-note')?.textContent || ''));
    const names = await other.evaluate(() => [...document.querySelectorAll('#widget-sheet .clock-row[data-key=clock_day_font] .clock-font-opt')].map((b) => b.dataset.font));
    assert.deepEqual(names, ['', 'HUD Display', 'HUD Label', 'HUD Figure']);
  } finally { await other.close(); }
});

test('settings saved in the store style the clock on load', async () => {
  const other = await open({ state: { settings: { clock_time_size: 200, clock_align: 'right', clock_pattern: 'YYYY' } } });
  try {
    const r = await other.evaluate(() => ({
      ratio: parseFloat(getComputedStyle(document.querySelector('#clock-time')).fontSize) / parseFloat(getComputedStyle(document.querySelector('#clock-date')).fontSize),
      // chrome 159+ reports flex-end as flow-end; both render the same
      align: getComputedStyle(document.querySelector('#w-clock')).alignItems.replace(/^flow-/, 'flex-'),
      date: document.querySelector('#clock-date').textContent,
    }));
    assert.ok(Math.abs(r.ratio - 2) < 0.01, String(r.ratio));
    assert.equal(r.align, 'flex-end');
    assert.equal(r.date, String(new Date().getFullYear()));
    assert.deepEqual(other.errors, []);
  } finally { await other.close(); }
});

test('no errors in the page', () => {
  assert.deepEqual(hud.errors, []);
});
