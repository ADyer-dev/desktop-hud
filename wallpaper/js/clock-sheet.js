/*
 * The clock's style editor (issue #26), drawn into the clock's settings sheet (widgets.js calls
 * render). A preview of the clock stays at the top while you scroll; under it, one section for
 * the whole clock and one each for the day name, the date and the time. Every control saves
 * through HUD.settings on each input event, so the clock and the preview change while you drag.
 * A section's Reset drops that section's overrides. The settings, defaults and css live in
 * clock-style.js; clock.js applies them.
 *
 * Text boxes (date pattern, font filter) also take keys relayed by the helper in Wallpaper
 * Engine, through one HUD.input interceptor. No <select>: it crashes Wallpaper Engine's renderer.
 */
HUD.clockSheet = (function () {
  const { h } = HUD;
  const S = HUD.clockStyle;
  const TITLES = { widget: 'Whole clock', day: 'Day name', date: 'Date', time: 'Time' };
  const MAX_FONT_OPTIONS = 600;
  let root = null;        // the open editor
  let reads = [];         // functions that show the current values in its controls
  let editing = null;     // the text box relayed keys edit
  let fontsPromise = null;

  /**
   * Saves a style setting; a value equal to the default drops the override instead.
   *
   * @param {string} key - a clock style key
   * @param {unknown} v - the new value
   * @returns {void}
   */
  function save(key, v) {
    if (v !== S.DEFAULTS[key]) HUD.settings.set(key, v);
    else if (key in HUD.settings.get()) HUD.settings.reset(key);
  }

  /**
   * Drops the overrides of some keys.
   *
   * @param {string[]} keys - clock style keys
   * @returns {void}
   */
  function resetKeys(keys) {
    const o = HUD.settings.get();
    for (const k of keys) if (k in o) HUD.settings.reset(k);
  }

  /**
   * Reads a style setting's checked value.
   *
   * @param {string} key - a clock style key
   * @returns {unknown} the value
   */
  const cur = (key) => S.value(HUD.props, key);

  /**
   * Makes a text box editable by relayed keys while it has the focus.
   *
   * @param {HTMLInputElement} t - the text box
   * @returns {HTMLInputElement} the same box
   */
  function relayable(t) {
    t.addEventListener('focus', /** @returns {void} */ () => { editing = t; });
    t.addEventListener('blur', /** @returns {void} */ () => { if (editing === t) editing = null; });
    return t;
  }

  /**
   * Builds a slider with a readout.
   *
   * @param {string} key - the setting
   * @param {{min: number, max: number, step?: number, unit?: string, scale?: number}} f - its field
   * @returns {{el: HTMLElement, read: () => void}} the control and its re-read
   */
  function rangeCtl(key, f) {
    const r = h('input', { type: 'range', min: f.min, max: f.max, step: f.step || 1, class: 'settings-range no-drag', 'aria-label': key });
    const out = h('span', { class: 'settings-readout' });
    /**
     * Shows the slider's value in the readout.
     *
     * @returns {void}
     */
    const show = () => { out.textContent = S.readout(f, Number(r.value)); };
    r.addEventListener('input', /** @returns {void} */ () => { show(); save(key, Number(r.value)); });
    return { el: h('span', { class: 'settings-slider' }, r, out), read: /** @returns {void} */ () => { r.value = String(cur(key)); show(); } };
  }

  /**
   * Builds an on/off switch.
   *
   * @param {string} key - the setting
   * @returns {{el: HTMLElement, read: () => void}} the control and its re-read
   */
  function boolCtl(key) {
    const cb = h('input', { type: 'checkbox', class: 'settings-switch' });
    cb.addEventListener('change', /** @returns {void} */ () => save(key, cb.checked));
    return { el: h('label', { class: 'settings-switch-wrap' }, cb, h('span', { class: 'settings-knob' })), read: /** @returns {void} */ () => { cb.checked = cur(key) === true; } };
  }

  /**
   * Builds a colour picker.
   *
   * @param {string} key - the setting
   * @returns {{el: HTMLElement, read: () => void}} the control and its re-read
   */
  function colorCtl(key) {
    const c = h('input', { type: 'color', class: 'settings-color no-drag' });
    c.addEventListener('input', /** @returns {void} */ () => save(key, c.value.toLowerCase()));
    return { el: c, read: /** @returns {void} */ () => { c.value = String(cur(key)); } };
  }

  /**
   * Builds a row of option buttons.
   *
   * @param {string} key - the setting
   * @param {Array<{label: string, value: string}>} options - the choices
   * @returns {{el: HTMLElement, read: () => void}} the control and its re-read
   */
  function choiceCtl(key, options) {
    const btns = options.map((o) => h('button', { class: 'bar-btn settings-seg-btn no-drag', type: 'button', 'data-value': o.value, onclick: /** @returns {void} */ () => save(key, o.value) }, o.label));
    return { el: h('span', { class: 'settings-seg' }, ...btns), read: /** @returns {void} */ () => { for (const b of btns) b.classList.toggle('active', b.dataset.value === cur(key)); } };
  }

  /**
   * Builds the date format control: preset buttons (each shows today's date in it), a custom
   * pattern box and a help line.
   *
   * @param {string} key - the setting (clock_pattern)
   * @returns {{el: HTMLElement, read: () => void}} the control and its re-read
   */
  function patternCtl(key) {
    const now = new Date();
    const btns = S.PATTERNS.map((p) => h('button', { class: 'bar-btn no-drag', type: 'button', 'data-value': p.value, title: p.value, onclick: /** @returns {void} */ () => save(key, p.value) }, S.formatDate(now, p.value)));
    const box = relayable(h('input', { type: 'text', class: 'hud-input settings-text clock-pattern no-drag', spellcheck: 'false', maxlength: '64', placeholder: 'Custom pattern, e.g. dddd D MMMM', 'aria-label': 'Custom date pattern' }));
    box.addEventListener('input', /** @returns {void} */ () => { if (box.value.trim()) save(key, box.value); else resetKeys([key]); });
    /**
     * Shows the saved pattern in the box (not while it is being typed in) and marks its preset.
     *
     * @returns {void}
     */
    const read = () => {
      const v = String(cur(key));
      if (document.activeElement !== box) box.value = v;
      for (const b of btns) b.classList.toggle('active', b.dataset.value === v);
    };
    return { el: h('div', { class: 'clock-pattern-wrap' }, h('div', { class: 'clock-presets' }, ...btns), box, h('div', { class: 'clock-help' }, S.PATTERN_HELP)), read };
  }

  /**
   * Asks the companion for the installed font families (GET /fonts/list).
   *
   * @returns {Promise<string[]>} usable family names (an unusable name from the answer is dropped)
   * @throws {Error} with an actionable reason: the companion is offline, too old for the route, or refused
   */
  async function fetchFonts() {
    let r;
    try { r = await fetch(HUD.companionUrl('/fonts/list'), { cache: 'no-store' }); } catch {
      throw new Error('the companion is offline; start it with start-companion.vbs');
    }
    if (r.status === 404) throw new Error('restart the companion to list them');
    const body = await r.json().catch(/** @returns {object} an unreadable body reads as empty */ () => ({}));
    if (!r.ok) throw new Error(typeof body.error === 'string' ? body.error : `the companion answered ${r.status}`);
    if (!Array.isArray(body.families)) return [];
    return body.families.filter(/** @param {unknown} n - a name from the answer @returns {boolean} usable as a css family */ (n) => typeof n === 'string' && S.fontStack(n) !== null);
  }

  /**
   * Loads the installed font families from the companion, once per page (a failure is retried
   * the next time the picker opens).
   *
   * @returns {Promise<string[]>} usable family names
   * @throws {Error} with an actionable reason: the companion is offline, or too old for the route
   */
  function loadFonts() {
    if (fontsPromise) return fontsPromise;
    fontsPromise = fetchFonts();
    fontsPromise.catch(/** @returns {void} a failed load is not kept */ () => { fontsPromise = null; });
    return fontsPromise;
  }

  /**
   * Builds the font picker: a button with the current font, which opens a filter box and a list
   * of the theme's fonts and the installed ones, each drawn in its own font.
   *
   * @param {string} key - the setting (clock_<part>_font)
   * @returns {{el: HTMLElement, read: () => void}} the control and its re-read
   */
  function fontCtl(key) {
    const btn = h('button', { class: 'bar-btn clock-font-btn no-drag', type: 'button', title: 'Choose a font' });
    const filter = relayable(h('input', { type: 'text', class: 'hud-input settings-text clock-font-filter no-drag', spellcheck: 'false', placeholder: 'Filter fonts', 'aria-label': 'Filter fonts' }));
    const list = h('div', { class: 'clock-font-list no-drag', role: 'listbox' });
    const note = h('div', { class: 'clock-font-note hidden' });
    const pick = h('div', { class: 'clock-font-pick hidden' }, filter, list, note);
    let filled = false;

    /**
     * Builds one font choice.
     *
     * @param {string} name - the family; '' is the theme's own font
     * @returns {HTMLButtonElement} the choice
     */
    const option = (name) => {
      const b = h('button', { class: 'clock-font-opt', type: 'button', role: 'option', 'data-font': name, title: name || 'The theme font', onclick: /** @returns {void} */ () => { save(key, name); pick.classList.add('hidden'); btn.classList.remove('open'); read(); } }, name || 'Theme default');
      const stack = S.fontStack(name);
      if (stack) b.style.fontFamily = stack;
      return b;
    };
    /**
     * Hides the choices that do not contain the filter text.
     *
     * @returns {void}
     */
    const applyFilter = () => {
      const q = filter.value.trim().toLowerCase();
      for (const b of list.children) b.classList.toggle('hidden', !!q && !(b.dataset.font || 'theme default').toLowerCase().includes(q));
    };
    /**
     * Lists the theme fonts now and the installed fonts once the companion answers.
     *
     * @returns {Promise<void>} resolves when the list is complete
     */
    const fill = async () => {
      filled = true;
      list.replaceChildren(...['', ...S.BUNDLED].map(option));
      read();
      try {
        const known = new Set(S.BUNDLED.map(/** @param {string} n - a family @returns {string} its key */ (n) => n.toLowerCase()));
        const installed = (await loadFonts()).filter(/** @param {string} n - a family @returns {boolean} not a theme font */ (n) => !known.has(n.toLowerCase())).slice(0, MAX_FONT_OPTIONS);
        list.append(...installed.map(option));
        note.classList.add('hidden');
      } catch (e) {
        filled = false; // try again on the next open
        note.textContent = `Installed fonts are not listed: ${e instanceof Error ? e.message : String(e)}. The theme fonts work now.`;
        note.classList.remove('hidden');
      }
      applyFilter();
      read();
    };
    /**
     * Shows the current font on the button and marks it in the list.
     *
     * @returns {void}
     */
    const read = () => {
      const v = String(cur(key));
      btn.textContent = v || 'Theme default';
      btn.style.fontFamily = S.fontStack(v) || '';
      for (const b of list.children) b.classList.toggle('active', b.dataset.font === v);
    };
    btn.addEventListener('click', /** @returns {void} */ () => {
      const opening = pick.classList.contains('hidden');
      pick.classList.toggle('hidden', !opening);
      btn.classList.toggle('open', opening);
      if (opening && !filled) fill();
    });
    filter.addEventListener('input', applyFilter);
    // wallpaper engine never scrolls an overflow box by itself (see harness.mjs): the list does it
    list.addEventListener('wheel', /** @param {WheelEvent} e - the wheel @returns {void} */ (e) => {
      e.preventDefault();
      list.scrollTop += e.deltaMode === 1 ? e.deltaY * 18 : e.deltaY;
    }, { passive: false });
    return { el: h('div', { class: 'clock-font' }, btn, pick), read };
  }

  /**
   * Builds one labelled row and records its re-read.
   *
   * @param {string} key - the setting
   * @param {string} label - the visible label
   * @param {{el: HTMLElement, read: () => void}} ctl - its control
   * @returns {HTMLElement} the row
   */
  function row(key, label, ctl) {
    reads.push(ctl.read);
    return h('div', { class: 'clock-row', 'data-key': key }, h('label', { class: 'settings-label' }, label), h('span', { class: 'settings-control' }, ctl.el));
  }

  /**
   * Builds the control that fits a field.
   *
   * @param {string} key - the setting
   * @param {{type: string, options?: Array<{label: string, value: string}>}} f - its field
   * @returns {{el: HTMLElement, read: () => void}} the control
   */
  function controlFor(key, f) {
    switch (f.type) {
      case 'font': return fontCtl(key);
      case 'range': return rangeCtl(key, f);
      case 'bool': return boolCtl(key);
      case 'color': return colorCtl(key);
      case 'choice': return choiceCtl(key, f.options);
      case 'pattern': return patternCtl(key);
      default: throw new Error(`clock sheet: no control for type ${f.type}`);
    }
  }

  /**
   * Builds one foldable section with its Reset button.
   *
   * @param {'widget'|'day'|'date'|'time'} id - the section
   * @param {boolean} open - starts unfolded
   * @returns {HTMLDetailsElement} the section
   */
  function section(id, open) {
    const rows = id === 'widget'
      ? S.WIDGET_FIELDS.map(/** @param {{key: string, label: string, type: string}} f - a widget field @returns {HTMLElement} its row */ (f) => row(f.key, f.label, controlFor(f.key, f)))
      : S.PART_FIELDS.map(/** @param {{prop: string, label: string, type: string}} f - a part field @returns {HTMLElement} its row */ (f) => row(S.key(id, f.prop), f.label, controlFor(S.key(id, f.prop), f)));
    const reset = h('button', {
      class: 'bar-btn clock-reset no-drag', type: 'button', title: `Put the ${TITLES[id].toLowerCase()} back to the default look`,
      onclick: /** @param {MouseEvent} e - the click @returns {void} */ (e) => { e.preventDefault(); e.stopPropagation(); resetKeys(S.keysOf(id)); },
    }, 'Reset');
    const d = h('details', { class: 'clock-group', 'data-group': id }, h('summary', null, h('span', null, TITLES[id]), reset), ...rows);
    d.open = open;
    return d;
  }

  /**
   * Draws the editor into the clock sheet's own area; widgets.js calls it each time the sheet opens.
   *
   * @param {HTMLElement} el - the sheet's custom area
   * @returns {void}
   * @example
   * HUD.widgets.register('clock', { render: (el) => HUD.clockSheet.render(el) });
   */
  function render(el) {
    reads = [];
    editing = null;
    const preview = h('div', { class: 'clock-preview hero-clock', 'aria-hidden': 'true' },
      h('div', { class: 'hero-day' }),
      h('div', { class: 'hero-meta' }, h('span', { class: 'hero-date' }), h('span', { class: 'hero-sep' }), h('span', { class: 'hero-time' })));
    root = h('div', { class: 'clock-style' }, section('widget', true), section('day', true), section('date', false), section('time', false));
    // the preview goes right under the status line, above the 24-hour and seconds rows, as a
    // child of the scrolling sheet body so it stays in view (sticky) while the sections scroll
    const status = el.parentElement ? el.parentElement.querySelector(':scope > .sheet-status') : null;
    if (status) status.after(preview); else root.prepend(preview);
    el.append(root);
    for (const r of reads) r();
    HUD.clock.refresh();
  }

  // one re-read for whichever editor is open, so reopening the sheet adds no handler
  HUD.onProps(/** @returns {void} shows changed values in the open editor */ () => {
    if (root && root.isConnected) for (const r of reads) r();
  });
  // relayed keys (wallpaper engine) for the text boxes; Esc still reaches the sheet and closes it
  HUD.input.intercept(/** @param {{vk: number, ch: string, shift: boolean, ctrl: boolean, alt: boolean}} k - a relayed key @returns {boolean} true when a text box took it */ (k) => {
    if (!editing || !editing.isConnected || document.activeElement !== editing || k.vk === 27) return false;
    HUD.input.editText(editing, k, {});
    return true;
  });

  return { render };
})();
