/*
 * Terminal widget. PTYs live in the companion; this renders them with xterm.js
 * in tabs or a split grid. Keyboard arrives either natively (browser) via
 * xterm's own handling, or relayed from the companion (Wallpaper Engine).
 */
HUD.terminal = (function () {
  const { $, h } = HUD;
  const sessions = new Map(); // id -> { id, term, fit, pane, title }
  let activeId = null;
  let layout = 'tabs';
  let creating = false;
  try { layout = localStorage.getItem('hud.termLayout') || 'tabs'; } catch { /* storage unavailable */ }

  function theme() {
    const accent = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || '#7da3ff';
    return {
      background: 'rgba(0,0,0,0)', foreground: '#e6e9f0', cursor: accent, cursorAccent: '#0b0e14',
      selectionBackground: 'rgba(125,163,255,0.35)',
      black: '#1c2130', red: '#ff7b86', green: '#9ece6a', yellow: '#e0af68', blue: '#7aa2f7', magenta: '#bb9af7', cyan: '#7dcfff', white: '#c0caf5',
      brightBlack: '#565f89', brightRed: '#ff9aa2', brightGreen: '#b9f27c', brightYellow: '#ffcb6b', brightBlue: '#9ab8ff', brightMagenta: '#d0b3ff', brightCyan: '#a4e3ff', brightWhite: '#ffffff',
    };
  }

  const active = () => sessions.get(activeId);
  const input = (id, data) => HUD.send({ t: 'term.input', id, data });

  function prettyTitle(t) {
    // Git Bash sets "MINGW64:/c/Users/me/project" — show the folder name.
    const m = /^MINGW\d*:(.*)$/.exec(t || '');
    if (m) { const p = m[1].replace(/\/+$/, ''); return p.split('/').pop() || p || '~'; }
    return t || 'bash';
  }

  // ---------------------------------------------------------------- sessions
  function createSession(id, title) {
    const pane = h('div', { class: 'term-pane', 'data-id': id });
    $('#term-panes').append(pane);
    const term = new Terminal({
      fontFamily: getComputedStyle(document.documentElement).getPropertyValue('--mono'),
      fontSize: Number(HUD.props.terminal_font_size) || 15,
      lineHeight: 1.15,
      cursorBlink: true,
      cursorInactiveStyle: 'outline',
      allowTransparency: true,
      scrollback: 10000,
      theme: theme(),
    });
    const fit = new FitAddon.FitAddon();
    term.loadAddon(fit);
    if (window.WebLinksAddon) term.loadAddon(new WebLinksAddon.WebLinksAddon());
    term.open(pane);
    term.onData((data) => input(id, data));          // native keys, mouse reports, query replies
    term.onTitleChange((t) => HUD.send({ t: 'term.title', id, title: t }));
    term.attachCustomKeyEventHandler((e) => (e.type !== 'keydown' || !shortcut(fromDomEvent(e))));
    pane.addEventListener('mousedown', () => setActive(id));
    const s = { id, term, fit, pane, title, cols: 0, rows: 0 };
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
    }
    if (!activeId || !sessions.has(activeId)) activeId = list.length ? list[list.length - 1].id : null;
    render();
    if (!list.length && HUD.isConnected()) newTerminal();
  }

  async function newTerminal() {
    if (creating) return;
    creating = true;
    const s = active();
    const r = await HUD.request({ t: 'term.create', cols: s ? s.term.cols : 120, rows: s ? s.term.rows : 32 });
    creating = false;
    if (r && r.id) setActive(r.id);
  }

  function closeTerminal(id) { HUD.send({ t: 'term.kill', id }); }

  function setActive(id) {
    if (!sessions.has(id)) return;
    activeId = id;
    render();
    const s = active();
    try { s.term.focus(); } catch { /* ignore */ }
  }

  function cycle(dir) {
    const ids = [...sessions.keys()];
    if (ids.length < 2) return;
    setActive(ids[(ids.indexOf(activeId) + dir + ids.length) % ids.length]);
  }

  // ---------------------------------------------------------------- layout
  function render() {
    const tabs = $('#term-tabs');
    tabs.textContent = '';
    for (const s of sessions.values()) {
      tabs.append(h('div', { class: 'term-tab' + (s.id === activeId ? ' active' : ''), onmousedown: () => setActive(s.id) },
        h('span', null, prettyTitle(s.title)),
        h('button', { class: 'close', title: 'Close (Ctrl+Shift+W)', onmousedown: (e) => { e.stopPropagation(); closeTerminal(s.id); } }, '✕')));
    }
    const panes = $('#term-panes');
    panes.className = `term-panes ${layout}`;
    const n = sessions.size;
    const cols = layout === 'grid' ? (n <= 1 ? 1 : n <= 4 ? 2 : 3) : 1;
    panes.style.gridTemplateColumns = `repeat(${cols}, minmax(0, 1fr))`;
    for (const s of sessions.values()) s.pane.classList.toggle('active', s.id === activeId);
    requestAnimationFrame(fitAll);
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
    return { vk: e.keyCode, ch: e.key.length === 1 ? e.key : '', shift: e.shiftKey, ctrl: e.ctrlKey, alt: e.altKey, native: true };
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

  // Local shortcuts shared by both input paths. Returns true when handled.
  function shortcut(k) {
    const s = active();
    if (k.ctrl && k.shift && !k.alt) {
      switch (k.vk) {
        case 67: copy(); return true;                          // Ctrl+Shift+C
        case 86: paste(); return true;                         // Ctrl+Shift+V
        case 84: newTerminal(); return true;                   // Ctrl+Shift+T
        case 87: if (s) closeTerminal(s.id); return true;      // Ctrl+Shift+W
        case 9: cycle(-1); return true;                        // Ctrl+Shift+Tab
        case 36: s && s.term.scrollToTop(); return true;
        case 35: s && s.term.scrollToBottom(); return true;
        case 71: toggleLayout(); return true;                  // Ctrl+Shift+G
      }
    }
    if (k.ctrl && !k.shift && !k.alt) {
      if (k.vk === 9) { cycle(1); return true; }               // Ctrl+Tab
      if (k.vk === 86) { paste(); return true; }               // Ctrl+V (like Windows Terminal)
      if (k.vk === 67 && copy()) return true;                  // Ctrl+C copies when there's a selection
    }
    if (k.shift && !k.ctrl && !k.alt && s && (k.vk === 33 || k.vk === 34)) { s.term.scrollPages(k.vk === 33 ? -1 : 1); return true; }
    return false;
  }

  function onRelayedKey(k) {
    const s = active();
    if (!s || shortcut(k)) return;
    const seq = HUD.input.terminalSequence(k, s.term.modes.applicationCursorKeysMode);
    if (seq) { input(s.id, seq); s.term.scrollToBottom(); }
  }

  function toggleLayout() {
    layout = layout === 'tabs' ? 'grid' : 'tabs';
    try { localStorage.setItem('hud.termLayout', layout); } catch { /* ignore */ }
    render();
  }

  // ---------------------------------------------------------------- wiring
  function start() {
    $('#term-new').addEventListener('click', newTerminal);
    $('#term-layout').addEventListener('click', toggleLayout);
    HUD.input.register({ el: $('#w-terminal'), onKey: onRelayedKey, onFocus: () => { try { active()?.term.focus(); } catch { /* ignore */ } } });

    HUD.on('state', (m) => sync(m.terms));
    HUD.on('terms', (m) => sync(m.terms));
    HUD.on('term.replay', (m) => { const s = sessions.get(m.id); if (s) { s.term.reset(); s.term.write(m.data); } });
    HUD.on('term.data', (m) => sessions.get(m.id)?.term.write(m.data));
    HUD.on('term.exit', (m) => { removeSession(m.id); render(); });
    HUD.on('disconnected', () => { for (const id of [...sessions.keys()]) removeSession(id); render(); });

    new ResizeObserver(() => fitAll()).observe($('#term-panes'));
    HUD.onProps((p, changed) => {
      if (changed.includes('terminal_font_size')) {
        for (const s of sessions.values()) s.term.options.fontSize = Number(p.terminal_font_size);
        requestAnimationFrame(fitAll);
      }
      if (changed.includes('schemecolor')) for (const s of sessions.values()) s.term.options.theme = theme();
    });
    render();
  }

  return { start, fitAll };
})();
