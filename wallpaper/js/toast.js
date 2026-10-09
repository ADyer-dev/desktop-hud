/*
 * Shared toasts (issue #11): short messages in one area at the bottom centre of the screen.
 *
 *   HUD.toast('Clock hidden', { undo: () => HUD.settings.reset('show_clock') });
 *   HUD.toast('Could not save', { kind: 'error', reason: 'companion offline' });
 *
 * An info toast leaves after 5 s, one with an Undo after 8 s, an error after 9 s; pointing at a
 * toast or tabbing into it holds it. At most three show; the oldest gives way. Keyboard: the
 * buttons are real buttons (tab, enter); in wallpaper engine, where keys arrive relayed, a click
 * on a toast (or ctrl+`) hands it the keyboard and Enter undoes, Esc dismisses. Under reduced
 * motion toasts appear without animation (hud.css).
 */
HUD.toast = (function () {
  const { h } = HUD;
  const MAX = 3;
  /** @type {Array<{el: HTMLElement, undo: (() => void)|null, close: () => void, runUndo: () => void}>} */
  const live = [];
  const area = h('div', { id: 'toasts', class: 'toasts hud-layer', 'aria-live': 'polite' });
  document.body.append(area);

  /**
   * Handles a relayed key while the toast area has the keyboard: Enter undoes the newest toast, Esc dismisses it.
   *
   * @param {{vk: number}} k - the relayed key
   * @returns {void}
   */
  function onKey(k) {
    const t = live[live.length - 1];
    if (!t || k.vk === 27) { if (t) t.close(); else HUD.input.blur(); return; }
    if (k.vk === 13) { if (t.undo) t.runUndo(); else t.close(); }
  }
  const target = HUD.input.register({ el: area, onKey });

  // native path: esc on a focused toast button dismisses that toast
  area.addEventListener('keydown', /** @param {KeyboardEvent} e - the key @returns {void} */ (e) => {
    if (e.key !== 'Escape') return;
    const t = live.find((x) => x.el.contains(/** @type {Node} */ (e.target)));
    if (t) { e.preventDefault(); t.close(); }
  });

  /**
   * Shows a toast.
   *
   * @param {string} text - the message, plain text
   * @param {{kind?: 'info'|'error', reason?: string, undo?: () => void, done?: () => void, ms?: number}} [opts] -
   *   kind: error toasts are alerts and stay longer; reason: a second line, e.g. why something
   *   failed; undo: adds an Undo button that runs it once; done: runs once when the toast leaves
   *   without its Undo (timed out, dismissed or pushed out), e.g. to carry out a deferred delete;
   *   ms: how long it shows (default 5 s, 8 s with an undo, 9 s for an error)
   * @returns {{close: () => void}} a handle to dismiss it early
   * @example
   * HUD.toast('Calendar hidden', { undo: () => HUD.settings.set('show_calendar', true) });
   */
  function toast(text, opts = {}) {
    const kind = opts.kind === 'error' ? 'error' : 'info';
    const undo = typeof opts.undo === 'function' ? opts.undo : null;
    const done = typeof opts.done === 'function' ? opts.done : null;
    const ms = Number(opts.ms) > 0 ? Number(opts.ms) : undo ? 8000 : kind === 'error' ? 9000 : 5000;
    let timer = null;
    let undoing = false;
    /** @type {{el: HTMLElement, undo: (() => void)|null, close: () => void, runUndo: () => void}} */
    const t = { el: null, undo, close, runUndo };

    /**
     * Removes the toast; when it was the last one, the keyboard leaves the toast area.
     *
     * @returns {void}
     */
    function close() {
      clearTimeout(timer);
      const i = live.indexOf(t);
      if (i < 0) return;
      live.splice(i, 1);
      t.el.remove();
      if (!live.length && HUD.input.active() === target) HUD.input.blur();
      if (done && !undoing) { try { done(); } catch (e) { console.error(e); } }
    }

    /**
     * Runs the undo once, then closes the toast.
     *
     * @returns {void}
     */
    function runUndo() {
      undoing = true;
      close();
      try { undo(); } catch (e) { console.error(e); }
    }

    /**
     * (Re)starts the countdown to closing.
     *
     * @returns {void}
     */
    const arm = () => { clearTimeout(timer); timer = setTimeout(close, ms); };

    t.el = h('div', { class: 'toast', 'data-kind': kind, role: kind === 'error' ? 'alert' : 'status' },
      h('div', { class: 'toast-main' },
        h('div', { class: 'toast-text' }, String(text)),
        opts.reason ? h('div', { class: 'toast-reason' }, String(opts.reason)) : null),
      undo ? h('button', { class: 'toast-undo bar-btn no-drag', type: 'button', onclick: runUndo }, 'Undo') : null,
      h('button', { class: 'toast-close bar-btn icon no-drag', type: 'button', title: 'Dismiss (Esc)', 'aria-label': 'Dismiss', onclick: close }, '✕'));
    /**
     * Holds the toast on screen while it is pointed at or has the focus.
     *
     * @returns {void}
     */
    const hold = () => clearTimeout(timer);
    t.el.addEventListener('mouseenter', hold);
    t.el.addEventListener('mouseleave', arm);
    t.el.addEventListener('focusin', hold);
    t.el.addEventListener('focusout', arm);
    live.push(t);
    area.append(t.el);
    while (live.length > MAX) live[0].close();
    arm();
    return { close };
  }

  /**
   * Removes every toast at once.
   *
   * @returns {void}
   */
  toast.clear = () => { for (const t of [...live]) t.close(); };

  return toast;
})();
