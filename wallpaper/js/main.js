(function () {
  const { $, onProps } = HUD;
  const root = document.documentElement;

  const WIDGETS = { show_clock: 'w-clock', show_calendar: 'w-calendar', show_media: 'w-media', show_todo: 'w-todo', show_notifications: 'w-notifications', show_terminal: 'w-terminal' };

  function fileUrl(v) { return v ? 'file:///' + String(v).replace(/^file:\/+/, '') : ''; }

  function applyProps(p) {
    const rgb = String(p.schemecolor || '0.49 0.64 1').split(' ').map((c) => Math.round(Number(c) * 255));
    root.style.setProperty('--accent', `rgb(${rgb.join(' ')})`);
    root.style.setProperty('--accent-rgb', rgb.join(' '));
    root.style.setProperty('--panel-alpha', String(Number(p.panel_opacity) / 100));
    root.style.setProperty('--scale', String(Number(p.ui_scale) / 100));
    root.style.setProperty('--side', `${Number(p.side_width) * Number(p.ui_scale) / 100}px`);
    root.style.setProperty('--gutter-left', `${Number(p.icon_gutter)}px`);
    root.style.setProperty('--gutter-bottom', `${Number(p.bottom_gutter)}px`);

    const img = $('#bg-image'), vid = $('#bg-video');
    const videoSrc = fileUrl(p.background_video), imageSrc = fileUrl(p.background_image);
    if (videoSrc) { if (vid.getAttribute('src') !== videoSrc) vid.src = videoSrc; vid.classList.add('on'); img.classList.remove('on'); }
    else { vid.removeAttribute('src'); vid.classList.remove('on'); }
    if (!videoSrc && imageSrc) { img.src = imageSrc; img.classList.add('on'); } else if (!videoSrc) img.classList.remove('on');
    const blur = Number(p.background_blur);
    img.style.filter = vid.style.filter = blur ? `blur(${blur}px)` : '';
    img.style.transform = vid.style.transform = blur ? 'scale(1.05)' : '';
    $('#bg-dim').style.background = `rgb(0 0 0 / ${Number(p.background_dim) / 100})`;

    for (const [prop, id] of Object.entries(WIDGETS)) $('#' + id).classList.toggle('hidden', p[prop] === false);
    const hud = $('#hud');
    const colEmpty = (sel) => [...document.querySelectorAll(`${sel} > .widget`)].every((w) => w.classList.contains('hidden'));
    hud.classList.toggle('no-left', colEmpty('.col-left'));
    hud.classList.toggle('no-right', colEmpty('.col-right'));
    hud.classList.toggle('no-center', colEmpty('.col-center'));
    requestAnimationFrame(() => HUD.terminal.fitAll());
  }

  onProps(applyProps);
  HUD.clock.start();
  HUD.calendar.start();
  HUD.media.start();
  HUD.todo.start();
  HUD.notifications.start();
  HUD.terminal.start();
  HUD.connect();
})();
