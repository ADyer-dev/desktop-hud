/*
 * In-HUD settings panel: every wallpaper engine property, editable from the wallpaper itself.
 *
 * Wallpaper engine's own properties panel only exists when the project runs inside we; opened
 * through the companion (a browser, or a we copy that has drifted from this folder) there is
 * no way to reach a property at all. This panel lists the same properties, from the schema
 * below, and stores what you change as overrides (HUD.settings in core.js): they win over we's
 * panel and live in the companion store, so the look is the same either way and survives
 * reloads. A per-row ↺ drops one override back to whatever we or project.json says, and an
 * edit in we's own panel while the wallpaper runs drops it too (last edit wins, see core.js).
 *
 * Opened from the grey cog widget (#w-settings, movable like any widget) or the dock button;
 * either one toggles it.
 *
 * SCHEMA mirrors project.json's `properties` (same keys, labels, ranges, options, defaults);
 * companion/tools/check-props.mjs fails when the two disagree.
 */
HUD.settingsPanel = (function () {
  const { $, h } = HUD;

  // `when: [key, value]` mirrors project.json's `"condition": "key.value == value"`
  const SCHEMA = [
    { group: 'Background' },
    { key: 'use_theme', text: 'Dark Girl background (audio responsive)', type: 'bool', value: true },
    { key: 'theme_colored', text: 'Theme: colored', type: 'bool', value: false, when: ['use_theme', true] },
    { key: 'theme_earring', text: 'Theme: earring', type: 'bool', value: true, when: ['use_theme', true] },
    { key: 'theme_motion', text: 'Theme: motion', type: 'bool', value: true, when: ['use_theme', true] },
    { key: 'theme_audio', text: 'Theme: sound responsive', type: 'bool', value: true, when: ['use_theme', true] },
    // how hard a beat hits the glitch/pulse (100 = as detected); scene.js scales HUD.audio by it
    { key: 'theme_audio_gain', text: 'Theme: audio sensitivity (%)', type: 'slider', min: 25, max: 200, value: 100, when: ['use_theme', true], unit: '%' },
    // background parallax toward the cursor; 0 (default) keeps the scene still, as it always was
    { key: 'theme_mouse', text: 'Theme: mouse response (%)', type: 'slider', min: 0, max: 100, value: 0, when: ['use_theme', true], unit: '%' },
    { key: 'theme_glitch', text: 'Theme: glitch intensity (%)', type: 'slider', min: 0, max: 100, value: 25, when: ['use_theme', true], unit: '%', test: true },
    { key: 'theme_brightness', text: 'Theme: background brightness', type: 'slider', min: 40, max: 120, value: 100, when: ['use_theme', true], unit: '%' },
    { key: 'background_image', text: 'Background image', type: 'file', fileType: 'image', value: '', when: ['use_theme', false] },
    { key: 'background_video', text: 'Background video (overrides image)', type: 'file', fileType: 'video', value: '', when: ['use_theme', false] },
    { key: 'background_blur', text: 'Background blur', type: 'slider', min: 0, max: 40, value: 0, when: ['use_theme', false], unit: 'px' },
    { key: 'background_dim', text: 'Background dim', type: 'slider', min: 0, max: 90, value: 0, unit: '%' },
    // folder shuffle (backgrounds.js): a set folder wins over the theme, image and video. desktop
    // mode defaults it to companion/config.json backgrounds.folder
    { key: 'background_folder', text: 'Background folder (shuffles its pictures, theme off)', type: 'textinput', value: '', placeholder: 'folder path, e.g. C:\\Users\\you\\Pictures\\backgrounds' },
    { key: 'background_shuffle_minutes', text: 'Background shuffle (minutes)', type: 'slider', min: 1, max: 120, value: 15, unit: ' min' },
    { group: 'Appearance' },
    { key: 'schemecolor', text: 'Focus accent color', type: 'color', value: '0.92 0.92 0.92' },
    { key: 'panel_opacity', text: 'Panel opacity', type: 'slider', min: 20, max: 100, value: 80, unit: '%' },
    { key: 'ui_scale', text: 'UI scale (%)', type: 'slider', min: 60, max: 160, value: 100, unit: '%' },
    { key: 'terminal_font_size', text: 'Terminal font size', type: 'slider', min: 10, max: 28, value: 15, unit: 'px' },
    { key: 'terminal_hints', text: 'Terminal: shortcut hints', type: 'combo', value: 'contextual', options: [
      { label: 'Contextual (retire once learned)', value: 'contextual' },
      { label: 'Show all', value: 'show' },
      { label: 'Off', value: 'off' } ] },
    { key: 'clock_24h', text: '24-hour clock', type: 'bool', value: false },
    { key: 'clock_seconds', text: 'Show seconds', type: 'bool', value: false },
    { key: 'media_panel', text: 'Now playing: panel style (off = overlay)', type: 'bool', value: false },
    { group: 'Widgets' },
    { key: 'show_clock', text: 'Widget: clock', type: 'bool', value: true },
    { key: 'show_calendar', text: 'Widget: calendar', type: 'bool', value: true },
    { key: 'show_media', text: 'Widget: now playing', type: 'bool', value: true },
    { key: 'show_todo', text: 'Widget: todos & notes', type: 'bool', value: true },
    { key: 'show_notifications', text: 'Widget: notifications', type: 'bool', value: true },
    { key: 'show_terminal', text: 'Widget: terminal', type: 'bool', value: true },
    { key: 'show_pulse', text: 'Widget: pulse', type: 'bool', value: true },
  ];
  const FIELDS = SCHEMA.filter((s) => s.key);

  // the schema is the one source of the browser defaults (core.js merges them under we's values)
  HUD.settings.defineDefaults(Object.fromEntries(FIELDS.map((s) => [s.key, s.value])));
  HUD.settings.load();

  // ---------------------------------------------------------------- value plumbing
  // we hands colors over as "r g b" floats in 0..1; <input type=color> wants #rrggbb
  const toHex = (v) => '#' + String(v || '0.92 0.92 0.92').split(' ').map((c) => Math.round(Math.max(0, Math.min(1, Number(c))) * 255).toString(16).padStart(2, '0')).join('');
  const fromHex = (hex) => [1, 3, 5].map((i) => (parseInt(hex.slice(i, i + 2), 16) / 255).toFixed(3).replace(/\.?0+$/, '')).join(' ');
  // we stores file properties as paths relative to the project; a typed absolute path works too
  const fileLabel = (v) => String(v || '').replace(/^file:\/+/, '');

  const rows = {};   // key -> { el, control, readout, resetBtn, field }
  let panel, status, audioHint, audioTimer = null, editing = null, inputTarget = null;

  function visible(field, p) { return !field.when || p[field.when[0]] === field.when[1]; }

  function controlFor(field) {
    const p = HUD.props;
    switch (field.type) {
      case 'bool': {
        const cb = h('input', { type: 'checkbox', class: 'settings-switch' });
        cb.checked = p[field.key] !== false;
        cb.addEventListener('change', () => HUD.settings.set(field.key, cb.checked));
        return { control: h('label', { class: 'settings-switch-wrap' }, cb, h('span', { class: 'settings-knob' })), read: () => { cb.checked = HUD.props[field.key] !== false; } };
      }
      case 'slider': {
        const r = h('input', { type: 'range', min: field.min, max: field.max, step: 1, class: 'settings-range no-drag' });
        r.value = Number(p[field.key]);
        const readout = h('span', { class: 'settings-readout' });
        const show = () => { readout.textContent = `${r.value}${field.unit || ''}`; };
        r.addEventListener('input', () => { show(); HUD.settings.set(field.key, Number(r.value)); });
        show();
        return { control: h('span', { class: 'settings-slider' }, r, readout), read: () => { r.value = Number(HUD.props[field.key]); show(); } };
      }
      case 'combo': {
        // a row of buttons, one per option, never a <select>: in wallpaper engine's cef (146, drawn
        // off-screen) a <select> that becomes visible kills the renderer process on the spot, and
        // the desktop turns into a STATUS_ILLEGAL_INSTRUCTION error page until the wallpaper is
        // re-applied (reproduced 2026-09-22, the option list was never even opened). buttons also
        // suit a mouse-only surface better than a dropdown would
        const btns = field.options.map((o) => h('button', { class: 'bar-btn settings-seg-btn no-drag', 'data-value': o.value, title: o.label, onclick: () => HUD.settings.set(field.key, o.value) }, o.label));
        const read = () => { const v = String(HUD.props[field.key]); for (const b of btns) b.classList.toggle('active', b.dataset.value === v); };
        read();
        return { control: h('span', { class: 'settings-seg' }, ...btns), read };
      }
      case 'color': {
        const c = h('input', { type: 'color', class: 'settings-color no-drag' });
        c.value = toHex(p[field.key]);
        c.addEventListener('input', () => HUD.settings.set(field.key, fromHex(c.value)));
        return { control: c, read: () => { c.value = toHex(HUD.props[field.key]); } };
      }
      case 'file':
      case 'textinput': {
        // a path box rather than a picker: a wallpaper cannot browse the disk, and we's own
        // picker only exists inside we. relative to the wallpaper folder, or absolute
        const placeholder = field.placeholder || `${field.fileType} path, e.g. C:\\Users\\you\\Pictures\\bg.${field.fileType === 'video' ? 'mp4' : 'jpg'}`;
        const t = h('input', { type: 'text', class: 'hud-input settings-text', placeholder, spellcheck: 'false' });
        t.value = fileLabel(p[field.key]);
        const commit = () => { const v = t.value.trim(); if (v !== fileLabel(HUD.props[field.key])) HUD.settings.set(field.key, v); };
        t.addEventListener('change', commit);
        t.addEventListener('blur', commit);
        t.addEventListener('focus', () => { editing = t; });
        return { control: t, read: () => { if (document.activeElement !== t) t.value = fileLabel(HUD.props[field.key]); }, commit };
      }
      default: return { control: h('span'), read: () => {} };
    }
  }

  // one synthetic kick so the glitch strength can be judged without music (outside we there is
  // no audio feed at all, so this is the only way to see it there). decays like a real beat
  function testGlitch() {
    const a = HUD.audio;
    a.beat = 1; a.treble = 0.8;
    let last = performance.now();
    const tick = (now) => {
      const dt = now - last; last = now;
      a.beat *= Math.pow(0.75, dt / 40); a.treble *= Math.pow(0.85, dt / 40);
      if (a.beat > 0.02) requestAnimationFrame(tick); else { a.beat = 0; a.treble = 0; }
    };
    requestAnimationFrame(tick);
  }

  function buildRow(field) {
    const { control, read, commit } = controlFor(field);
    const resetBtn = h('button', { class: 'settings-reset bar-btn icon', title: 'Back to Wallpaper Engine / default', onclick: () => HUD.settings.reset(field.key) }, '\u21BA');
    const extras = [];
    if (field.test) extras.push(h('button', { class: 'bar-btn settings-test', title: 'Fire one beat to preview the glitch at this strength', onclick: testGlitch }, 'Test'));
    const el = h('div', { class: 'settings-row', 'data-key': field.key },
      h('label', { class: 'settings-label' }, field.text),
      h('span', { class: 'settings-control' }, control, ...extras),
      resetBtn);
    rows[field.key] = { el, read, resetBtn, field, commit };
    return el;
  }

  // ---------------------------------------------------------------- lock screen
  // renders the background as a still (see companion/tools/set-lockscreen.mjs) and makes it the
  // windows lock screen picture. the companion answers when the tool is done, or not at all
  // when it predates the command
  async function setLockScreen(btn) {
    btn.disabled = true;
    setStatus('Rendering the lock screen picture…');
    const r = await HUD.request({ t: 'lockscreen.set' }, 90000);
    btn.disabled = false;
    if (!r) setStatus(HUD.isConnected() ? 'No answer: the running companion predates this (restart it, or run node companion/tools/set-lockscreen.mjs).' : 'Companion offline.', true);
    else if (r.error) setStatus(`Lock screen: ${r.error}`, true);
    else setStatus('Lock screen updated. Win+L to see it.');
  }

  function setStatus(text, isError) {
    status.textContent = text || '';
    status.classList.toggle('error', !!isError);
    status.classList.toggle('hidden', !text);
  }

  // ---------------------------------------------------------------- panel
  function build() {
    const closeBtn = h('button', { class: 'bar-btn icon', title: 'Close (Esc)', onclick: close }, '\u2715');
    const resetAll = h('button', { class: 'bar-btn', title: 'Drop every override; Wallpaper Engine / project defaults apply again', onclick: () => HUD.settings.resetAll() }, 'Reset all');
    const lockBtn = h('button', { class: 'bar-btn settings-lock' }, 'Set as lock screen');
    lockBtn.addEventListener('click', () => setLockScreen(lockBtn));
    status = h('div', { class: 'settings-status hidden' });
    const body = h('div', { class: 'win-body settings-body' },
      h('p', { class: 'settings-note' }, 'Changes apply at once and are saved in the companion. They override the Wallpaper Engine properties panel until you next change that property there; ', h('span', { class: 'settings-mark' }, '\u25CF'), ' marks an override, \u21BA drops it.'));
    for (const s of SCHEMA) {
      if (s.group) body.append(h('h3', { class: 'settings-group' }, s.group));
      else body.append(buildRow(s));
      // the glitch only fires on beats, so a wallpaper that never receives audio looks like a
      // slider that does nothing. the panel says why instead of leaving the user to guess: in we,
      // its per-wallpaper "Audio recording" box; in desktop mode (HudHost), audio.loopback in
      // companion/config.json. hidden in a plain browser, where the test button is the only way
      // to see the effect
      if (s.key === 'theme_glitch') body.append(audioHint = h('div', { class: 'settings-hint hidden' }));
    }
    body.append(h('div', { class: 'settings-foot' }, h('span', { class: 'settings-foot-text' }, 'Lock screen: the background as it looks now, without the widgets. Windows adds the day, date and time.'), lockBtn), status);
    panel = h('div', { id: 'settings', class: 'settings hidden', onmousedown: (e) => { if (e.target === panel) close(); } },
      h('section', { class: 'win settings-win no-drag', 'data-minw': '0' },
        h('header', { class: 'win-bar' }, h('span', { class: 'win-title' }, 'Settings'), h('span', { class: 'spacer' }), resetAll, closeBtn),
        body));
    document.body.append(panel);

    // relayed keys (we) for the path boxes; esc closes from either key path
    inputTarget = HUD.input.register({
      el: panel,
      accepts: (t) => t.matches('input[type=text]'),
      onBlur: () => { if (editing) { commitPaths(); editing = null; } },
      onKey: (k) => {
        if (k.vk === 27) { close(); return; }
        if (editing) HUD.input.editText(editing, k, { onEscape: close });
      },
    });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !panel.classList.contains('hidden')) { e.preventDefault(); close(); } });
  }

  // reflect the effective values and which of them are overrides; rows whose condition fails hide
  function refresh() {
    const p = HUD.props, o = HUD.settings.get();
    for (const r of Object.values(rows)) {
      r.read();
      r.el.classList.toggle('hidden', !visible(r.field, p));
      r.el.classList.toggle('overridden', r.field.key in o);
    }
    refreshAudioHint();
  }
  // two silences look alike from the slider and mean different things. no samples for 3s: we's
  // per-wallpaper audio recording is off (samples come ~30/s while it is on, even in silence).
  // samples but nothing above the noise floor for 8s while now playing says a track is playing:
  // we records the windows default output device and the music goes through another one, so
  // the feed is a flat line (seen 2026-09-22: spotify on one output, we listening to the
  // other). polled while the panel is open so fixing either makes the hint go away by itself
  const HINTS = {
    none: ['No audio is reaching the wallpaper, so the glitch never fires on its own. In Wallpaper Engine select Desktop HUD and tick ', h('b', {}, 'Audio recording'), ' in the properties pane on the right; Test previews one beat meanwhile.'],
    flat: (app) => [`${app || 'A player'} is playing but Wallpaper Engine hears silence: it records the Windows default output device, and the music is going through another one. In Wallpaper Engine → Settings → General → Audio set `, h('b', {}, 'Audio input device'), ' to the device you listen through (or make that device the Windows default).'],
  };
  // desktop mode (HudHost) has no wallpaper engine: the only feed is the companion's loopback capture
  const DESKTOP_HINTS = {
    none: ['No audio is reaching the HUD, so the glitch never fires on its own. Set ', h('b', {}, '"audio": { "loopback": true }'), ' in companion/config.json and restart the companion; Test previews one beat meanwhile.'],
    flat: (app) => [`${app || 'A player'} is playing but the loopback feed hears silence: it records the Windows `, h('b', {}, 'default output device'), ', and the music is going through another one. Make the device you listen through the default (Settings → System → Sound → Output).'],
  };
  let hintKind = null;

  /**
   * Decides which audio hint the settings panel shows.
   *
   * @param {{host: string, props: object, lastAt: number, lastLoudAt: number, playing: boolean, now: number}} s -
   *   HUD.host, HUD.props, the audio feed's last-sample and last-loud times (ms), whether now playing
   *   reports a track, and the current time (ms)
   * @returns {'none'|'flat'|null} "none": no samples for 3 s; "flat": a track plays but nothing was loud for 8 s; null: no hint
   * @example
   * audioHintKind({ host: 'we', props: HUD.props, lastAt: 0, lastLoudAt: 0, playing: false, now: 5000 }); // 'none'
   */
  function audioHintKind({ host, props, lastAt, lastLoudAt, playing, now }) {
    const wants = (host === 'we' || host === 'desktop') && HUD.backgrounds.themeOn(props) && props.theme_audio !== false;
    if (!wants) return null;
    if (now - lastAt > 3000) return 'none';
    return playing && now - lastLoudAt > 8000 ? 'flat' : null;
  }

  /**
   * Shows, swaps or hides the audio hint for the current feed state.
   *
   * @returns {void}
   */
  function refreshAudioHint() {
    const a = HUD.audio;
    const kind = audioHintKind({ host: HUD.host, props: HUD.props, lastAt: a.lastAt, lastLoudAt: a.lastLoudAt, playing: HUD.media.isPlaying(), now: performance.now() });
    audioHint.classList.toggle('hidden', !kind);
    const hints = HUD.host === 'desktop' ? DESKTOP_HINTS : HINTS;
    if (kind && kind !== hintKind) audioHint.replaceChildren(...(kind === 'flat' ? hints.flat(HUD.media.app()) : hints.none));
    hintKind = kind;
  }

  function open() {
    panel.classList.remove('hidden'); refresh(); setActive(true);
    if (!audioTimer) audioTimer = setInterval(refreshAudioHint, 1000);
  }
  // the path boxes save on change/blur; a relayed-key session (we) never fires those, so the
  // panel commits them itself whenever the keyboard leaves
  function commitPaths() { for (const r of Object.values(rows)) r.commit && r.commit(); }

  function close() {
    if (editing) { commitPaths(); editing = null; }
    if (HUD.input.active() === inputTarget) HUD.input.blur();
    if (audioTimer) { clearInterval(audioTimer); audioTimer = null; }
    panel.classList.add('hidden');
    setActive(false);
  }
  // both openers show the panel's state (null-safe: the cog markup is optional). while open, the
  // backdrop covers the cog, and pressing it (or the cog's spot) closes the panel
  function setActive(on) { for (const el of [$('#dock-settings'), $('#w-settings')]) el && el.classList.toggle('active', on); }
  const toggle = () => (panel.classList.contains('hidden') ? open() : close());

  function start() {
    build();
    $('#dock-settings').addEventListener('click', toggle);
    // the cog is a frameless widget, so windows.js drags it from a press anywhere on it. a click
    // still follows the mouseup of a drag; one that travelled more than a few px was a move, not
    // a request to open. capture phase so the press is seen before windows.js handles it
    const cog = $('#w-settings');
    if (cog) {
      let down = null;
      cog.addEventListener('mousedown', (e) => { down = { x: e.clientX, y: e.clientY }; }, true);
      cog.addEventListener('click', (e) => {
        const moved = down && Math.hypot(e.clientX - down.x, e.clientY - down.y) > 4;
        down = null;
        if (!moved) toggle();
      });
    }
    HUD.onProps(() => { if (!panel.classList.contains('hidden')) refresh(); });
  }

  return { start, open, close, toggle, SCHEMA, audioHintKind };
})();
