/* Shared namespace, companion bridge, and Wallpaper Engine property plumbing. */
window.HUD = (function () {
  const cfg = window.HUD_CONFIG || {};
  const query = new URLSearchParams(location.search);
  const PORT = cfg.port || Number(query.get('port')) || 17865;
  const TOKEN = cfg.token || query.get('token') || '';

  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => [...(root || document).querySelectorAll(sel)];
  function h(tag, attrs, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (k === 'class') el.className = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (v !== false && v != null) el.setAttribute(k, v === true ? '' : v);
    }
    for (const c of children.flat()) if (c != null) el.append(c);
    return el;
  }
  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

  // ------------------------------------------------------------ bridge
  const listeners = {};
  let ws = null, connected = false, reqSeq = 0;
  const pending = {};
  function on(type, fn) { (listeners[type] = listeners[type] || []).push(fn); }
  function emit(type, msg) { (listeners[type] || []).forEach((fn) => { try { fn(msg); } catch (e) { console.error(e); } }); }
  function send(msg) { if (connected) ws.send(JSON.stringify(msg)); }
  // resolves null on timeout. network-backed requests (github) pass a longer one.
  function request(msg, timeoutMs = 3000) {
    const reqId = ++reqSeq;
    return new Promise((resolve) => { pending[reqId] = resolve; send({ ...msg, reqId }); setTimeout(() => { delete pending[reqId]; resolve(null); }, timeoutMs); });
  }

  // view state (active tabs, terminal layout) lives in the companion store, not localStorage,
  // so it survives wallpaper reloads, installer re-syncs and wallpaper engine cache resets.
  // registered before any widget's 'state' handler, so widgets can read it while handling state.
  let uiState = {};
  on('state', (m) => { uiState = m.ui || {}; });
  const ui = {
    get: (k) => uiState[k],
    set(k, v) { if (uiState[k] === v) return; uiState = { ...uiState, [k]: v }; send({ t: 'store.set', key: 'ui', value: uiState }); },
  };

  function setStatus(text) {
    const el = $('#status');
    el.textContent = text || '';
    el.classList.toggle('hidden', !text);
  }

  function connect() {
    if (!TOKEN) { setStatus('No companion token — run install.ps1'); return; }
    ws = new WebSocket(`ws://127.0.0.1:${PORT}`);
    ws.onopen = () => ws.send(JSON.stringify({ t: 'hello', token: TOKEN }));
    ws.onmessage = (e) => {
      const msg = JSON.parse(e.data);
      if (msg.t === 'state' && !connected) { connected = true; setStatus(''); emit('connected'); }
      // a progress message (llm.enrich.progress) names the request it belongs to but is not
      // its reply: resolving on it would hand the widget a progress event instead of the result
      if (msg.reqId && pending[msg.reqId] && !/\.progress$/.test(msg.t)) { pending[msg.reqId](msg); delete pending[msg.reqId]; }
      emit(msg.t, msg);
    };
    ws.onclose = (e) => {
      const was = connected;
      connected = false;
      if (was) emit('disconnected');
      setStatus(e.code === 4003 ? 'Companion rejected token — re-run install.ps1' : 'Companion offline — start it with start-companion.vbs');
      setTimeout(connect, 2000);
    };
  }

  // ------------------------------------------------------------ WE properties
  const props = {};
  const propHandlers = [];
  function onProps(fn) { propHandlers.push(fn); fn(props, Object.keys(props)); }
  window.wallpaperPropertyListener = {
    applyUserProperties(p) {
      const changed = [];
      for (const [k, v] of Object.entries(p)) { props[k] = v.value; changed.push(k); }
      propHandlers.forEach((fn) => fn(props, changed));
    },
  };
  // Defaults for running in a normal browser (from project.json).
  const DEFAULTS = {
    schemecolor: '0.92 0.92 0.92', use_theme: true, theme_colored: false, theme_earring: true, theme_motion: true,
    theme_audio: true, theme_glitch: 25, theme_brightness: 100,
    background_image: '', background_video: '', background_dim: 0, background_blur: 0,
    panel_opacity: 80, ui_scale: 100, terminal_font_size: 15, terminal_hints: 'contextual',
    clock_24h: false, clock_seconds: false, media_panel: false, show_clock: true, show_calendar: true, show_media: true,
    show_todo: true, show_notifications: true, show_terminal: true,
  };
  Object.assign(props, DEFAULTS);

  const inWallpaperEngine = () => typeof window.wallpaperRegisterMediaPropertiesListener === 'function';

  return { $, $$, h, uid, on, send, request, ui, connect, onProps, props, isConnected: () => connected, inWallpaperEngine };
})();
