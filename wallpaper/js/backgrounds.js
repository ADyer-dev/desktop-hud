/*
 * Background shuffle (issue #8): with a background folder set, the page shows a random picture
 * from it behind the glass panels and changes to another random one every
 * background_shuffle_minutes, with a 1.5 s crossfade (none under prefers-reduced-motion, see
 * hud.css). The theme scene stays off while a folder is set (themeOn below).
 *
 * The companion lists the folder (/backgrounds/list) and serves one picture at a time
 * (/backgrounds/image?name=); it reads the folder from the saved settings itself, so the page
 * only ever names a file. Two stacked <img> elements do the work: the front one shows, the back
 * one holds the single preloaded next picture, and they swap on each change, so memory stays at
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
   * Picks a random picture that is not the one on screen, while there is another.
   *
   * @param {string[]} list - picture names
   * @param {string|null} current - the name on screen, or null
   * @param {() => number} [random] - a number in [0, 1); Math.random by default
   * @returns {string|null} a name; the only name when the list has one; null for an empty list
   * @example
   * HUD.backgrounds.pickNext(['a.jpg', 'b.jpg'], 'a.jpg'); // 'b.jpg'
   */
  function pickNext(list, current, random = Math.random) {
    if (!list.length) return null;
    const pool = list.length > 1 ? list.filter((n) => n !== current) : list;
    if (!pool.length) return list[0];
    return pool[Math.min(pool.length - 1, Math.floor(random() * pool.length))];
  }

  // a picture whose mean brightness (0..1, after the dim setting) is above this counts as
  // bright: the glass darkens and frameless text gets a stronger shadow (hud.css html.bg-bright)
  const BRIGHT = 0.45;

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
   * Creates the shuffle timer and pick logic, independent of the DOM.
   *
   * @param {{now: () => number, setTimeout: (fn: () => void, ms: number) => unknown, clearTimeout: (id: unknown) => void,
   *   random: () => number, list: () => Promise<string[]>, show: (name: string) => Promise<boolean>,
   *   preload: (name: string) => void, clear: () => void}} env - clock, randomness, and the page actions:
   *   list the folder, show a picture (false when it fails to load), preload the next one, clear the background
   * @returns {{setConfig: (c: {folder: unknown, minutes: unknown}) => void, pause: () => void, resume: () => void, next: () => void}}
   *   setConfig applies the folder and interval settings; pause/resume follow the page's visibility;
   *   next changes the picture now
   * @example
   * const s = HUD.backgrounds.createShuffler(env);
   * s.setConfig({ folder: 'C:/walls', minutes: 15 });
   */
  function createShuffler(env) {
    let folder = '', interval = DEFAULT_MINUTES * 60000;
    let list = [], current = null, next = null;
    let timer = null, dueAt = 0, remaining = null, paused = false, gen = 0;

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
      if (paused) { remaining = ms; return; }
      dueAt = env.now() + ms;
      timer = env.setTimeout(() => { timer = null; step(gen); }, ms);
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
     * Shows the preloaded picture (or a random one), preloads the one after it and schedules the next change.
     *
     * @param {number} g - the generation this step belongs to
     * @returns {Promise<void>} resolves when done
     */
    async function step(g) {
      let fresh = false;
      if (!list.length) { await refresh(g); fresh = true; if (g !== gen) return; }
      let cand = next && list.includes(next) ? next : pickNext(list, current, env.random);
      next = null;
      while (cand) {
        const ok = await env.show(cand);
        if (g !== gen) return;
        if (ok) { current = cand; break; }
        list = list.filter((n) => n !== cand);
        cand = pickNext(list, current, env.random);
      }
      // listed again after each change, so pictures added to the folder join the shuffle
      if (!fresh) { await refresh(g); if (g !== gen) return; }
      next = pickNext(list, current, env.random);
      if (next === current) next = null;
      if (next) env.preload(next);
      schedule(interval);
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
        list = []; current = null; next = null;
        if (!f) { env.clear(); return; }
        step(gen);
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
      if (timer !== null) {
        const left = Math.max(0, dueAt - env.now());
        stopTimer();
        remaining = left;
      }
    }

    /**
     * Runs the rest of the held interval.
     *
     * @returns {void}
     */
    function resume() {
      if (!paused) return;
      paused = false;
      if (remaining !== null) schedule(remaining);
    }

    /**
     * Changes the picture now.
     *
     * @returns {void}
     */
    function nextNow() {
      if (!folder) return;
      stopTimer();
      step(gen);
    }

    return { setConfig, pause, resume, next: nextNow };
  }

  /**
   * In desktop mode, takes the companion's backgrounds.folder (config.json) as the setting's default.
   *
   * @returns {void}
   * @example
   * HUD.backgrounds.listen(); // before HUD.connect()
   */
  function listen() {
    HUD.on('state', onState);
  }

  /**
   * Takes backgroundsFolder from the companion's state snapshot as the default, in desktop mode only.
   *
   * @param {{backgroundsFolder?: unknown}} m - the state message
   * @returns {void}
   */
  function onState(m) {
    if (HUD.host === 'desktop' && typeof m.backgroundsFolder === 'string') HUD.settings.setBase('background_folder', m.backgroundsFolder.trim());
  }

  let shuffler = null;

  /**
   * Binds the shuffle to #bg-shuffle, the settings and the page's visibility.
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
    let luma = null; // brightness of the picture on screen, null when unknown or none
    const root = document.documentElement;

    /**
     * Measures a loaded picture's mean brightness from a tiny copy of it.
     *
     * @param {HTMLImageElement} img - a decoded image
     * @returns {number|null} lumaOf the picture; null when the canvas may not be read (another origin)
     */
    const measure = (img) => {
      try {
        const c = document.createElement('canvas');
        c.width = 32; c.height = 18;
        const g = c.getContext('2d', { willReadFrequently: true });
        g.drawImage(img, 0, 0, c.width, c.height);
        return lumaOf(g.getImageData(0, 0, c.width, c.height).data);
      } catch { return null; }
    };
    /**
     * Marks the page for the glass styles: bg-photo while a picture shows, bg-bright while it reads as bright.
     *
     * @param {boolean} on - whether a picture shows
     * @returns {void}
     */
    const tone = (on) => {
      root.classList.toggle('bg-photo', on);
      root.classList.toggle('bg-bright', on && isBright(luma, HUD.props.background_dim));
    };

    /**
     * Loads a picture into an image element and waits until it can be drawn.
     *
     * @param {HTMLImageElement} img - the element
     * @param {string} name - picture name
     * @returns {Promise<boolean>} false when it fails to load or decode
     */
    const load = (img, name) => {
      img.src = HUD.companionUrl('/backgrounds/image', { name });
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
      /**
       * Asks the companion for the folder's picture names.
       *
       * @returns {Promise<string[]>} the names
       * @throws {Error} when the companion refuses (no folder, missing folder) or is offline
       */
      async list() {
        const r = await fetch(HUD.companionUrl('/backgrounds/list'), { cache: 'no-store' });
        const j = await r.json().catch(() => ({}));
        if (!r.ok) { console.warn(`backgrounds: ${j.error || r.status}`); throw new Error(j.error || String(r.status)); }
        return Array.isArray(j.images) ? j.images.filter((n) => typeof n === 'string') : [];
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
        luma = measure(back);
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
        for (const img of imgs) { img.classList.remove('front'); img.removeAttribute('src'); }
        luma = null;
        tone(false);
      },
    });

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
      debounce = setTimeout(() => shuffler.setConfig({ folder: p.background_folder, minutes: p.background_shuffle_minutes }), 300);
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

  return { start, listen, next, hasFolder, themeOn, pickNext, createShuffler, lumaOf, isBright, FADE_MS };
})();
