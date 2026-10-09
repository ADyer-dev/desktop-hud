/*
 * Clock style (issue #26): the settings behind the clock's look, their defaults, the date and
 * time formats, and the css variables the clock sets from them. Pure: no DOM, no store, so
 * companion/tools/clock-style.test.mjs runs it in node.
 *
 * Three parts have the same style settings: the day name, the date and the time. Their keys are
 * clock_<part>_<prop> (clock_day_size, clock_time_shadow_blur, ...). The whole widget adds
 * clock_align, clock_spacing and clock_pattern. All of them are HUD-only settings (not Wallpaper
 * Engine properties), saved through HUD.settings like any other.
 *
 * Defaults set no css variable at all: hud.css falls back to today's look for every variable that
 * is missing, so a clock nobody styled renders exactly as before.
 */
HUD.clockStyle = (function () {
  const PARTS = ['day', 'date', 'time'];
  const BUNDLED = ['HUD Display', 'HUD Label', 'HUD Figure']; // the @font-face fonts in hud.css
  const DEFAULT_PATTERN = 'MMM DD YYYY';
  const MAX_PATTERN = 64;
  const MAX_FONT = 100;

  /**
   * @typedef {{prop: string, label: string, type: 'font'|'range'|'bool'|'color', min?: number, max?: number, step?: number,
   *   unit?: string, scale?: number, def: unknown|Record<string, unknown>}} PartField
   * @typedef {{key: string, label: string, type: 'range'|'choice'|'pattern', min?: number, max?: number, unit?: string,
   *   options?: Array<{label: string, value: string}>, def: unknown}} WidgetField
   */
  /** @type {PartField[]} the settings every part has; `def` per part when the parts differ */
  const PART_FIELDS = [
    { prop: 'font', label: 'Font', type: 'font', def: '' },
    { prop: 'size', label: 'Size', type: 'range', min: 40, max: 250, unit: '%', def: 100 },
    { prop: 'weight', label: 'Weight', type: 'range', min: 100, max: 900, step: 100, def: { day: 400, date: 700, time: 700 } },
    { prop: 'tracking', label: 'Letter spacing', type: 'range', min: -10, max: 80, unit: ' em', scale: 100, def: { day: 18, date: 28, time: 28 } },
    { prop: 'upper', label: 'Uppercase', type: 'bool', def: true },
    { prop: 'color', label: 'Color', type: 'color', def: { day: '#f4f4f4', date: '#ffffff', time: '#ffffff' } },
    { prop: 'opacity', label: 'Opacity', type: 'range', min: 0, max: 100, unit: '%', def: { day: 100, date: 82, time: 82 } },
    { prop: 'shadow_color', label: 'Shadow color', type: 'color', def: '#000000' },
    { prop: 'shadow_opacity', label: 'Shadow opacity', type: 'range', min: 0, max: 100, unit: '%', def: 60 },
    { prop: 'shadow_blur', label: 'Shadow blur', type: 'range', min: 0, max: 40, unit: 'px', def: 0 },
    { prop: 'shadow_x', label: 'Shadow x offset', type: 'range', min: -20, max: 20, unit: 'px', def: 0 },
    { prop: 'shadow_y', label: 'Shadow y offset', type: 'range', min: -20, max: 20, unit: 'px', def: 0 },
    { prop: 'outline_width', label: 'Outline width', type: 'range', min: 0, max: 40, unit: 'px', scale: 10, def: 0 },
    { prop: 'outline_color', label: 'Outline color', type: 'color', def: '#000000' },
  ];
  /** @type {WidgetField[]} the settings of the whole widget */
  const WIDGET_FIELDS = [
    { key: 'clock_align', label: 'Alignment', type: 'choice', options: [{ label: 'Left', value: 'left' }, { label: 'Center', value: 'center' }, { label: 'Right', value: 'right' }], def: 'center' },
    { key: 'clock_spacing', label: 'Line spacing', type: 'range', min: 0, max: 300, unit: '%', def: 100 },
    { key: 'clock_pattern', label: 'Date format', type: 'pattern', def: DEFAULT_PATTERN },
  ];
  const PATTERNS = ['MMM DD YYYY', 'DD MMM YYYY', 'MMMM D, YYYY', 'D MMMM YYYY', 'ddd D MMM', 'YYYY-MM-DD', 'DD.MM.YYYY', 'MM/DD/YYYY'].map(/** @param {string} value - a pattern @returns {{value: string}} a preset */ (value) => ({ value }));
  const PATTERN_HELP = 'YYYY 2026 · YY 26 · MMMM October · MMM Oct · MM 10 · M 10 · DD 01 · D 1 · dddd Thursday · ddd Thu · [text] stays as written';
  const ALIGN = { left: ['flex-start', 'left'], center: ['center', 'center'], right: ['flex-end', 'right'] };
  const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

  /**
   * Builds a part setting's key.
   *
   * @param {string} part - day | date | time
   * @param {string} prop - a PART_FIELDS prop
   * @returns {string} e.g. 'clock_day_size'
   */
  const key = (part, prop) => `clock_${part}_${prop}`;

  /**
   * Returns a part field's default for one part.
   *
   * @param {PartField} f - the field
   * @param {string} part - day | date | time
   * @returns {unknown} the default
   */
  const partDefault = (f, part) => (f.def && typeof f.def === 'object' ? f.def[part] : f.def);

  /** @type {Record<string, unknown>} every clock style key -> its default */
  const DEFAULTS = {};
  /** @type {Record<string, PartField|WidgetField>} every clock style key -> its field */
  const FIELD_OF = {};
  for (const part of PARTS) for (const f of PART_FIELDS) { DEFAULTS[key(part, f.prop)] = partDefault(f, part); FIELD_OF[key(part, f.prop)] = f; }
  for (const f of WIDGET_FIELDS) { DEFAULTS[f.key] = f.def; FIELD_OF[f.key] = f; }

  /**
   * Quotes a font family for css, with a generic fallback.
   *
   * @param {unknown} name - a family name (from the store or the companion's font list)
   * @returns {string|null} e.g. '"Segoe UI", sans-serif'; null for an empty or unusable name
   *   (quotes, backslashes, control characters, over 100 characters)
   * @example
   * fontStack('Bahnschrift'); // '"Bahnschrift", sans-serif'
   */
  function fontStack(name) {
    if (typeof name !== 'string') return null;
    const n = name.trim();
    if (!n || n.length > MAX_FONT || /["\\\u0000-\u001f\u007f]/.test(n)) return null;
    return `"${n}", sans-serif`;
  }

  /**
   * Reads one clock style setting from the props, checked: a value of the wrong type falls back
   * to the default, a number is clamped to its range and rounded to its step.
   *
   * @param {Record<string, unknown>} props - HUD.props (or any key -> value map)
   * @param {string} k - a clock style key
   * @returns {unknown} the usable value
   * @example
   * value({ clock_day_size: 9999 }, 'clock_day_size'); // 250
   */
  function value(props, k) {
    const f = FIELD_OF[k], def = DEFAULTS[k];
    const raw = props ? props[k] : undefined;
    if (!f || raw === undefined) return def;
    switch (f.type) {
      case 'range': {
        const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() ? Number(raw) : NaN;
        if (!Number.isFinite(n)) return def;
        const step = f.step || 1;
        return Math.min(f.max, Math.max(f.min, Math.round(n / step) * step));
      }
      case 'bool': return typeof raw === 'boolean' ? raw : def;
      case 'color': return typeof raw === 'string' && /^#[0-9a-f]{6}$/i.test(raw) ? raw.toLowerCase() : def;
      case 'font': return raw === '' || fontStack(raw) ? String(raw).trim() : def;
      case 'choice': return f.options.some(/** @param {{value: string}} o - an option @returns {boolean} it is the stored one */ (o) => o.value === raw) ? raw : def;
      case 'pattern': return typeof raw === 'string' && raw.trim() && raw.length <= MAX_PATTERN ? raw : def;
      default: return def;
    }
  }

  /**
   * Turns a #rrggbb colour and an opacity into a css colour.
   *
   * @param {string} hex - '#rrggbb'
   * @param {number} pct - opacity, 0 to 100
   * @returns {string} e.g. 'rgb(255 0 0 / 0.5)'
   */
  function rgba(hex, pct) {
    const [r, g, b] = [1, 3, 5].map(/** @param {number} i - channel offset @returns {number} 0 to 255 */ (i) => parseInt(hex.slice(i, i + 2), 16));
    return `rgb(${r} ${g} ${b} / ${pct / 100})`;
  }

  /**
   * Shows a range value the way the sheet's readout does.
   *
   * @param {PartField|WidgetField} f - the field
   * @param {number} v - the stored value
   * @returns {string} e.g. '0.18 em', '1.5px', '120%'
   */
  function readout(f, v) {
    const n = f.scale ? Number((v / f.scale).toFixed(2)) : v;
    return `${n}${f.unit || ''}`;
  }

  /**
   * Computes the css variables for the clock from the settings. A setting at its default gives
   * null (remove the variable), so hud.css falls back to today's look.
   *
   * @param {Record<string, unknown>} props - HUD.props
   * @returns {Record<string, string|null>} variable -> value, e.g. { '--clock-day-size': '1.5' }.
   *   The day's shadow starts with a comma: hud.css appends it to the beat glitch's two shadows.
   * @example
   * HUD.clockStyle.styleVars({ clock_align: 'left' })['--clock-text-align']; // 'left'
   */
  function styleVars(props) {
    const out = {};
    for (const part of PARTS) {
      const v = {}, isDef = {};
      for (const f of PART_FIELDS) { const k = key(part, f.prop); v[f.prop] = value(props, k); isDef[f.prop] = v[f.prop] === DEFAULTS[k]; }
      const p = `--clock-${part}-`;
      out[`${p}font`] = isDef.font ? null : fontStack(v.font);
      out[`${p}size`] = isDef.size ? null : String(v.size / 100);
      out[`${p}weight`] = isDef.weight ? null : String(v.weight);
      out[`${p}tracking`] = isDef.tracking ? null : `${v.tracking / 100}em`;
      out[`${p}case`] = isDef.upper ? null : (v.upper ? 'uppercase' : 'none');
      out[`${p}color`] = isDef.color && isDef.opacity ? null : rgba(v.color, v.opacity);
      const shadow = v.shadow_blur || v.shadow_x || v.shadow_y ? `${v.shadow_x}px ${v.shadow_y}px ${v.shadow_blur}px ${rgba(v.shadow_color, v.shadow_opacity)}` : null;
      out[`${p}shadow`] = shadow && part === 'day' ? `, ${shadow}` : shadow;
      out[`${p}stroke`] = v.outline_width ? `${v.outline_width / 10}px ${v.outline_color}` : null;
    }
    const align = value(props, 'clock_align'), spacing = value(props, 'clock_spacing');
    out['--clock-align'] = align === DEFAULTS.clock_align ? null : ALIGN[align][0];
    out['--clock-text-align'] = align === DEFAULTS.clock_align ? null : ALIGN[align][1];
    out['--clock-spacing'] = spacing === DEFAULTS.clock_spacing ? null : String(spacing / 100);
    return out;
  }

  /**
   * Pads a number to two digits.
   *
   * @param {number} n - 0 to 99
   * @returns {string} e.g. '07'
   */
  const pad = (n) => String(n).padStart(2, '0');

  /**
   * Gives the text of one date pattern token.
   *
   * @param {string} token - YYYY YY MMMM MMM MM M dddd ddd DD D
   * @param {Date} d - the date
   * @returns {string} e.g. 'Oct' for MMM
   */
  function dateToken(token, d) {
    switch (token) {
      case 'YYYY': return String(d.getFullYear());
      case 'YY': return pad(d.getFullYear() % 100);
      case 'MMMM': return MONTHS[d.getMonth()];
      case 'MMM': return MONTHS[d.getMonth()].slice(0, 3);
      case 'MM': return pad(d.getMonth() + 1);
      case 'M': return String(d.getMonth() + 1);
      case 'dddd': return DAYS[d.getDay()];
      case 'ddd': return DAYS[d.getDay()].slice(0, 3);
      case 'DD': return pad(d.getDate());
      default: return String(d.getDate()); // D
    }
  }

  /**
   * Formats a date with a pattern: YYYY YY MMMM MMM MM M dddd ddd DD D, [text] as written,
   * anything else as it is. English month and day names, like the day name above it.
   *
   * @param {Date} d - the date
   * @param {unknown} pattern - the pattern; an empty or unusable one means 'MMM DD YYYY'
   * @returns {string} e.g. 'Oct 01 2026'
   * @example
   * formatDate(new Date(2026, 9, 1), 'dddd, MMMM D'); // 'Thursday, October 1'
   */
  function formatDate(d, pattern) {
    const p = value({ clock_pattern: pattern }, 'clock_pattern');
    return p.replace(/\[([^\]]*)\]|YYYY|YY|MMMM|MMM|MM|M|dddd|ddd|DD|D/g,
      /** @param {string} m - the match @param {string|undefined} literal - bracketed text @returns {string} its replacement */
      (m, literal) => (literal !== undefined ? literal : dateToken(m, d)));
  }

  /**
   * Formats the time: 12 hours with AM/PM and no leading zero, or 24 hours with one.
   *
   * @param {Date} d - the time
   * @param {{h24: boolean, seconds: boolean}} o - 24-hour clock; show seconds
   * @returns {string} e.g. '6:05 PM', '18:05:09'
   * @example
   * formatTime(new Date(2026, 9, 1, 18, 5), { h24: true, seconds: false }); // '18:05'
   */
  function formatTime(d, { h24, seconds }) {
    let h = d.getHours(), suffix = '';
    if (!h24) { suffix = h >= 12 ? ' PM' : ' AM'; h = h % 12 || 12; }
    return `${h24 ? pad(h) : h}:${pad(d.getMinutes())}${seconds ? ':' + pad(d.getSeconds()) : ''}${suffix}`;
  }

  /**
   * Names the weekday in English, in natural case (hud.css upper-cases it by default).
   *
   * @param {Date} d - the date
   * @returns {string} e.g. 'Thursday'
   */
  const dayName = (d) => DAYS[d.getDay()];

  /**
   * Lists every setting key of one part, or of the whole widget.
   *
   * @param {string} part - day | date | time | widget
   * @returns {string[]} the keys
   */
  const keysOf = (part) => (part === 'widget' ? WIDGET_FIELDS.map((f) => f.key) : PART_FIELDS.map((f) => key(part, f.prop)));

  return { PARTS, BUNDLED, PART_FIELDS, WIDGET_FIELDS, PATTERNS, PATTERN_HELP, DEFAULTS, key, keysOf, value, readout, fontStack, styleVars, formatDate, formatTime, dayName };
})();
