/*
 * Background shuffle (issue #8): with a background folder set, the page shows a random picture
 * from it behind the glass panels and changes to another random one every
 * background_shuffle_minutes, with a 1.5 s crossfade (none under prefers-reduced-motion, see
 * hud.css). The theme scene stays off while a folder is set (themeOn below).
 *
 * The companion lists the folder (/backgrounds/list) and serves one picture at a time
 * (/backgrounds/image?name=); it reads the folder from the saved settings itself, so the page
 * only ever names a file. The token goes in a request header (HUD.companionFetch), never in a
 * url, so each picture is fetched and shown through an object url that is revoked when the
 * image is cleared or takes another picture. Two stacked <img> elements do the work: the front
 * one shows, the back one holds the single preloaded next picture, and they swap on each change, so memory stays at
 * two pictures however long it runs. Shuffling pauses while the page is hidden (desktop mode
 * hides the view while a window covers the monitor, the session is locked or the display is off).
 *
 * In desktop mode the companion's config.json backgrounds.folder is the setting's default (a
 * folder typed in the settings panel wins). Tests: companion/tools/backgrounds-page.test.mjs,
 * companion/test/backgrounds.test.mjs
 */
HUD.backgrounds = (function () {
  const FADE_MS = 1500;
  const DEFAULT_MINUTES = 15;

  /**
   * Tells whether a background folder is set (whitespace is none).
   *
   * @param {{background_folder?: unknown}} p - the effective props (HUD.props)
   * @returns {boolean} true when the folder shuffle owns the background
   * @example
   * HUD.backgrounds.hasFolder({ background_folder: 'C:/walls' }); // true
   */
  function hasFolder(p) {
    return !!String(p.background_folder ?? '').trim();
  }

  /**
   * Tells whether the theme scene paints: it is on and no background folder is set.
   *
   * @param {{use_theme?: unknown, background_folder?: unknown}} p - the effective props (HUD.props)
   * @returns {boolean} true when the scene should paint
   * @example
   * HUD.backgrounds.themeOn({ use_theme: true, background_folder: 'C:/walls' }); // false
   */
  function themeOn(p) {
    return p.use_theme !== false && !hasFolder(p);
  }

  /**
   * Gives every picture weight 1: none hidden, none favoured.
   *
   * @returns {number} 1
   */
  const EVEN = () => 1;

  /**
   * Picks a random picture that is not the one on screen, while there is another. A weight of 0
   * takes a picture out (hidden); a higher weight makes it come more often (a favourite).
   *
   * @param {string[]} list - picture names
   * @param {string|null} current - the name on screen, or null
   * @param {() => number} [random] - a number in [0, 1); Math.random by default
   * @param {(name: string) => number} [weight] - a picture's weight, 0 or more; 1 each by default
   * @returns {string|null} a name; the only eligible name when there is one; null when none is eligible
   * @example
   * HUD.backgrounds.pickNext(['a.jpg', 'b.jpg'], 'a.jpg'); // 'b.jpg'
   */
  function pickNext(list, current, random = Math.random, weight = EVEN) {
    const eligible = list.filter((n) => weight(n) > 0);
    if (!eligible.length) return null;
    const pool = eligible.length > 1 ? eligible.filter((n) => n !== current) : eligible;
    const total = pool.reduce((s, n) => s + weight(n), 0);
    let r = random() * total;
    for (const n of pool) { r -= weight(n); if (r < 0) return n; }
    return pool[pool.length - 1];
  }

  // a region whose mean brightness (0..1, after the dim setting) is above this counts as bright:
  // the glass of the widget over it darkens and its text gets a stronger shadow (hud.css .win.bg-bright)
  const BRIGHT = 0.45;
  const FAVORITE_WEIGHT = 3; // a favourite comes about three times as often as another picture
  const HISTORY = 50; // pictures kept for previous

  /**
   * Gives the part of a picture that object-fit: cover shows on a screen (centred).
   *
   * @param {number} iw - picture width in px
   * @param {number} ih - picture height in px
   * @param {number} vw - screen width in css px
   * @param {number} vh - screen height in css px
   * @returns {{sx: number, sy: number, sw: number, sh: number}|null} the source rect in picture px; null without sizes
   * @example
   * HUD.backgrounds.coverCrop(4000, 1000, 1600, 900); // { sx: 1111.1, sy: 0, sw: 1777.8, sh: 1000 }
   */
  function coverCrop(iw, ih, vw, vh) {
    if (!(iw > 0 && ih > 0 && vw > 0 && vh > 0)) return null;
    const scale = Math.max(vw / iw, vh / ih);
    const sw = vw / scale, sh = vh / scale;
    return { sx: (iw - sw) / 2, sy: (ih - sh) / 2, sw, sh };
  }

  /**
   * Gives the mean brightness of the grid cells under a screen rect. The grid is the picture as
   * it shows on screen, drawn small (one cell per few dozen css px).
   *
   * @param {{data: ArrayLike<number>, w: number, h: number}|null} grid - rgba bytes and the grid size
   * @param {{x: number, y: number, w: number, h: number}} rect - the region in css px
   * @param {{w: number, h: number}} view - the screen in css px
   * @returns {number|null} 0 (black) to 1 (white); null without a grid or for a rect off screen
   * @example
   * HUD.backgrounds.regionLuma(grid, el.getBoundingClientRect(), { w: innerWidth, h: innerHeight });
   */
  function regionLuma(grid, rect, view) {
    if (!grid || !(view.w > 0 && view.h > 0)) return null;
    const x0 = Math.max(0, Math.floor((rect.x / view.w) * grid.w)), x1 = Math.min(grid.w, Math.ceil(((rect.x + rect.w) / view.w) * grid.w));
    const y0 = Math.max(0, Math.floor((rect.y / view.h) * grid.h)), y1 = Math.min(grid.h, Math.ceil(((rect.y + rect.h) / view.h) * grid.h));
    if (x1 <= x0 || y1 <= y0) return null;
    const px = [];
    for (let y = y0; y < y1; y++) for (let i = (y * grid.w + x0) * 4; i < (y * grid.w + x1) * 4; i++) px.push(grid.data[i]);
    return lumaOf(px);
  }

  /**
   * Gives the mean brightness of rgba pixels (Rec. 709 weights on the stored values).
   *
   * @param {ArrayLike<number>} data - rgba bytes, as getImageData returns them
   * @returns {number|null} 0 (black) to 1 (white); null without pixels
   * @example
   * HUD.backgrounds.lumaOf([255, 255, 255, 255]); // 1
   */
  function lumaOf(data) {
    const n = Math.floor(data.length / 4);
    if (!n) return null;
    let sum = 0;
    // integer weights (x 10000) keep white at exactly 1
    for (let i = 0; i < n * 4; i += 4) sum += 2126 * data[i] + 7152 * data[i + 1] + 722 * data[i + 2];
    return sum / (n * 255 * 10000);
  }

  /**
   * Tells whether a picture reads as bright once the dim layer is over it.
   *
   * @param {number|null} luma - lumaOf the picture; null when unknown
   * @param {unknown} dimPct - background_dim (0..90 %)
   * @returns {boolean} true when the glass should darken
   * @example
   * HUD.backgrounds.isBright(0.8, 60); // false
   */
  function isBright(luma, dimPct) {
    if (typeof luma !== 'number') return false;
    return luma * (1 - (Number(dimPct) || 0) / 100) > BRIGHT;
  }

  /**
   * Converts the minutes setting to milliseconds: at least 1 minute, 15 for anything not a number.
   *
   * @param {unknown} minutes - background_shuffle_minutes
   * @returns {number} the interval in ms
   */
  function intervalMs(minutes) {
    const n = typeof minutes === 'number' || (typeof minutes === 'string' && minutes.trim()) ? Number(minutes) : NaN;
    return (Number.isFinite(n) ? Math.max(1, n) : DEFAULT_MINUTES) * 60000;
  }

  /**
   * @typedef {{folder: string, current: string|null, held: boolean, count: number, canPrev: boolean}} ShuffleState
   */

  /**
   * Creates the shuffle timer and pick logic, independent of the DOM.
   *
   * @param {{now: () => number, setTimeout: (fn: () => void, ms: number) => unknown, clearTimeout: (id: unknown) => void,
   *   random: () => number, list: () => Promise<string[]>, show: (name: string) => Promise<boolean>,
   *   preload: (name: string) => void, clear: () => void, weight?: (name: string) => number, changed?: () => void}} env -
   *   clock, randomness, and the page actions: list the folder, show a picture (false when it fails
   *   to load), preload the next one, clear the background; weight: 0 hides a picture, more than 1
   *   favours it (1 each when left out); changed: told after the picture, the hold or the list changed
   * @returns {{setConfig: (c: {folder: unknown, minutes: unknown}) => void, pause: () => void, resume: () => void,
   *   next: () => void, prev: () => void, show: (name: string) => void, hold: (on: boolean) => void, state: () => ShuffleState}}
   *   setConfig applies the folder and interval settings; pause/resume follow the page's visibility;
   *   next changes the picture now; prev goes back one picture; show puts a listed picture on screen;
   *   hold stops the timer until released (the widget's pause); state reports what is on screen
   * @example
   * const s = HUD.backgrounds.createShuffler(env);
   * s.setConfig({ folder: 'C:/walls', minutes: 15 });
   */
  function createShuffler(env) {
    const weight = typeof env.weight === 'function' ? env.weight : EVEN;
    /**
     * Tells the page that what the widget shows may have changed.
     *
     * @returns {void}
     */
    const changed = () => { if (typeof env.changed === 'function') env.changed(); };
    let folder = '', interval = DEFAULT_MINUTES * 60000;
    let list = [], current = null, next = null, history = [];
    let timer = null, dueAt = 0, remaining = null, paused = false, held = false, gen = 0;
    let running = false, queued = null; // one step at a time; the newest request waits for it

    /**
     * Stops the pending change, if any.
     *
     * @returns {void}
     */
    function stopTimer() {
      if (timer !== null) env.clearTimeout(timer);
      timer = null;
      remaining = null;
    }

    /**
     * Schedules the next change; while paused, only remembers how long is left.
     *
     * @param {number} ms - delay in ms
     * @returns {void}
     */
    function schedule(ms) {
      stopTimer();
      if (paused || held) { remaining = ms; return; }
      dueAt = env.now() + ms;
      timer = env.setTimeout(() => { timer = null; run(); }, ms);
    }

    /**
     * Holds the running timer, keeping how long is left (the page hid, or the widget paused).
     *
     * @returns {void}
     */
    function suspend() {
      if (timer === null) return;
      const left = Math.max(0, dueAt - env.now());
      stopTimer();
      remaining = left;
    }

    /**
     * Runs the rest of the held interval once neither the page nor the widget holds it.
     *
     * @returns {void}
     */
    function unsuspend() {
      if (!paused && !held && remaining !== null) schedule(remaining);
    }

    /**
     * Lists the folder again; a failure keeps the last list.
     *
     * @param {number} g - the generation that asked (a newer folder wins)
     * @returns {Promise<void>} resolves when done
     */
    async function refresh(g) {
      try {
        const l = await env.list();
        if (g === gen) list = Array.isArray(l) ? l : [];
      } catch { /* companion offline or folder missing: keep what was listed */ }
    }

    /**
     * Runs one step now, or after the step in flight (only the newest waiting request is kept).
     *
     * @param {string} [forced] - a picture to show instead of a random one (previous, undo)
     * @returns {Promise<void>} resolves when this step and any queued one are done
     */
    async function run(forced) {
      if (running) { queued = { forced }; return; }
      running = true;
      try { await step(gen, forced); } finally { running = false; }
      if (queued) { const q = queued; queued = null; await run(q.forced); }
    }

    /**
     * Shows the given, the preloaded or a random picture, preloads the one after it and
     * schedules the next change.
     *
     * @param {number} g - the generation this step belongs to
     * @param {string} [forced] - a picture to show first; a random one when it fails
     * @returns {Promise<void>} resolves when done
     */
    async function step(g, forced) {
      if (!folder) return;
      let fresh = false;
      if (!list.length) { await refresh(g); fresh = true; if (g !== gen) return; changed(); }
      let cand = forced || (next && list.includes(next) && weight(next) > 0 ? next : pickNext(list, current, env.random, weight));
      next = null;
      while (cand) {
        const ok = await env.show(cand);
        if (g !== gen) return;
        if (ok) { current = cand; history = [...history, cand].slice(-HISTORY); break; }
        list = list.filter((n) => n !== cand);
        cand = pickNext(list, current, env.random, weight);
      }
      changed();
      // listed again after each change, so pictures added to the folder join the shuffle
      if (!fresh) { await refresh(g); if (g !== gen) return; changed(); }
      preloadNext();
      schedule(interval);
    }

    /**
     * Picks and preloads the picture after the one on screen.
     *
     * @returns {void}
     */
    function preloadNext() {
      next = pickNext(list, current, env.random, weight);
      if (next === current) next = null;
      if (next) env.preload(next);
    }

    /**
     * Applies the folder and interval settings; a new folder starts over, a new interval counts from now.
     *
     * @param {{folder: unknown, minutes: unknown}} c - background_folder and background_shuffle_minutes
     * @returns {void}
     */
    function setConfig(c) {
      const f = String(c.folder ?? '').trim();
      const ms = intervalMs(c.minutes);
      if (f !== folder) {
        folder = f;
        interval = ms;
        gen++;
        stopTimer();
        list = []; current = null; next = null; history = []; queued = null;
        if (!f) { env.clear(); changed(); return; }
        run();
        return;
      }
      if (ms === interval) return;
      interval = ms;
      if (timer !== null || remaining !== null) schedule(interval);
    }

    /**
     * Holds the timer while the page is hidden.
     *
     * @returns {void}
     */
    function pause() {
      if (paused) return;
      paused = true;
      suspend();
    }

    /**
     * Runs the rest of the held interval (unless the widget holds the shuffle too).
     *
     * @returns {void}
     */
    function resume() {
      if (!paused) return;
      paused = false;
      unsuspend();
    }

    /**
     * Holds the shuffle until released (the widget's pause button); a release starts a full interval.
     *
     * @param {boolean} on - true holds, false releases
     * @returns {void}
     */
    function hold(on) {
      if (held === !!on) return;
      held = !!on;
      if (held) suspend();
      else if (remaining !== null) { remaining = interval; unsuspend(); }
      changed();
    }

    /**
     * Changes the picture now.
     *
     * @returns {void}
     */
    function nextNow() {
      if (!folder) return;
      stopTimer();
      run();
    }

    /**
     * Goes back to the picture shown before the one on screen.
     *
     * @returns {void}
     */
    function prev() {
      if (!folder || history.length < 2) return;
      history = history.slice(0, -1);
      const back = history[history.length - 1];
      history = history.slice(0, -1); // shown again, it is pushed back on
      stopTimer();
      run(back);
    }

    /**
     * Puts a listed picture on screen now (Undo after hiding it).
     *
     * @param {string} name - the picture
     * @returns {void}
     */
    function showNow(name) {
      if (!folder || !list.includes(name)) return;
      stopTimer();
      run(name);
    }

    /**
     * Reports what the widget shows: folder, picture on screen, hold, eligible count, previous possible.
     *
     * @returns {ShuffleState} the state
     */
    function state() {
      return { folder, current, held, count: list.filter((n) => weight(n) > 0).length, canPrev: history.length > 1 };
    }

    return { setConfig, pause, resume, hold, next: nextNow, prev, show: showNow, state };
  }

  // ---------------------------------------------------------------- favourites, hidden, pause (#12)
  // kept in the companion store under `wallpaper` ({ favorites, hidden: file name -> true, paused }),
  // keyed by file name only, so a picture keeps its mark when the folder moves
  let marks = { favorites: {}, hidden: {}, paused: false };
  /** @type {Array<() => void>} */
  const listeners = [];
  let folderErr = null;
  let shuffler = null;

  /**
   * Cleans a stored wallpaper record: only names set to true survive, paused is a boolean.
   *
   * @param {unknown} v - the store value
   * @returns {{favorites: Record<string, true>, hidden: Record<string, true>, paused: boolean}} the record
   * @example
   * HUD.backgrounds.cleanMarks({ hidden: { 'a.jpg': true, b: 'yes' } }); // { favorites: {}, hidden: { 'a.jpg': true }, paused: false }
   */
  function cleanMarks(v) {
    const o = v && typeof v === 'object' ? v : {};
    /**
     * Keeps the entries of one name map whose value is true.
     *
     * @param {unknown} m - the stored map
     * @returns {Record<string, true>} the clean map
     */
    const names = (m) => Object.fromEntries(Object.entries(m && typeof m === 'object' ? m : {}).filter(([, x]) => x === true));
    return { favorites: names(o.favorites), hidden: names(o.hidden), paused: o.paused === true };
  }

  /**
   * Tells whether a picture is hidden from the rotation.
   *
   * @param {string} name - file name
   * @returns {boolean} true when hidden
   */
  const isHidden = (name) => Object.hasOwn(marks.hidden, name);

  /**
   * Tells whether a picture is a favourite.
   *
   * @param {string} name - file name
   * @returns {boolean} true when a favourite
   */
  const isFavorite = (name) => Object.hasOwn(marks.favorites, name);

  /**
   * Weighs a picture for the shuffle: 0 when hidden, more for a favourite, else 1.
   *
   * @param {string} name - file name
   * @returns {number} the weight
   */
  const weightOf = (name) => (isHidden(name) ? 0 : isFavorite(name) ? FAVORITE_WEIGHT : 1);

  /**
   * Tells every listener (the wallpaper widget, the settings rows) that something changed.
   *
   * @returns {void}
   */
  function notify() {
    for (const fn of listeners) { try { fn(); } catch (e) { console.error(e); } }
  }

  /**
   * Adds a listener for changes of the picture, the hold, the marks or the folder error.
   *
   * @param {() => void} fn - called after each change
   * @returns {void}
   * @example
   * HUD.backgrounds.onChange(render);
   */
  function onChange(fn) { listeners.push(fn); }

  /**
   * Saves the marks to the companion store and tells the listeners.
   *
   * @returns {void}
   */
  function saveMarks() {
    HUD.send({ t: 'store.set', key: 'wallpaper', value: marks });
    notify();
  }

  /**
   * Takes marks from the companion (state snapshot or another client's store write).
   *
   * @param {unknown} v - the stored record
   * @returns {void}
   */
  function applyMarks(v) {
    marks = cleanMarks(v);
    if (shuffler) shuffler.hold(marks.paused);
    notify();
  }

  /**
   * Returns a copy of a name map with one name set or removed.
   *
   * @param {Record<string, true>} m - the map
   * @param {string} name - file name
   * @param {boolean} on - true sets, false removes
   * @returns {Record<string, true>} the new map
   */
  function withName(m, name, on) {
    const next = { ...m };
    if (on) next[name] = true; else delete next[name];
    return next;
  }

  /**
   * Marks a picture as a favourite (shown about three times as often), or unmarks it.
   *
   * @param {string} name - file name
   * @param {boolean} on - true marks, false unmarks
   * @returns {void}
   * @example
   * HUD.backgrounds.setFavorite('beach.jpg', true);
   */
  function setFavorite(name, on) {
    if (typeof name !== 'string' || !name || isFavorite(name) === !!on) return;
    marks = { ...marks, favorites: withName(marks.favorites, name, !!on) };
    saveMarks();
  }

  /**
   * Hides a picture from the rotation, or puts it back. Hiding the picture on screen does not
   * change it; the caller moves on (HUD.backgrounds.next).
   *
   * @param {string} name - file name
   * @param {boolean} on - true hides, false puts back
   * @returns {void}
   * @example
   * HUD.backgrounds.setHidden('city.png', true);
   */
  function setHidden(name, on) {
    if (typeof name !== 'string' || !name || isHidden(name) === !!on) return;
    marks = { ...marks, hidden: withName(marks.hidden, name, !!on) };
    saveMarks();
  }

  /**
   * Holds the shuffle (the widget's pause) or releases it; saved, so a reload keeps it.
   *
   * @param {boolean} [on] - true holds, false releases; toggles when left out
   * @returns {void}
   * @example
   * HUD.backgrounds.hold(); // pause or resume
   */
  function hold(on) {
    const v = on === undefined ? !marks.paused : !!on;
    if (v === marks.paused) return;
    marks = { ...marks, paused: v };
    if (shuffler) shuffler.hold(v);
    saveMarks();
  }

  /**
   * Records why the folder cannot be shuffled (the companion's own words), or clears it.
   *
   * @param {string|null} text - the reason; null clears it
   * @returns {void}
   */
  function setFolderError(text) {
    if (folderErr === text) return;
    folderErr = text;
    notify();
  }

  /**
   * In desktop mode, takes the companion's backgrounds.folder (config.json) as the setting's
   * default; everywhere, takes the widget's marks from the store.
   *
   * @returns {void}
   * @example
   * HUD.backgrounds.listen(); // before HUD.connect()
   */
  function listen() {
    HUD.on('state', onState);
    HUD.on('store', /** @param {{key: string, value: unknown}} m - another client's store write @returns {void} */ (m) => { if (m.key === 'wallpaper') applyMarks(m.value); });
  }

  /**
   * Takes backgroundsFolder from the companion's state snapshot as the default (desktop mode
   * only) and the wallpaper marks when the companion has them.
   *
   * @param {{backgroundsFolder?: unknown, wallpaper?: unknown}} m - the state message
   * @returns {void}
   */
  function onState(m) {
    if (HUD.host === 'desktop' && typeof m.backgroundsFolder === 'string') HUD.settings.setBase('background_folder', m.backgroundsFolder.trim());
    if (m.wallpaper !== undefined) applyMarks(m.wallpaper);
  }

  const GRID_W = 64; // the picture is measured as a 64-cell-wide grid at the screen's shape

  /**
   * Binds the shuffle to #bg-shuffle, the settings and the page's visibility, and keeps each
   * widget's bright mark in step with the region of the picture behind it.
   *
   * @returns {void}
   * @example
   * HUD.backgrounds.start(); // called once by main.js, outside still mode
   */
  function start() {
    listen();
    const box = document.getElementById('bg-shuffle');
    const imgs = [...box.querySelectorAll('img')];
    let front = 0;
    let preloading = null; // { name, ok: Promise<boolean> } for the back image
    let grid = null; // the picture on screen at the screen's shape, small (regionLuma); null when unknown or none
    let shown = null; // the image element in front
    const root = document.documentElement;
    const hudEl = document.getElementById('hud');

    /**
     * Draws a loaded picture small, cropped the way object-fit: cover shows it on this screen.
     *
     * @param {HTMLImageElement} img - a decoded image
     * @returns {{data: Uint8ClampedArray, w: number, h: number}|null} the grid; null when the
     *   canvas may not be read (another origin) or the sizes are unknown
     */
    const measure = (img) => {
      try {
        const crop = coverCrop(img.naturalWidth, img.naturalHeight, innerWidth, innerHeight);
        if (!crop) return null;
        const c = document.createElement('canvas');
        c.width = GRID_W; c.height = Math.max(1, Math.round((GRID_W * innerHeight) / innerWidth));
        const g = c.getContext('2d', { willReadFrequently: true });
        g.drawImage(img, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, c.width, c.height);
        return { data: g.getImageData(0, 0, c.width, c.height).data, w: c.width, h: c.height };
      } catch { return null; }
    };
    /**
     * Marks each widget bg-bright while the region of the picture behind it reads as bright.
     *
     * @param {boolean} on - whether a picture shows
     * @returns {void}
     */
    const toneWidgets = (on) => {
      const view = { w: innerWidth, h: innerHeight };
      for (const el of document.querySelectorAll('.win[data-win]')) {
        const r = el.getBoundingClientRect();
        const l = on && r.width > 0 ? regionLuma(grid, { x: r.left, y: r.top, w: r.width, h: r.height }, view) : null;
        el.classList.toggle('bg-bright', on && isBright(l, HUD.props.background_dim));
      }
    };
    /**
     * Marks the page bg-photo while a picture shows, and each widget over a bright region bg-bright.
     *
     * @param {boolean} on - whether a picture shows
     * @returns {void}
     */
    const tone = (on) => {
      root.classList.toggle('bg-photo', on);
      toneWidgets(on);
    };

    // a widget that moves, resizes, hides, shows or minimizes is measured again. only a window's
    // own rect and show classes count: the clock rewrites its style every frame (--ca)
    const sigs = new WeakMap();
    let retone = null;
    /**
     * Describes what of a window decides the region behind it.
     *
     * @param {HTMLElement} el - a .win
     * @returns {string} rect and show state
     */
    const sig = (el) => [el.style.left, el.style.top, el.style.width, el.style.height, ...['hidden', 'minimized', 'idle', 'collapsed'].map((c) => el.classList.contains(c))].join('|');
    if (hudEl && typeof MutationObserver === 'function') {
      new MutationObserver(/** @param {MutationRecord[]} records - the changes @returns {void} */ (records) => {
        let moved = false;
        for (const r of records) {
          const el = r.target;
          if (!(el instanceof HTMLElement) || el.parentElement !== hudEl || !el.matches('.win[data-win]')) continue;
          const s = sig(el);
          if (sigs.get(el) !== s) { sigs.set(el, s); moved = true; }
        }
        if (!moved) return;
        clearTimeout(retone);
        retone = setTimeout(() => { if (box.classList.contains('on')) toneWidgets(true); }, 120);
      }).observe(hudEl, { subtree: true, attributes: true, attributeFilter: ['style', 'class'] });
    }
    addEventListener('resize', /** @returns {void} the crop changes with the screen's shape */ () => {
      if (!shown || !box.classList.contains('on')) return;
      grid = measure(shown);
      tone(true);
    });

    // the newest load per image element; an older one that finishes later leaves the element alone
    const loads = new WeakMap();
    /**
     * Empties an image element and revokes the object url it showed.
     *
     * @param {HTMLImageElement} img - the element
     * @returns {void}
     */
    const release = (img) => {
      const old = img.getAttribute('src');
      img.removeAttribute('src');
      delete img.dataset.name;
      if (old && old.startsWith('blob:')) URL.revokeObjectURL(old);
    };
    /**
     * Fetches a picture with the token header, shows it in an image element through an object
     * url and waits until it can be drawn; the url it replaces is revoked.
     *
     * @param {HTMLImageElement} img - the element
     * @param {string} name - picture name
     * @returns {Promise<boolean>} false when it fails to fetch, load or decode, or when a later
     *   load into the same element started first
     * @remarks only the newest load per element may set its picture, as a second src would
     *   before: a slower, older fetch answers false instead of replacing the newer picture
     */
    const load = async (img, name) => {
      const seq = (loads.get(img) || 0) + 1;
      loads.set(img, seq);
      let blob;
      try {
        const r = await HUD.companionFetch('/backgrounds/image', { name }, { cache: 'no-store' });
        if (!r.ok) return false;
        blob = await r.blob();
      } catch { return false; }
      if (loads.get(img) !== seq) return false;
      release(img);
      img.src = URL.createObjectURL(blob);
      img.dataset.name = name;
      return img.decode().then(() => true, () => false);
    };
    /**
     * Gives the crossfade length: none under prefers-reduced-motion.
     *
     * @returns {number} ms
     */
    const fadeMs = () => (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : FADE_MS);

    shuffler = createShuffler({
      /**
       * Reads the page clock.
       *
       * @returns {number} ms since page load
       */
      now: () => performance.now(),
      /**
       * Starts a page timer.
       *
       * @param {() => void} fn - callback
       * @param {number} ms - delay
       * @returns {number} the timer id
       */
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      /**
       * Cancels a page timer.
       *
       * @param {number} id - the timer id
       * @returns {void}
       */
      clearTimeout: (id) => clearTimeout(id),
      random: Math.random,
      weight: weightOf,
      changed: notify,
      /**
       * Asks the companion for the folder's picture names; a refusal or an empty folder becomes
       * the folder error the settings rows and the widget show.
       *
       * @returns {Promise<string[]>} the names
       * @throws {Error} when the companion refuses (no folder, missing folder) or is offline
       */
      async list() {
        const r = await HUD.companionFetch('/backgrounds/list', {}, { cache: 'no-store' });
        const j = await r.json().catch(() => ({}));
        if (!r.ok) {
          const reason = typeof j.error === 'string' && j.error ? j.error : `the companion answered ${r.status}`;
          console.warn(`backgrounds: ${reason}`);
          setFolderError(reason);
          throw new Error(reason);
        }
        const images = Array.isArray(j.images) ? j.images.filter((n) => typeof n === 'string') : [];
        setFolderError(images.length ? null : 'no pictures in that folder: it needs .jpg, .jpeg, .png or .webp files');
        return images;
      },
      /**
       * Loads the next picture into the back image.
       *
       * @param {string} name - picture name
       * @returns {void}
       */
      preload(name) {
        preloading = { name, ok: load(imgs[1 - front], name) };
      },
      /**
       * Crossfades to a picture: the preloaded one when it matches, else loads it first.
       *
       * @param {string} name - picture name
       * @returns {Promise<boolean>} false when the picture failed to load; resolves after the fade
       */
      async show(name) {
        const back = imgs[1 - front];
        const ok = await (preloading && preloading.name === name ? preloading.ok : load(back, name));
        preloading = null;
        if (!ok) return false;
        back.classList.add('front');
        imgs[front].classList.remove('front');
        front = 1 - front;
        box.classList.add('on');
        shown = back;
        grid = measure(back);
        tone(true);
        // the old picture stays in the back image until the fade ends; only then may a preload replace it
        await new Promise((r) => setTimeout(r, fadeMs()));
        return true;
      },
      /**
       * Removes both pictures and hides the shuffle layer.
       *
       * @returns {void}
       */
      clear() {
        preloading = null;
        box.classList.remove('on');
        for (const img of imgs) { img.classList.remove('front'); loads.set(img, (loads.get(img) || 0) + 1); release(img); }
        grid = null;
        shown = null;
        tone(false);
      },
    });
    shuffler.hold(marks.paused);

    // the minutes slider fires on every step and a typed folder must reach the companion's store
    // before the list is asked for, so settings apply after a short quiet spell
    let debounce = null;
    HUD.onProps(onProps);
    document.addEventListener('visibilitychange', onVisibility);
    if (document.hidden) shuffler.pause();

    /**
     * Applies the folder and interval settings after 300 ms without another change.
     *
     * @param {object} p - the effective props (HUD.props)
     * @returns {void}
     */
    function onProps(p) {
      if (box.classList.contains('on')) tone(true); // the dim setting moves the bright line
      clearTimeout(debounce);
      debounce = setTimeout(() => {
        if (!hasFolder(p)) setFolderError(null);
        shuffler.setConfig({ folder: p.background_folder, minutes: p.background_shuffle_minutes });
      }, 300);
    }

    /**
     * Pauses the shuffle while the page is hidden (desktop-host pause) and resumes it after.
     *
     * @returns {void}
     */
    function onVisibility() {
      if (document.hidden) shuffler.pause(); else shuffler.resume();
    }
  }

  /**
   * Changes the background picture now (no-op without a folder or before start).
   *
   * @returns {void}
   * @example
   * HUD.backgrounds.next();
   */
  function next() { if (shuffler) shuffler.next(); }

  /**
   * Goes back to the picture shown before (no-op without one).
   *
   * @returns {void}
   * @example
   * HUD.backgrounds.prev();
   */
  function prev() { if (shuffler) shuffler.prev(); }

  /**
   * Puts a listed picture on screen now.
   *
   * @param {string} name - file name
   * @returns {void}
   * @example
   * HUD.backgrounds.show('beach.jpg');
   */
  function show(name) { if (shuffler) shuffler.show(name); }

  /**
   * Names the picture on screen.
   *
   * @returns {string|null} its file name; null without one
   * @example
   * HUD.backgrounds.current(); // 'beach.jpg'
   */
  function current() { return shuffler ? shuffler.state().current : null; }

  /**
   * Counts the pictures in the rotation (listed and not hidden).
   *
   * @returns {number} the count; 0 before the folder is listed
   */
  function count() { return shuffler ? shuffler.state().count : 0; }

  /**
   * Tells whether the widget holds the shuffle.
   *
   * @returns {boolean} true while paused
   */
  function isHeld() { return marks.paused; }

  /**
   * Tells whether there is a picture to go back to.
   *
   * @returns {boolean} true when prev() would change the picture
   */
  function canPrev() { return shuffler ? shuffler.state().canPrev : false; }

  /**
   * Gives why the folder cannot be shuffled, in the companion's words.
   *
   * @returns {string|null} the reason; null when the folder is fine or not set
   * @example
   * HUD.backgrounds.folderError(); // 'the background folder does not exist or is not a folder: ...'
   */
  function folderError() { return folderErr; }

  /**
   * Gives a copy of the saved marks.
   *
   * @returns {{favorites: Record<string, true>, hidden: Record<string, true>, paused: boolean}} the marks
   * @example
   * Object.keys(HUD.backgrounds.marks().hidden).length; // how many pictures are hidden
   */
  function marksCopy() { return { favorites: { ...marks.favorites }, hidden: { ...marks.hidden }, paused: marks.paused }; }

  return {
    start, listen, next, prev, show, hold, isHeld, current, count, canPrev, folderError, onChange, marks: marksCopy,
    isFavorite, setFavorite, isHidden, setHidden, cleanMarks,
    hasFolder, themeOn, pickNext, createShuffler, lumaOf, isBright, coverCrop, regionLuma, FADE_MS,
  };
})();
