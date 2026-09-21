/*
 * Now playing. Track info comes from Wallpaper Engine's media integration
 * (Windows media session — Spotify, browsers, etc.). Buttons send media keys
 * through the companion, since WE's API is read-only. The bar visualizer is
 * driven by WE's audio spectrum (HUD.audio).
 */
HUD.media = (function () {
  const { $ } = HUD;
  const state = { title: '', artist: '', playing: false, position: 0, duration: 0, at: 0 };
  const fmt = (s) => { s = Math.max(0, Math.floor(s)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };

  function renderMeta() {
    $('#w-media').classList.toggle('idle', !state.title);
    $('#media-title').textContent = state.title || 'Nothing playing';
    $('#media-artist').textContent = state.artist || (state.title || HUD.inWallpaperEngine() ? '' : 'track info appears in wallpaper engine');
    $('#media-pp').innerHTML = state.playing ? '&#x23F8;&#xFE0E;' : '&#x25B6;&#xFE0E;';
  }

  function renderProgress() {
    let pos = state.position;
    if (state.playing && state.at) pos += (performance.now() - state.at) / 1000;
    if (state.duration) pos = Math.min(pos, state.duration);
    $('#media-fill').style.width = state.duration ? `${(pos / state.duration) * 100}%` : '0';
    $('#media-pos').textContent = state.duration ? fmt(pos) : '';
    $('#media-dur').textContent = state.duration ? fmt(state.duration) : '';
  }

  function fit() {
    const el = $('#w-media');
    const size = Math.max(12, Math.min(el.clientWidth / 18, el.clientHeight / 5));
    el.style.setProperty('--media-size', `${size.toFixed(1)}px`);
    const c = $('#media-viz');
    c.width = c.clientWidth * (window.devicePixelRatio || 1);
    c.height = c.clientHeight * (window.devicePixelRatio || 1);
  }

  // Mirrored bars, low frequencies in the middle — reads well under the chin.
  function drawViz() {
    requestAnimationFrame(drawViz);
    const c = $('#media-viz');
    if (!c.width || $('#w-media').classList.contains('idle')) return;
    const g = c.getContext('2d');
    const bands = HUD.audio.bands, n = 32, mid = c.width / 2;
    const bw = mid / n;
    g.clearRect(0, 0, c.width, c.height);
    g.fillStyle = 'rgba(242,242,242,0.85)';
    for (let i = 0; i < n; i++) {
      const v = Math.min(1, (bands[i * 2] + bands[i * 2 + 1]) / 2 * 1.6);
      const h = Math.max(1, v * c.height);
      const y = (c.height - h) / 2;
      const w = Math.max(1, bw * 0.45);
      g.fillRect(mid + i * bw, y, w, h);
      g.fillRect(mid - (i + 1) * bw + (bw - w), y, w, h);
    }
  }

  function start() {
    $('#w-media').addEventListener('click', (e) => {
      const action = e.target.closest('[data-media]')?.dataset.media;
      if (!action) return;
      HUD.send({ t: 'media', action });
      if (action === 'playpause') { state.playing = !state.playing; renderMeta(); } // optimistic
    });

    if (HUD.inWallpaperEngine()) {
      window.wallpaperRegisterMediaPropertiesListener((e) => {
        state.title = e.title || ''; state.artist = e.artist || e.albumArtist || ''; renderMeta();
      });
      window.wallpaperRegisterMediaThumbnailListener((e) => { $('#media-art').src = e.thumbnail || ''; });
      window.wallpaperRegisterMediaPlaybackListener((e) => {
        const MI = window.wallpaperMediaIntegration || {};
        state.playing = e.state === (MI.PLAYBACK_PLAYING ?? 1);
        if (e.state === (MI.PLAYBACK_STOPPED ?? 0)) { state.title = ''; state.artist = ''; }
        state.at = performance.now();
        renderMeta();
      });
      window.wallpaperRegisterMediaTimelineListener((e) => {
        state.position = e.position || 0; state.duration = e.duration || 0; state.at = performance.now();
        renderProgress();
      });
    }
    new ResizeObserver(fit).observe($('#w-media'));
    renderMeta();
    setInterval(renderProgress, 500);
    requestAnimationFrame(drawViz);
  }
  return { start };
})();
