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
  // prototype-free maps: message types and request ids come off the socket, so a type such as
  // "constructor" or "__proto__" must find nothing rather than an Object built-in
  const listeners = Object.create(null);
  let ws = null, connected = false, reqSeq = 0;
  const pending = Object.create(null);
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

  /**
   * Fetches one of the companion's http routes with the token in the x-hud-token header, so the
   * token never sits in a url (urls land in logs, history and caches).
   *
   * @param {string} p - route path, e.g. '/backgrounds/list'
   * @param {Record<string, string>} [params] - query parameters; never the token
   * @param {RequestInit} [init] - extra fetch options; its headers are kept
   * @returns {Promise<Response>} the response; rejects when the companion is unreachable
   * @example
   * const r = await HUD.companionFetch('/backgrounds/image', { name: 'beach.jpg' });
   */
  function companionFetch(p, params = {}, init = {}) {
    const q = new URLSearchParams(params).toString();
    return fetch(`http://127.0.0.1:${PORT}${p}${q ? `?${q}` : ''}`, { ...init, headers: { ...(init.headers || {}), 'x-hud-token': TOKEN } });
  }

  function setStatus(text) {
    const el = $('#status');
    el.textContent = text || '';
    el.classList.toggle('hidden', !text);
  }

  function connect() {
    if (!TOKEN) { setStatus('No companion token — run install.ps1'); return; }
    ws = new WebSocket(`ws://127.0.0.1:${PORT}`);
    ws.onopen = () => ws.send(JSON.stringify({ t: 'hello', token: TOKEN, host }));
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

  // ------------------------------------------------------------ properties
  // three layers. `base` is what wallpaper engine last sent through its own properties panel
  // (or, in a plain browser, the project.json defaults below). `overrides` is the hud's own
  // settings panel (settings.js): persisted in the companion store under `settings` and
  // mirrored to localStorage, so a value set before the companion knows that key still sticks.
  // `props` is the merge every widget reads.
  //
  // precedence: hud override > we panel > project.json default, so the hud looks the same
  // whether the page is opened through we or through the companion. one exception keeps we's
  // panel meaningful: a we edit made while the page runs is the newest intent, so it drops the
  // hud override for that key (last edit wins, and the drop is persisted like any reset). we's
  // first call after load only replays its saved values, not an edit, so overrides survive it.
  const base = {};
  let overrides = {};
  const props = {};
  const propHandlers = [];
  function onProps(fn) { propHandlers.push(fn); fn(props, Object.keys(props)); }
  // re-merges the layers and tells the widgets which effective values moved (a we change that
  // the panel overrides is therefore silent, which is the point of an override)
  function recompute() {
    const next = { ...base, ...overrides };
    const changed = [];
    for (const k of new Set([...Object.keys(props), ...Object.keys(next)])) {
      if (props[k] === next[k]) continue;
      changed.push(k);
      if (k in next) props[k] = next[k]; else delete props[k];
    }
    if (changed.length) propHandlers.forEach((fn) => fn(props, changed));
  }
  let weReplayed = false;
  window.wallpaperPropertyListener = {
    applyUserProperties(p) {
      const edited = [];
      for (const [k, v] of Object.entries(p)) {
        // only a real change counts: we may resend unchanged values alongside the edited one
        if (weReplayed && k in overrides && base[k] !== v.value) edited.push(k);
        base[k] = v.value;
      }
      weReplayed = true;
      if (!edited.length) { recompute(); return; }
      const next = { ...overrides };
      for (const k of edited) delete next[k];
      setOverrides(next, true); // recomputes too
    },
  };
  // Defaults for running in a normal browser. Mirrors project.json: settings.js owns the full
  // schema (labels, ranges, options) and derives these from it, so the two cannot drift.
  const DEFAULTS = {};
  let savedLocal = null; // the localStorage overrides as load() read them, unknown keys included
  /**
   * Adds property defaults. A key defined after load() (a widget's own setting, widgets.js) also
   * takes its localStorage override then, which load() had to drop as unknown.
   *
   * @param {Record<string, unknown>} d - key -> default value
   * @returns {void}
   */
  function defineDefaults(d) {
    Object.assign(DEFAULTS, d); Object.assign(base, d); Object.assign(props, d);
    if (!savedLocal) return;
    const late = Object.keys(d).filter((k) => k in savedLocal && !(k in overrides));
    if (late.length) setOverrides({ ...overrides, ...Object.fromEntries(late.map((k) => [k, savedLocal[k]])) }, false);
  }

  // still mode (?still=1, used by companion/tools/set-lockscreen.mjs): background only and
  // frozen. that page never talks to the companion, so the panel's saved values arrive in
  // the url (?props=<json>) instead of through the store.
  const still = query.get('still') === '1';
  if (still) document.documentElement.classList.add('still');
  function applyStillProps() {
    let fromUrl = {};
    try { fromUrl = JSON.parse(query.get('props') || '{}'); } catch { /* a bad query falls back to the defaults */ }
    Object.assign(base, fromUrl, { theme_motion: false, theme_audio: false, theme_mouse: 0 });
    Object.assign(props, base);
  }

  const LS_KEY = 'hud.settings';
  const saveLocal = () => { try { localStorage.setItem(LS_KEY, JSON.stringify(overrides)); } catch { /* private mode, we cache reset: the store copy remains */ } };
  function setOverrides(next, persist) {
    overrides = next && typeof next === 'object' ? { ...next } : {};
    // keys the hud no longer knows are dropped, so a stale store entry cannot wedge a widget
    for (const k of Object.keys(overrides)) if (!(k in DEFAULTS)) delete overrides[k];
    if (persist) { send({ t: 'store.set', key: 'settings', value: overrides }); saveLocal(); }
    recompute();
  }
  const settings = {
    get: () => ({ ...overrides }),
    base: (k) => base[k],
    /**
     * Sets a host-supplied default under the overrides (desktop mode's backgrounds.folder).
     *
     * @param {string} k - property key
     * @param {unknown} v - the default value
     * @returns {void}
     */
    setBase(k, v) { if (base[k] === v) return; base[k] = v; recompute(); },
    defaults: DEFAULTS,
    defineDefaults,
    set(k, v) { setOverrides({ ...overrides, [k]: v }, true); },
    reset(k) { const n = { ...overrides }; delete n[k]; setOverrides(n, true); },
    resetAll() { setOverrides({}, true); },
    // called by settings.js once the schema (and so DEFAULTS) is known
    load() {
      if (still) { applyStillProps(); return; }
      try {
        const saved = JSON.parse(localStorage.getItem(LS_KEY) || '{}');
        savedLocal = saved && typeof saved === 'object' ? saved : null;
        setOverrides(saved, false);
      } catch { /* nothing saved yet */ }
      // the companion's copy wins once it arrives. an old companion that does not know the key
      // sends nothing, and the localStorage copy stays in force
      on('state', (m) => { if (m.settings && typeof m.settings === 'object') { savedLocal = null; setOverrides(m.settings, false); saveLocal(); } });
      on('store', (m) => { if (m.key === 'settings') setOverrides(m.value, false); });
      // on connect, push the local copy so a companion that gained the key after the fact catches up
      on('connected', () => { if (Object.keys(overrides).length) send({ t: 'store.set', key: 'settings', value: overrides }); });
    },
  };

  const inWallpaperEngine = () => typeof window.wallpaperRegisterMediaPropertiesListener === 'function';
  // which program shows the page: "desktop" (HudHost, ?host=desktop), "we" or "browser"
  // (host-detect.js). the hello message carries it, so the companion can warn about two HUDs
  const host = hudHostKind(location.search, inWallpaperEngine());

  return { $, $$, h, uid, on, send, request, ui, connect, companionFetch, onProps, props, settings, still, isConnected: () => connected, inWallpaperEngine, host };
})();
