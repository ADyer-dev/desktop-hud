/*
 * Now playing. Primary source: the companion's helper, which reads Windows
 * media sessions directly (Spotify, browsers…) and controls that session.
 * Fallback: Wallpaper Engine's media integration, if the companion has
 * nothing. The bar visualizer is driven by WE's audio spectrum (HUD.audio).
 */
HUD.media = (function () {
  const { $ } = HUD;
  const state = { title: '', artist: '', app: '', playing: false, position: 0, duration: 0, at: 0 };
  let sourceId = '';            // session the companion is following; sent with commands so they hit what is shown
  let sources = [];             // every media session: [{id, app, title, artist, status}]
  let companionActive = false; // companion has a session → ignore WE's feed
  let style = 'overlay';        // 'overlay' (frameless, under the chin) | 'panel'
  const fmt = (s) => { s = Math.max(0, Math.floor(s)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };

  function appName(aumid) {
    // "SpotifyAB.SpotifyMusic_zpdnekdrzrea0!Spotify", "Chrome", "C:\\…\\foo.exe"
    let s = String(aumid || '');
    if (s.includes('!')) s = s.split('!').pop();
    s = s.split(/[\\/]/).pop().replace(/\.exe$/i, '');
    if (/^msedge$/i.test(s)) return 'Edge';
    return s ? s[0].toUpperCase() + s.slice(1) : '';
  }

  function position() {
    let pos = state.position;
    if (state.playing && state.at) pos += (performance.now() - state.at) / 1000;
    return state.duration ? Math.min(pos, state.duration) : pos;
  }

  function renderMeta() {
    // idle = nothing playing at all (no session), as opposed to paused mid-track (title still
    // set). hud.css hides #w-media.idle entirely, so the fields below never actually paint while
    // idle — they're just kept in sync in case that ever changes (e.g. a debug/no-css view).
    const idle = !state.title;
    $('#w-media').classList.toggle('idle', idle);
    $('#media-title').textContent = state.title || 'Nothing playing';
    $('#media-artist').textContent = idle ? (style === 'panel' ? 'Play something in Spotify' : '') : state.artist;
    $('#media-app').textContent = idle ? '' : state.app;
    $('#media-pp').innerHTML = state.playing ? '&#x23F8;&#xFE0E;' : '&#x25B6;&#xFE0E;';
  }

  function renderProgress() {
    const pos = position();
    $('#media-fill').style.width = state.duration ? `${(pos / state.duration) * 100}%` : '0';
    $('#media-pos').textContent = state.duration ? fmt(pos) : '';
    $('#media-dur').textContent = state.duration ? fmt(state.duration) : '';
  }

  function setArt(src) {
    const img = $('#media-art');
    if (src) img.src = src; else img.removeAttribute('src');
    $('#media-bg').style.backgroundImage = src ? `url("${src}")` : '';
  }

  function fromCompanion(np) {
    companionActive = !!(np && np.active && np.title);
    sourceId = (np && np.active && np.id) || '';
    sources = (np && Array.isArray(np.sources)) ? np.sources : [];
    if (!np || !np.active) {
      Object.assign(state, { title: '', artist: '', app: '', playing: false, position: 0, duration: 0 });
      setArt('');
    } else {
      Object.assign(state, {
        title: np.title, artist: np.artist, app: appName(np.app),
        playing: np.status === 'Playing', position: np.position || 0, duration: np.duration || 0, at: performance.now(),
      });
    }
    renderMeta();
    renderProgress();
  }

  function fit() {
    const el = $('#w-media');
    const size = Math.max(12, Math.min(el.clientWidth / 18, el.clientHeight / 5));
    el.style.setProperty('--media-size', `${size.toFixed(1)}px`);
    const c = $('#media-viz');
    c.width = c.clientWidth * (window.devicePixelRatio || 1);
    c.height = c.clientHeight * (window.devicePixelRatio || 1);
  }

  function drawViz() {
    requestAnimationFrame(drawViz);
    const c = $('#media-viz');
    if (!c.width) return;
    const g = c.getContext('2d');
    const bands = HUD.audio.bands;
    g.clearRect(0, 0, c.width, c.height);
    g.fillStyle = 'rgba(242,242,242,0.8)';
    if (style === 'overlay') {
      // Mirrored bars, low frequencies in the middle — reads well under the chin.
      const n = 32, mid = c.width / 2, bw = mid / n, w = Math.max(1, bw * 0.45);
      for (let i = 0; i < n; i++) {
        const v = state.playing ? Math.min(1, ((bands[i * 2] + bands[i * 2 + 1]) / 2) * 1.6) : 0;
        const h = Math.max(1, v * c.height), y = (c.height - h) / 2;
        g.fillRect(mid + i * bw, y, w, h);
        g.fillRect(mid - (i + 1) * bw + (bw - w), y, w, h);
      }
      return;
    }
    const n = 40, bw = c.width / n;
    for (let i = 0; i < n; i++) {
      const v = state.playing ? Math.min(1, bands[Math.floor(i * 1.5)] * 1.6) : 0;
      const h = Math.max(2, v * c.height);
      g.fillRect(i * bw + bw * 0.2, c.height - h, Math.max(1, bw * 0.55), h);
    }
  }

  function applyStyle(p) {
    const panel = !!p.media_panel;
    style = panel ? 'panel' : 'overlay';
    const el = $('#w-media');
    el.classList.toggle('panel', panel);
    el.classList.toggle('overlay', !panel);
    el.classList.toggle('frameless', !panel);
    el.dataset.minw = panel ? 300 : 260;
    el.dataset.minh = panel ? 170 : 90;
    HUD.windows.setMediaStyle(style);
    renderMeta();
    requestAnimationFrame(fit);
  }

  function start() {
    $('#w-media').addEventListener('click', (e) => {
      const action = e.target.closest('[data-media]')?.dataset.media;
      if (!action) return;
      HUD.send(sourceId ? { t: 'media', action, id: sourceId } : { t: 'media', action });
      if (action === 'playpause') { state.playing = !state.playing; state.at = performance.now(); renderMeta(); } // optimistic
    });
    $('#media-progress').addEventListener('mousedown', (e) => {
      if (!state.duration) return;
      const r = e.currentTarget.getBoundingClientRect();
      const pos = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * state.duration;
      HUD.send(sourceId ? { t: 'media.seek', position: pos, id: sourceId } : { t: 'media.seek', position: pos });
      state.position = pos; state.at = performance.now();
      renderProgress();
    });

    HUD.on('state', (m) => { fromCompanion(m.nowPlaying); setArt(m.art); });
    HUD.on('nowplaying', fromCompanion);
    HUD.on('art', (m) => setArt(m.data));

    // Fallback feed from Wallpaper Engine (used only when the companion has nothing).
    if (HUD.inWallpaperEngine()) {
      window.wallpaperRegisterMediaPropertiesListener((e) => {
        if (companionActive) return;
        state.title = e.title || ''; state.artist = e.artist || e.albumArtist || ''; state.app = '';
        renderMeta();
      });
      window.wallpaperRegisterMediaThumbnailListener((e) => { if (!companionActive) setArt(e.thumbnail || ''); });
      window.wallpaperRegisterMediaPlaybackListener((e) => {
        if (companionActive) return;
        const MI = window.wallpaperMediaIntegration || {};
        state.playing = e.state === (MI.PLAYBACK_PLAYING ?? 1);
        state.at = performance.now();
        renderMeta();
      });
      window.wallpaperRegisterMediaTimelineListener((e) => {
        if (companionActive) return;
        state.position = e.position || 0; state.duration = e.duration || 0; state.at = performance.now();
        renderProgress();
      });
    }
    new ResizeObserver(fit).observe($('#w-media'));
    HUD.onProps(applyStyle);
    renderMeta();
    setInterval(renderProgress, 500);
    requestAnimationFrame(drawViz);
  }
  // for the settings panel: a track is playing while the audio feed stays flat means we records the wrong device
  return {
    start, isPlaying: () => state.playing, app: () => state.app,
    sources: () => sources.slice(), sourceId: () => sourceId,
    // pin the HUD to a source by id; no id returns to the automatic newest-playing pick
    follow: (id) => HUD.send(id ? { t: 'media.follow', id } : { t: 'media.follow' }),
  };
})();
