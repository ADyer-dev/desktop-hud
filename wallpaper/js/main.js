(function () {
  const { $, onProps } = HUD;
  const root = document.documentElement;

  const WIDGETS = { show_clock: 'w-clock', show_calendar: 'w-calendar', show_media: 'w-media', show_todo: 'w-todo', show_notifications: 'w-notifications', show_terminal: 'w-terminal' };

  const fileUrl = (v) => (v ? 'file:///' + String(v).replace(/^file:\/+/, '') : '');

  function applyProps(p) {
    const rgb = String(p.schemecolor || '0.92 0.92 0.92').split(' ').map((c) => Math.round(Number(c) * 255));
    root.style.setProperty('--accent', `rgb(${rgb.join(' ')})`);
    root.style.setProperty('--accent-rgb', rgb.join(' '));
    root.style.setProperty('--panel-alpha', String(Number(p.panel_opacity) / 100));
    root.style.setProperty('--scale', String(Number(p.ui_scale) / 100));

    // Custom image/video background only when the theme is off.
    const themed = p.use_theme !== false;
    const img = $('#bg-image'), vid = $('#bg-video');
    const videoSrc = themed ? '' : fileUrl(p.background_video);
    const imageSrc = themed ? '' : fileUrl(p.background_image);
    if (videoSrc) { if (vid.getAttribute('src') !== videoSrc) vid.src = videoSrc; vid.classList.add('on'); }
    else { vid.removeAttribute('src'); vid.classList.remove('on'); }
    if (!videoSrc && imageSrc) { img.src = imageSrc; img.classList.add('on'); } else img.classList.remove('on');
    const blur = Number(p.background_blur);
    img.style.filter = vid.style.filter = blur ? `blur(${blur}px)` : '';
    img.style.transform = vid.style.transform = blur ? 'scale(1.05)' : '';
    $('#bg-dim').style.background = `rgb(0 0 0 / ${Number(p.background_dim) / 100})`;

    for (const [prop, id] of Object.entries(WIDGETS)) $('#' + id).classList.toggle('hidden', p[prop] === false);
    requestAnimationFrame(() => HUD.terminal.fitAll());
  }

  onProps(applyProps);
  HUD.scene.start();
  HUD.windows.start();
  HUD.clock.start();
  HUD.calendar.start();
  HUD.media.start();
  HUD.todo.start();
  HUD.notifications.start();
  HUD.terminal.start();
  HUD.connect();
})();
