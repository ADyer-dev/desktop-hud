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

  // ---------------------------------------------------------------- sessions
  function createSession(id, title) {
    const pane = h('div', { class: 'term-pane', 'data-id': id });
    $('#term-panes').append(pane);
    const term = new Terminal({
      fontFamily: getComputedStyle(document.documentElement).getPropertyValue('--mono'),
      fontSize: Number(HUD.props.terminal_font_size) || 15,
      lineHeight: 1.18,
      cursorBlink: true,
      cursorInactiveStyle: 'outline',
      allowTransparency: true,
      scrollback: 10000,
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
    term.onSelectionChange(() => { const me = sessions.get(id); if (me) me.selDirty = true; });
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

  async function newTerminal(profile) {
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

  // Local shortcuts shared by both input paths. Returns true when handled.
  function shortcut(k) {
    const s = active();
    // ctrl+alt+1..9 (matches tab numbers). both input paths report the plain digit as ch for
    // this chord, so requiring an empty ch meant it never fired and typed the digit instead.
    // altgr combos that type a real character (e.g. "{" on german layouts) have a different
    // ch and still fall through to the shell.
    if (k.ctrl && k.alt && !k.shift && k.vk >= 49 && k.vk <= 57 && (!k.ch || k.ch === String(k.vk - 48))) {
      const id = [...sessions.keys()][k.vk - 49];
      if (id) setActive(id);
      return true;
    }
    if (k.ctrl && k.alt && !k.shift && (k.vk === 37 || k.vk === 39)) { cycle(k.vk === 37 ? -1 : 1); return true; } // ctrl+alt+left/right
    if (k.ctrl && k.shift && !k.alt) {
      switch (k.vk) {
        case 67: copy(); return true;                          // Ctrl+Shift+C
        case 86: paste(); return true;                         // Ctrl+Shift+V
        case 84: newTerminal('bash'); return true;             // Ctrl+Shift+T
        case 80: newTerminal('powershell'); return true;       // Ctrl+Shift+P
        case 79: if (s) popOut(s.id); return true;             // Ctrl+Shift+O
        case 87: if (s) closeTerminal(s.id); return true;      // Ctrl+Shift+W
        case 9: cycle(-1); return true;                        // Ctrl+Shift+Tab
        case 36: if (s) s.term.scrollToTop(); return true;
        case 35: if (s) s.term.scrollToBottom(); return true;
        case 71: toggleLayout(); return true;                  // Ctrl+Shift+G
      }
    }
    if (k.ctrl && !k.shift && !k.alt) {
      if (k.vk === 9) { cycle(1); return true; }               // Ctrl+Tab
      if (k.vk === 86) { paste(); return true; }               // Ctrl+V (like Windows Terminal)
      if (k.vk === 67 && copy()) return true;                  // Ctrl+C copies when there's a selection
    }
    if (k.shift && !k.ctrl && !k.alt && s && (k.vk === 33 || k.vk === 34)) { s.term.scrollPages(k.vk === 33 ? -1 : 1); return true; }
    // plain pgup/pgdn: powershell and bash ignore the escape sequence, so at a shell prompt the
    // keys did nothing. there they page the scrollback; apps that draw their own view get them.
    if (!k.shift && !k.ctrl && !k.alt && s && (k.vk === 33 || k.vk === 34) && ownsScrollback(s.term)) { s.term.scrollPages(k.vk === 33 ? -1 : 1); return true; }
    return false;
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
  function start() {
    for (const b of document.querySelectorAll('#w-terminal [data-new]')) b.addEventListener('click', () => newTerminal(b.dataset.new));
    $('#term-layout').addEventListener('click', toggleLayout);
    // document-level: a drag usually ends outside the pane it started in. deferred one tick
    // so xterm has finalized the selection for this mouseup first.
    document.addEventListener('mouseup', () => setTimeout(copySelections, 0));
    $('#term-tabs').addEventListener('dblclick', (e) => { if (!e.target.closest('.term-tab')) newTerminal(); });
    HUD.input.register({ el: $('#w-terminal'), primary: true, onKey: onRelayedKey, onFocus: () => { try { active()?.term.focus(); } catch { /* ignore */ } },
      // hollow the cursor when ctrl+` moves focus to another widget
      onBlur: () => { try { active()?.term.blur(); } catch { /* ignore */ } } });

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
    });
    HUD.on('term.exit', (m) => { removeSession(m.id); render(); });
    HUD.on('disconnected', () => { for (const id of [...sessions.keys()]) removeSession(id); render(); });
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
    HUD.onProps((p, changed) => {
      if (changed.includes('terminal_font_size')) {
        for (const s of sessions.values()) s.term.options.fontSize = Number(p.terminal_font_size);
        requestAnimationFrame(fitAll);
      }
    });
    render();
  }

  return { start, fitAll };
})();
