/*
 * Terminal widget. PTYs live in the companion; this renders them with xterm.js
 * as tabs (or a split grid). Keyboard arrives either natively (browser) via
 * xterm's own handling, or relayed from the companion (Wallpaper Engine).
 */
HUD.terminal = (function () {
  const { $, h } = HUD;
  const sessions = new Map(); // id -> { id, term, fit, pane, title, activity }
  let activeId = null;
  let layout = 'tabs';
  let creating = false;
  try { layout = localStorage.getItem('hud.termLayout') || 'tabs'; } catch { /* storage unavailable */ }

  const THEME = {
    background: 'rgba(0,0,0,0)', foreground: '#e4e4e4', cursor: '#f2f2f2', cursorAccent: '#0c0c0c',
    selectionBackground: 'rgba(255,255,255,0.22)',
    black: '#1e1e1e', red: '#e27878', green: '#a8c97f', yellow: '#d8c37c', blue: '#8fa8d6', magenta: '#b99ad6', cyan: '#8cc5c9', white: '#cfcfcf',
    brightBlack: '#6a6a6a', brightRed: '#f29a9a', brightGreen: '#c3e19b', brightYellow: '#ecd99a', brightBlue: '#aec3ec', brightMagenta: '#d2b8ec', brightCyan: '#abdde0', brightWhite: '#ffffff',
  };

  const active = () => sessions.get(activeId);
  const input = (id, data) => HUD.send({ t: 'term.input', id, data });

  let pendingFocus = null;
  let toastTimer = null;

  function prettyTitle(t, profile) {
    // Git Bash sets "MINGW64:/c/Users/me/project" — show the folder name.
    const m = /^MINGW\d*:(.*)$/.exec(t || '');
    if (m) {
      const p = m[1].replace(/\/+$/, '');
      if (!p || p === '~' || /^\/[a-z]\/Users\/[^/]+$/i.test(p)) return '~';
      return p.split('/').pop();
    }
    if (/powershell(\.exe)?$/i.test(t || '')) return 'PowerShell'; // PS 5.1 titles itself with its exe path
    const win = /([A-Z]:\\[^"<>|]*)$/i.exec(t || '');               // a folder path (our PS prompt sets this)
    if (win) {
      const p = win[1].replace(/\\+$/, '');
      if (/^[A-Z]:\\Users\\[^\\]+$/i.test(p)) return '~';
      return p.split('\\').pop() || p;
    }
    return t || (profile === 'powershell' ? 'PowerShell' : 'bash');
  }

  const visible = () => [...sessions.values()].filter((s) => !s.popped);

  function toast(text, ms = 7000) {
    const el = $('#term-toast');
    el.textContent = text;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), ms);
  }

  // ---------------------------------------------------------------- clipboard out
  function toClipboard(text) {
    if (!text) return;
    HUD.send({ t: 'clipboard.set', text });
    toast('Copied', 1200);
  }

  // osc 52: full-screen apps that draw their own selection (claude code, tmux, vim) copy by
  // asking the terminal to set the clipboard. xterm.js ignores it unless handled. write-only
  // on purpose: a "?" read request is dropped so program output can never pull the clipboard.
  const OSC52_MAX = 1400000; // base64 chars (~1 MB of text), well under the ws payload cap
  function onOsc52(data) {
    const b64 = data.slice(data.indexOf(';') + 1);
    if (!b64 || b64 === '?' || b64.length > OSC52_MAX) return true;
    try { toClipboard(new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)))); } catch { /* not base64: ignore */ }
    return true; // handled either way, so nothing falls through to be printed
  }

  // copy-on-select: releasing the mouse after a drag/double-click copies right away, while the
  // highlight is still there. apps that redraw constantly (claude code) drop an xterm selection
  // within moments, so a separate ctrl+c was often too late. the highlight is left alone.
  function copySelections() {
    for (const s of sessions.values()) {
      if (!s.selDirty) continue;
      s.selDirty = false;
      if (s.term.hasSelection()) toClipboard(s.term.getSelection());
    }
  }

  // true while the terminal shows a plain shell: scrolling then means our scrollback. a
  // full-screen app (alternate buffer: vim, less, claude code) or one that asked for mouse
  // reports draws its own view, so wheel and pgup/pgdn must reach it instead.
  const ownsScrollback = (term) => term.buffer.active.type === 'normal' && term.modes.mouseTrackingMode === 'none';
  // mouse-report modes in which the app is told about drags (motion while a button is held);
  // 'x10' and 'vt200' (?9 / ?1000) report presses and releases only
  const TRACKS_DRAG = new Set(['drag', 'any']);

  // ---------------------------------------------------------------- settings
  // the sheet's settings that reach every live xterm (optionsFor); font size and hints are
  // wallpaper engine properties and stay in settings.js SCHEMA, the rest are hud-only
  const LIVE_KEYS = ['terminal_font_size', 'terminal_font_family', 'terminal_cursor', 'terminal_scrollback'];
  const SHELLS = { bash: 'Git Bash', powershell: 'PowerShell' };

  /**
   * Builds the xterm options the sheet controls from the effective props.
   *
   * @param {Record<string, unknown>} p - the effective props (HUD.props)
   * @returns {{fontFamily: string, fontSize: number, cursorStyle: 'block'|'bar'|'underline', scrollback: number}} the options
   * @example
   * optionsFor({ terminal_font_family: 'Consolas', terminal_font_size: 14, terminal_cursor: 'bar', terminal_scrollback: 5000 });
   */
  function optionsFor(p) {
    const mono = getComputedStyle(document.documentElement).getPropertyValue('--mono').trim() || 'monospace';
    const family = String(p.terminal_font_family || 'default');
    const cursor = ['block', 'bar', 'underline'].includes(String(p.terminal_cursor)) ? /** @type {'block'|'bar'|'underline'} */ (p.terminal_cursor) : 'block';
    return {
      fontFamily: family === 'default' ? mono : `"${family.replace(/"/g, '')}", ${mono}`,
      fontSize: Number(p.terminal_font_size) || 15,
      cursorStyle: cursor,
      scrollback: Math.max(1000, Math.min(50000, Math.round(Number(p.terminal_scrollback) || 10000))),
    };
  }

  /**
   * Reads one option of the active session's xterm (the sheet and the tests check what applied).
   *
   * @param {string} key - an xterm option name, e.g. 'cursorStyle'
   * @returns {unknown} its value; null without an active session
   * @example
   * HUD.terminal.option('fontSize'); // 15
   */
  function option(key) {
    const s = active();
    return s ? s.term.options[key] : null;
  }

  /**
   * Describes the terminals for the sheet's status line: sessions by shell and the default shell.
   *
   * @returns {{state: 'ok'|'off', text: string}} off while the companion is offline
   */
  function status() {
    if (!HUD.isConnected()) return { state: 'off', text: 'Companion offline: reconnecting. Shells keep running in the companion.' };
    const all = [...sessions.values()];
    const ps = all.filter(/** @param {{profile?: string}} s - one session @returns {boolean} true for powershell */ (s) => s.profile === 'powershell').length;
    const kinds = [all.length - ps ? `${all.length - ps} bash` : '', ps ? `${ps} PowerShell` : ''].filter(Boolean).join(', ');
    const shell = SHELLS[HUD.props.terminal_shell] || SHELLS.bash;
    return { state: 'ok', text: `${all.length} session${all.length === 1 ? '' : 's'}${kinds ? ` (${kinds})` : ''}; new tabs open ${shell}` };
  }

  HUD.widgets.register('terminal', {
    title: 'Terminal',
    settings: [
      { key: 'terminal_shell', text: 'Default shell for new tabs', type: 'combo', value: 'bash', options: [
        { label: 'Git Bash', value: 'bash' }, { label: 'PowerShell', value: 'powershell' }] },
      { key: 'terminal_font_family', text: 'Font', type: 'combo', value: 'default', options: [
        { label: 'HUD mono', value: 'default' }, { label: 'Cascadia Mono', value: 'Cascadia Mono' }, { label: 'Consolas', value: 'Consolas' }] },
      'terminal_font_size',
      { key: 'terminal_cursor', text: 'Cursor', type: 'combo', value: 'block', options: [
        { label: 'Block', value: 'block' }, { label: 'Bar', value: 'bar' }, { label: 'Underline', value: 'underline' }] },
      { key: 'terminal_scrollback', text: 'Scrollback (lines)', type: 'slider', min: 1000, max: 50000, value: 10000 },
      'terminal_hints',
    ],
    status,
  });

  // ---------------------------------------------------------------- sessions
  /**
   * Opens an xterm for one companion session, in its own pane.
   *
   * @param {string} id - the companion's session id
   * @param {string} title - the session's title
   * @returns {{id: string, term: object, fit: object, pane: HTMLElement, title: string}} the session record
   */
  function createSession(id, title) {
    const pane = h('div', { class: 'term-pane', 'data-id': id });
    $('#term-panes').append(pane);
    const term = new Terminal({
      ...optionsFor(HUD.props),
      lineHeight: 1.18,
      cursorBlink: true,
      cursorInactiveStyle: 'outline',
      allowTransparency: true,
      theme: THEME,
    });
    const fit = new FitAddon.FitAddon();
    term.loadAddon(fit);
    if (window.WebLinksAddon) term.loadAddon(new WebLinksAddon.WebLinksAddon());
    term.open(pane);
    term.onData((data) => input(id, data));          // native keys, mouse reports, query replies
    term.onTitleChange((t) => HUD.send({ t: 'term.title', id, title: t }));
    // scrollback replayed after a reconnect still contains old osc 52 requests: swallow those,
    // or every reconnect would silently overwrite the clipboard with a stale copy
    term.parser.registerOscHandler(52, (data) => (sessions.get(id)?.replaying ? true : onOsc52(data)));
    term.onSelectionChange(() => { const me = sessions.get(id); if (me) me.selDirty = true; scheduleHints(); });
    // an app that turns on mouse reports (claude code: ?1000h ?1006h, press/release only, for its
    // wheel scrolling) takes the mouse away from xterm: a plain drag is reported to the app as
    // clicks and nothing gets selected. xterm's escape hatch is shift+drag, but wallpaper engine
    // delivers no keyboard state with mouse events (keys arrive relayed, keydown only, modifiers
    // dropped), so shift is never seen here. left-button drags therefore always select when the
    // app asked for press/release reports only: such an app cannot act on a drag anyway, and
    // its wheel reports are untouched (xterm sends those from a separate wheel path). apps that
    // track drags (vim mouse=a, tmux) keep the mouse, draw their own selection and copy through
    // osc 52 above. shift+drag still forces selection everywhere, as in any browser.
    // reaches into xterm internals (_core._selectionService, checked against the vendored
    // build); a build that moves them just falls back to xterm's own behaviour.
    const selSvc = term._core?._selectionService;
    if (typeof selSvc?.shouldForceSelection === 'function') {
      const xtermForces = selSvc.shouldForceSelection.bind(selSvc);
      selSvc.shouldForceSelection = (e) => xtermForces(e) || (e.button === 0 && !TRACKS_DRAG.has(term.modes.mouseTrackingMode));
    } else {
      console.warn('terminal: xterm selection service not found; selecting under mouse-reporting apps needs shift+drag');
    }
    term.attachCustomKeyEventHandler((e) => (e.type !== 'keydown' || !shortcut(fromDomEvent(e))));
    pane.addEventListener('mousedown', () => setActive(id));
    // wheel over a plain shell scrolls the scrollback here, not in xterm: its own normal-buffer
    // wheel path (a smooth-scroll component) does nothing inside wallpaper engine, while the
    // path used for full-screen apps works, so those are left to xterm. capture phase + stop,
    // so xterm never also handles the event; only deltaY/deltaMode are relied on.
    let wheelAcc = 0;
    pane.addEventListener('wheel', (e) => {
      if (!ownsScrollback(term) || !e.deltaY) return;
      e.preventDefault(); e.stopPropagation();
      // one mouse notch (100px, or 3 "lines") = 3 rows; touchpads send small deltas that
      // accumulate. kept in hundredths of a row (px * 3) so whole-pixel deltas never drift.
      wheelAcc += e.deltaMode === 1 ? e.deltaY * 100 : e.deltaMode === 2 ? e.deltaY * term.rows * 100 : e.deltaY * 3;
      const lines = Math.trunc(wheelAcc / 100);
      if (lines) { wheelAcc -= lines * 100; term.scrollLines(lines); }
    }, { capture: true, passive: false });
    const s = { id, term, fit, pane, title, cols: 0, rows: 0, activity: false };
    sessions.set(id, s);
    return s;
  }

  function removeSession(id) {
    const s = sessions.get(id);
    if (!s) return;
    s.term.dispose();
    s.pane.remove();
    sessions.delete(id);
    if (activeId === id) activeId = [...sessions.keys()].pop() || null;
  }

  function sync(list) {
    const ids = new Set(list.map((t) => t.id));
    for (const id of [...sessions.keys()]) if (!ids.has(id)) removeSession(id);
    for (const t of list) {
      const s = sessions.get(t.id) || createSession(t.id, t.title);
      s.title = t.title;
      s.profile = t.profile;
      if (s.popped && !t.popped) s.cols = s.rows = 0; // back from a window: refit to the widget
      s.popped = !!t.popped;
    }
    if (pendingFocus && sessions.has(pendingFocus) && !sessions.get(pendingFocus).popped) {
      activeId = pendingFocus;
      pendingFocus = null;
    }
    const shown = visible();
    if (!sessions.has(activeId) || sessions.get(activeId).popped) activeId = shown.length ? shown[shown.length - 1].id : null;
    render();
    if (!list.length && HUD.isConnected()) newTerminal();
  }

  /**
   * Asks the companion for a new shell and shows it.
   *
   * @param {string} [profile] - 'bash' or 'powershell'; the sheet's default shell when left out
   * @returns {Promise<void>} settles once the companion answered or the request timed out
   */
  async function newTerminal(profile = String(HUD.props.terminal_shell || 'bash')) {
    if (creating) return;
    creating = true;
    const s = active();
    const r = await HUD.request({ t: 'term.create', profile, cols: s ? s.term.cols : 120, rows: s ? s.term.rows : 32 });
    creating = false;
    if (r && r.id) setActive(r.id);
  }

  function closeTerminal(id) { HUD.send({ t: 'term.kill', id }); }

  function popOut(id) {
    if (!sessions.has(id)) return;
    HUD.send({ t: 'term.popout', id });
    toast('Opened in its own window. Drag it back onto this widget, or click its tab, to dock it again.');
  }

  function setActive(id) {
    const s = sessions.get(id);
    if (!s) return;
    if (s.popped) { HUD.send({ t: 'term.popin', id }); pendingFocus = id; return; } // pull it back in
    activeId = id;
    HUD.ui.set('termActive', id);
    s.activity = false;
    render();
    try { s.term.focus(); } catch { /* ignore */ }
  }

  function cycle(dir) {
    const ids = visible().map((s) => s.id);
    if (ids.length < 2) return;
    setActive(ids[(ids.indexOf(activeId) + dir + ids.length) % ids.length]);
  }

  // Tell the companion where the widget is on screen, so windows dropped on it can dock.
  let lastRect = '';
  function reportRect(force) {
    const el = $('#w-terminal');
    const r = el.getBoundingClientRect();
    const d = window.devicePixelRatio || 1;
    const rect = el.classList.contains('hidden') ? null : {
      x: Math.round((r.left + (window.screenX || 0)) * d), y: Math.round((r.top + (window.screenY || 0)) * d),
      w: Math.round(r.width * d), h: Math.round(r.height * d),
    };
    const key = JSON.stringify(rect);
    if (force || key !== lastRect) { lastRect = key; HUD.send({ t: 'term.rect', rect }); }
  }

  // ---------------------------------------------------------------- rendering
  function renderTabs() {
    const tabs = $('#term-tabs');
    tabs.textContent = '';
    let n = 0;
    for (const s of sessions.values()) {
      n++;
      const ps = s.profile === 'powershell';
      const label = prettyTitle(s.title, s.profile);
      const tab = h('div', {
        class: 'term-tab' + (s.id === activeId ? ' active' : '') + (s.activity ? ' activity' : '') + (ps ? ' ps' : '') + (s.popped ? ' popped' : ''),
        title: s.popped ? `${label} — in its own window; click to dock it back` : `${label} — Ctrl+Alt+${n}`,
      },
        h('span', { class: 'num' }, String(n)),
        h('span', { class: 'kind' }, ps ? 'PS' : '❯_'),
        h('span', { class: 'label' }, label),
        h('span', { class: 'dot' }),
        h('button', { class: 'pop', title: 'Pop out into its own window (Ctrl+Shift+O)' }, '⧉'),
        h('button', { class: 'close', title: 'Close (Ctrl+Shift+W)' }, '✕'));
      tab.addEventListener('mousedown', (e) => {
        if (e.button === 1) { e.preventDefault(); closeTerminal(s.id); return; } // middle-click closes
        if (e.target.closest('.close')) { e.stopPropagation(); closeTerminal(s.id); return; }
        if (e.target.closest('.pop')) { e.stopPropagation(); popOut(s.id); return; }
        setActive(s.id);
      });
      tabs.append(tab);
    }
  }

  function render() {
    renderTabs();
    const panes = $('#term-panes');
    panes.className = `win-body term-panes ${layout}`;
    const n = visible().length;
    const cols = layout === 'grid' ? (n <= 1 ? 1 : n <= 4 ? 2 : 3) : 1;
    panes.style.gridTemplateColumns = `repeat(${cols}, minmax(0, 1fr))`;
    for (const s of sessions.values()) {
      s.pane.classList.toggle('active', s.id === activeId);
      s.pane.classList.toggle('popped', s.popped);
    }
    requestAnimationFrame(fitAll);
    scheduleHints();
  }

  function fitAll() {
    for (const s of sessions.values()) {
      if (!s.pane.offsetParent) continue; // hidden tab
      try { s.fit.fit(); } catch { continue; }
      if (s.term.cols !== s.cols || s.term.rows !== s.rows) {
        s.cols = s.term.cols; s.rows = s.term.rows;
        HUD.send({ t: 'term.resize', id: s.id, cols: s.cols, rows: s.rows });
      }
    }
  }

  // ---------------------------------------------------------------- keys
  function fromDomEvent(e) {
    return { vk: e.keyCode, ch: e.key.length === 1 ? e.key : '', shift: e.shiftKey, ctrl: e.ctrlKey, alt: e.altKey };
  }

  async function paste() {
    const s = active();
    const r = await HUD.request({ t: 'clipboard.get' });
    if (s && r && r.text) s.term.paste(r.text.replace(/\r\n/g, '\n'));
  }

  function copy() {
    const s = active();
    if (!s || !s.term.hasSelection()) return false;
    HUD.send({ t: 'clipboard.set', text: s.term.getSelection() });
    s.term.clearSelection();
    return true;
  }

  // one table drives both the key handler and the hint strip, so the two cannot drift.
  //   match(k)  true when a relayed/native key is this chord (matchers are mutually exclusive)
  //   run(k)    performs it; returning false lets the key fall through to the shell
  //   hint      { id, keys, text, when(ctx) } — what the strip shows. chords that are
  //             alternates of another (ctrl+shift+tab, ctrl+alt+←→) point at that id with
  //             `alt` so they share its usage count and its row in the help table.
  //   when(ctx) contextual visibility; omitted = always. ctx: { n: visible tabs, s: active
  //             session, focused, sel: text selected, scroll: scrollback to page through }
  // `keys` is what people read; it is not parsed.
  const cs = (vk) => (k) => k.ctrl && k.shift && !k.alt && k.vk === vk;
  const c = (vk) => (k) => k.ctrl && !k.shift && !k.alt && k.vk === vk;
  const ca = (vk) => (k) => k.ctrl && k.alt && !k.shift && k.vk === vk;
  const CHORDS = [
    // documented only: input.js owns this chord because it must work while nothing is focused
    { hint: { id: 'focus', keys: 'Ctrl+`', text: 'focus widget', when: (x) => !x.focused }, keys: 'Ctrl+` / Ctrl+Shift+`', text: 'focus next / previous widget' },
    { match: cs(84), run: () => newTerminal('bash'), hint: { id: 'new', keys: 'Ctrl+Shift+T / P', text: 'new bash / ps', when: (x) => x.n <= 1 } },
    { match: cs(80), run: () => newTerminal('powershell'), alt: 'new' },
    { match: c(9), run: () => cycle(1), hint: { id: 'cycle', keys: 'Ctrl+Tab', text: 'next tab', when: (x) => x.n >= 2 } },
    { match: cs(9), run: () => cycle(-1), alt: 'cycle', keys: 'Ctrl+Shift+Tab', text: 'previous tab' },
    { match: (k) => ca(37)(k) || ca(39)(k), run: (k) => cycle(k.vk === 37 ? -1 : 1), alt: 'cycle', keys: 'Ctrl+Alt+← / →', text: 'previous / next tab' },
    // ctrl+alt+1..9 (matches tab numbers). both input paths report the plain digit as ch for
    // this chord, so requiring an empty ch meant it never fired and typed the digit instead.
    // altgr combos that type a real character (e.g. "{" on german layouts) have a different
    // ch and still fall through to the shell.
    { match: (k) => k.ctrl && k.alt && !k.shift && k.vk >= 49 && k.vk <= 57 && (!k.ch || k.ch === String(k.vk - 48)),
      run: (k) => { const id = [...sessions.keys()][k.vk - 49]; if (id) setActive(id); },
      hint: { id: 'jump', keys: 'Ctrl+Alt+1…9', text: 'tab n', when: (x) => x.n >= 3 } },
    { match: cs(87), run: () => { const s = active(); if (s) closeTerminal(s.id); }, hint: { id: 'close', keys: 'Ctrl+Shift+W', text: 'close', when: (x) => !!x.s } },
    { match: cs(79), run: () => { const s = active(); if (s) popOut(s.id); }, hint: { id: 'popout', keys: 'Ctrl+Shift+O', text: 'pop out', when: (x) => !!x.s } },
    { match: cs(71), run: toggleLayout, hint: { id: 'grid', keys: 'Ctrl+Shift+G', text: 'tabs / grid', when: (x) => x.n >= 2 } },
    // ctrl+c copies only while text is selected; otherwise it must reach the shell as sigint
    { match: c(67), run: () => copy(), hint: { id: 'copy', keys: 'Ctrl+C', text: 'copy', when: (x) => x.sel } },
    { match: cs(67), run: () => { copy(); }, alt: 'copy', keys: 'Ctrl+Shift+C', text: 'copy (always safe)' },
    { match: c(86), run: paste, hint: { id: 'paste', keys: 'Ctrl+V', text: 'paste', when: (x) => x.focused } },   // like windows terminal
    { match: cs(86), run: paste, alt: 'paste', keys: 'Ctrl+Shift+V', text: 'paste' },
    { match: (k) => k.shift && !k.ctrl && !k.alt && (k.vk === 33 || k.vk === 34), run: (k) => { const s = active(); if (!s) return false; s.term.scrollPages(k.vk === 33 ? -1 : 1); },
      hint: { id: 'scroll', keys: 'Shift+PgUp / PgDn', text: 'scroll', when: (x) => x.scroll } },
    { match: cs(36), run: () => { const s = active(); if (s) s.term.scrollToTop(); }, alt: 'scroll', keys: 'Ctrl+Shift+Home / End', text: 'scroll to top / bottom' },
    { match: cs(35), run: () => { const s = active(); if (s) s.term.scrollToBottom(); }, alt: 'scroll' },
    // plain pgup/pgdn: powershell and bash ignore the escape sequence, so at a shell prompt the
    // keys did nothing. there they page the scrollback; apps that draw their own view get them.
    // no hint: it is what anyone would try first anyway.
    { match: (k) => !k.shift && !k.ctrl && !k.alt && (k.vk === 33 || k.vk === 34),
      run: (k) => { const s = active(); if (!s || !ownsScrollback(s.term)) return false; s.term.scrollPages(k.vk === 33 ? -1 : 1); } },
  ];
  const HINTS = CHORDS.filter((x) => x.hint).map((x) => x.hint);

  // Local shortcuts shared by both input paths. Returns true when handled.
  function shortcut(k) {
    if (helpOpen() && k.vk === 27 && !k.ctrl && !k.alt && !k.shift) { showHelp(false); return true; } // esc closes the shortcut table
    for (const ch of CHORDS) {
      if (!ch.match || !ch.match(k)) continue;
      if (ch.run(k) === false) return false;
      noteUse(ch.alt || (ch.hint && ch.hint.id));
      return true;
    }
    return false;
  }

  // ---------------------------------------------------------------- hints
  // the strip under the tab bar. modes: 'show' (every chord, muted), 'contextual' (only the
  // chords that make sense right now, and each one retires after LEARNED uses so the strip
  // teaches itself out of the way), 'off'. the wallpaper property is the default; the "?"
  // popover can override it from the hud. the override remembers which property value it
  // was made against, so changing the property in wallpaper engine later wins again.
  const LEARNED = 5;
  const hintUse = () => HUD.ui.get('termHintUse') || {};
  function hintMode() {
    const base = HUD.props.terminal_hints || 'contextual';
    const o = HUD.ui.get('termHints');
    return o && o.base === base ? o.mode : base;
  }
  function setHintMode(mode) {
    HUD.ui.set('termHints', { mode, base: HUD.props.terminal_hints || 'contextual' });
    renderHints();
    renderHelp();
  }
  function noteUse(id) {
    if (!id) return;
    const use = hintUse();
    if ((use[id] || 0) >= LEARNED) return; // stop writing once retired
    HUD.ui.set('termHintUse', { ...use, [id]: (use[id] || 0) + 1 });
    scheduleHints();
  }

  const scrollable = (term) => term.buffer.active.type === 'normal' && term.buffer.active.length > term.rows;
  function hintContext() {
    const s = active();
    return {
      n: visible().length, s,
      focused: $('#w-terminal').classList.contains('hud-focused'),
      sel: !!(s && s.term.hasSelection()),
      scroll: !!(s && scrollable(s.term)),
    };
  }

  let hintsKey = '';
  let hintsRaf = 0;
  // coalesce the bursts from selection drags and output into one render per frame
  function scheduleHints() { if (!hintsRaf) hintsRaf = requestAnimationFrame(() => { hintsRaf = 0; renderHints(); }); }
  function renderHints() {
    const mode = hintMode();
    const el = $('#term-hints');
    const on = mode !== 'off';
    $('#w-terminal').classList.toggle('hints', on);
    el.classList.toggle('hidden', !on);
    if (!on) { hintsKey = ''; return; }
    const ctx = hintContext(), use = hintUse();
    const shown = HINTS.filter((x) => mode === 'show' || ((!x.when || x.when(ctx)) && (use[x.id] || 0) < LEARNED));
    const key = mode + ':' + shown.map((x) => x.id).join(',');
    if (key === hintsKey) return; // same rows as last time: leave the dom alone
    hintsKey = key;
    el.textContent = '';
    for (const x of shown) el.append(h('span', { class: 'hint' }, h('kbd', null, x.keys), ' ', x.text));
    if (!shown.length) el.append(h('span', { class: 'hint faint' }, 'shortcuts learned — ? lists them'));
  }

  // "?" popover: the full table (every chord, alternates included) plus the mode switch
  const helpOpen = () => !$('#term-help-pop').classList.contains('hidden');
  function showHelp(on) {
    $('#term-help-pop').classList.toggle('hidden', !on);
    $('#term-help').classList.toggle('active', on);
    if (on) renderHelp();
  }
  function renderHelp() {
    const pop = $('#term-help-pop');
    pop.textContent = '';
    const rows = [];
    for (const ch of CHORDS) {
      if (ch.hint) rows.push([ch.keys || ch.hint.keys, ch.text || ch.hint.text]);
      else if (ch.keys) rows.push([ch.keys, ch.text]); // alternates with their own wording
    }
    const mode = hintMode();
    pop.append(
      h('table', null, rows.map(([k, t]) => h('tr', null, h('td', null, h('kbd', null, k)), h('td', null, t)))),
      h('div', { class: 'modes' },
        h('span', { class: 'lbl' }, 'hints'),
        ...[['show', 'All'], ['contextual', 'Contextual'], ['off', 'Off']].map(([m, label]) =>
          h('button', { class: 'bar-tab' + (m === mode ? ' active' : ''), onclick: () => setHintMode(m) }, label)),
        h('span', { class: 'spacer' }),
        h('button', { class: 'bar-btn', title: 'Show retired hints again', onclick: () => { HUD.ui.set('termHintUse', {}); hintsKey = ''; renderHints(); } }, 'Reset')));
  }

  function onRelayedKey(k) {
    const s = active();
    if (shortcut(k) || !s) return;
    const seq = HUD.input.terminalSequence(k, s.term.modes.applicationCursorKeysMode);
    if (seq) { input(s.id, seq); s.term.scrollToBottom(); }
  }

  function toggleLayout() {
    layout = layout === 'tabs' ? 'grid' : 'tabs';
    HUD.ui.set('termLayout', layout);
    try { localStorage.setItem('hud.termLayout', layout); } catch { /* ignore */ }
    render();
  }

  // ---------------------------------------------------------------- wiring
  /**
   * Wires the bar buttons, keys, companion messages, the offline overlay and the sheet settings.
   *
   * @returns {void}
   */
  function start() {
    for (const b of document.querySelectorAll('#w-terminal [data-new]')) b.addEventListener('click', () => newTerminal(b.dataset.new));
    $('#term-layout').addEventListener('click', toggleLayout);
    $('#term-help').addEventListener('click', () => showHelp(!helpOpen()));
    // ctrl+` lives in input.js; count it here so its hint retires like the rest
    document.addEventListener('hud:focuschord', () => noteUse('focus'));
    // click-away closes the popover; the ? button toggles it itself
    document.addEventListener('mousedown', (e) => { if (helpOpen() && !e.target.closest('#term-help-pop, #term-help')) showHelp(false); }, true);
    // document-level: a drag usually ends outside the pane it started in. deferred one tick
    // so xterm has finalized the selection for this mouseup first.
    document.addEventListener('mouseup', () => setTimeout(copySelections, 0));
    $('#term-tabs').addEventListener('dblclick', (e) => { if (!e.target.closest('.term-tab')) newTerminal(); });
    HUD.input.register({ el: $('#w-terminal'), primary: true, onKey: onRelayedKey, onFocus: () => { try { active()?.term.focus(); } catch { /* ignore */ } scheduleHints(); },
      // hollow the cursor when ctrl+` moves focus to another widget
      onBlur: () => { try { active()?.term.blur(); } catch { /* ignore */ } scheduleHints(); } });

    HUD.on('state', (m) => {
      // fresh page: reopen the tab and layout that were showing before the reload
      const fresh = !sessions.size, want = HUD.ui.get('termActive');
      if (['tabs', 'grid'].includes(HUD.ui.get('termLayout'))) layout = HUD.ui.get('termLayout');
      if (fresh && want) pendingFocus = want;
      sync(m.terms);
      if (fresh && pendingFocus === want) pendingFocus = null; // that session is gone
    });
    HUD.on('terms', (m) => sync(m.terms));
    HUD.on('term.replay', (m) => {
      const s = sessions.get(m.id);
      if (!s) return;
      s.replaying = true; // cleared once xterm has parsed the replay; live data queues behind it
      s.term.reset();
      s.term.write(m.data, () => { s.replaying = false; });
    });
    HUD.on('term.data', (m) => {
      const s = sessions.get(m.id);
      if (!s) return;
      s.term.write(m.data);
      if (m.id !== activeId && layout === 'tabs' && !s.activity) { s.activity = true; renderTabs(); }
      // the scroll hint appears once the active tab has more than a screenful (checked per
      // frame, not per chunk: write() parses asynchronously)
      if (m.id === activeId) scheduleHints();
    });
    HUD.on('term.exit', (m) => { removeSession(m.id); render(); });
    // companion gone: the panes empty (the shells live on in the companion and come back with
    // their scrollback), so an overlay says what is happening instead of a blank widget
    const offline = h('div', { class: 'term-offline', id: 'term-offline', role: 'status' }, 'Connecting to the companion…');
    $('#w-terminal').append(offline);
    /**
     * Shows or hides the overlay over the panes.
     *
     * @param {string} text - what it says; '' hides it
     * @returns {void}
     */
    const setOffline = (text) => { offline.textContent = text; offline.classList.toggle('hidden', !text); };
    if (HUD.isConnected()) setOffline('');
    HUD.on('connected', /** @returns {void} */ () => setOffline(''));
    HUD.on('disconnected', /** @returns {void} */ () => {
      for (const id of [...sessions.keys()]) removeSession(id);
      render();
      setOffline('Companion disconnected. Reconnecting…');
    });
    // Docking: a terminal window is being dragged somewhere / was dropped on us.
    HUD.on('term.dragging', (m) => $('#w-terminal').classList.toggle('dock-target', !!m.on));
    HUD.on('term.focus', (m) => {
      pendingFocus = m.id;
      if (sessions.has(m.id) && !sessions.get(m.id).popped) { pendingFocus = null; setActive(m.id); }
      if (m.adopted) toast('Opened a matching tab in the same folder. Windows started outside the HUD keep running on their own; start shells from "HUD Bash" / "HUD PowerShell" to make them dockable.');
    });
    HUD.on('connected', () => reportRect(true));
    setInterval(() => reportRect(false), 1000); // cheap; catches drags, resizes and visibility changes

    new ResizeObserver(() => fitAll()).observe($('#term-panes'));
    HUD.onProps(/** @param {Record<string, unknown>} p - the props @param {string[]} changed - keys that moved @returns {void} */ (p, changed) => {
      if (changed.some(/** @param {string} k - a key @returns {boolean} true for a setting live xterms take */ (k) => LIVE_KEYS.includes(k))) {
        const o = optionsFor(p);
        for (const s of sessions.values()) Object.assign(s.term.options, o);
        requestAnimationFrame(fitAll);
      }
      if (changed.includes('terminal_hints')) { renderHints(); if (helpOpen()) renderHelp(); }
    });
    render();
  }

  return { start, fitAll, option, optionsFor };
})();
