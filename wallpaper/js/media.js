/*
 * Now playing. Track info comes from Wallpaper Engine's media integration
 * (Windows media session — Spotify, browsers, etc.). Buttons send media keys
 * through the companion, since WE's API is read-only.
 */
HUD.media = (function () {
  const { $ } = HUD;
  const state = { title: '', artist: '', playing: false, position: 0, duration: 0, at: 0 };

  const fmt = (s) => { s = Math.max(0, Math.floor(s)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };

  function renderMeta() {
    const idle = !state.title;
    $('#w-media').classList.toggle('idle', idle);
    $('#media-title').textContent = state.title || 'Nothing playing';
    $('#media-artist').textContent = state.artist || (HUD.inWallpaperEngine() ? '' : 'Track info appears inside Wallpaper Engine');
    $('#media-pp').innerHTML = state.playing ? '&#x23F8;' : '&#x25B6;';
  }

  function renderProgress() {
    let pos = state.position;
    if (state.playing && state.at) pos += (performance.now() - state.at) / 1000;
    if (state.duration) pos = Math.min(pos, state.duration);
    $('#media-fill').style.width = state.duration ? `${(pos / state.duration) * 100}%` : '0';
    $('#media-pos').textContent = state.duration ? fmt(pos) : '';
    $('#media-dur').textContent = state.duration ? fmt(state.duration) : '';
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
      window.wallpaperRegisterMediaThumbnailListener((e) => {
        $('#media-art').src = e.thumbnail || '';
        $('#media-art-bg').style.backgroundImage = e.thumbnail ? `url("${e.thumbnail}")` : '';
      });
      window.wallpaperRegisterMediaPlaybackListener((e) => {
        const MI = window.wallpaperMediaIntegration || {};
        state.playing = e.state === (MI.PLAYBACK_PLAYING ?? 1);
        if (e.state === (MI.PLAYBACK_STOPPED ?? 0)) { state.title = ''; state.artist = ''; $('#media-art').src = ''; $('#media-art-bg').style.backgroundImage = ''; }
        state.at = performance.now();
        renderMeta();
      });
      window.wallpaperRegisterMediaTimelineListener((e) => {
        state.position = e.position || 0; state.duration = e.duration || 0; state.at = performance.now();
        renderProgress();
      });
    }
    renderMeta();
    setInterval(renderProgress, 500);
  }
  return { start };
})();
