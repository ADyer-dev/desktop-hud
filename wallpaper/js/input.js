/*
 * Focus + keyboard routing.
 *
 * Wallpaper Engine never delivers keyboard events to a wallpaper. When a
 * wallpaper input is focused we ask the companion to "capture"; its native
 * helper then swallows keys while the desktop is the foreground window and
 * relays them here as {vk, ch, shift, ctrl, alt}. In a normal browser, native
 * key events work as usual and the helper never relays anything (the browser,
 * not the desktop, is foreground), so both paths coexist.
 */
HUD.input = (function () {
  const targets = [];   // { el, onKey(k), onFocus(), onBlur() }
  const interceptors = []; // (k) => boolean; true consumes a relayed key before the active target sees it
  let active = null;

  /**
   * Adds a keyboard target: a widget element and its relayed-key handlers.
   *
   * @param {{el: HTMLElement, onKey: (k: object) => void, onFocus?: () => void, onBlur?: () => void, accepts?: (t: Element) => boolean, primary?: boolean}} target - the target
   * @returns {object} the same target, for HUD.input.focus
   */
  function register(target) { targets.push(target); return target; }

  /**
   * Adds a function that sees every relayed key first (the widget menu's Shift+F10).
   *
   * @param {(k: {vk: number, ch: string, shift: boolean, ctrl: boolean, alt: boolean}) => boolean} fn -
   *   returns true when it handled the key, which then goes nowhere else
   * @returns {void}
   * @example
   * HUD.input.intercept((k) => k.vk === 93 && openMenu());
   */
  function intercept(fn) { interceptors.push(fn); }

  function focus(target) {
    if (active === target) return;
    if (active) { active.el.classList.remove('hud-focused'); active.onBlur && active.onBlur(); }
    active = target;
    if (active) { active.el.classList.add('hud-focused'); active.onFocus && active.onFocus(); }
    HUD.send({ t: 'capture', on: !!active });
  }
  const blur = () => focus(null);

  // Decide focus on every press anywhere on the wallpaper.
  document.addEventListener('mousedown', (e) => {
    const t = targets.find((x) => x.el.contains(e.target) && (!x.accepts || x.accepts(e.target)));
    focus(t || null);
  }, true);

  // keyboard-only focus: ctrl+` moves to the next visible widget (the first registered one
  // when nothing is focused). the helper relays this one chord even while capture is off,
  // so win+d then ctrl+` reaches a widget without the mouse.
  const isFocusChord = (k) => k.vk === 192 && k.ctrl && !k.alt;
  /**
   * Moves the keyboard to the next (or previous) visible, non-minimized target.
   *
   * @param {number} dir - 1 forward, -1 back
   * @returns {void}
   */
  function focusNext(dir) {
    // the terminal's hint strip counts uses of this chord like its own (see terminal.js);
    // announced here because both key paths below end up in this function
    document.dispatchEvent(new CustomEvent('hud:focuschord'));
    // a minimized widget (a round button, widgets.js) is skipped until it is restored
    const shown = targets.filter((t) => t.el.offsetParent && !t.el.classList.contains('minimized'));
    if (!shown.length) return;
    const i = shown.indexOf(active);
    // from nothing, land on the target registered as primary (the terminal)
    focus(i < 0 ? shown.find((t) => t.primary) || shown[0] : shown[(i + dir + shown.length) % shown.length]);
  }

  HUD.on('connected', () => HUD.send({ t: 'capture', on: !!active }));
  HUD.on('key', /** @param {{vk: number, shift: boolean, ctrl: boolean, alt: boolean, ch: string}} k - a relayed key @returns {void} */ (k) => {
    if (isFocusChord(k)) { focusNext(k.shift ? -1 : 1); return; }
    if (interceptors.some((fn) => fn(k))) return;
    if (active) active.onKey(k);
  });
  // native (browser) path for the same chord; capture phase so xterm never sees it
  document.addEventListener('keydown', (e) => {
    if (!isFocusChord({ vk: e.keyCode, ctrl: e.ctrlKey, alt: e.altKey })) return;
    e.preventDefault(); e.stopPropagation();
    focusNext(e.shiftKey ? -1 : 1);
  }, true);
  HUD.on('foreground', (m) => document.body.classList.toggle('desktop-fg', m.desktop));

  // ---------------------------------------------------------------- terminal keys
  const TILDE = { 45: 2, 46: 3, 33: 5, 34: 6, 116: 15, 117: 17, 118: 18, 119: 19, 120: 20, 121: 21, 122: 23, 123: 24 };
  const CURSOR = { 38: 'A', 40: 'B', 39: 'C', 37: 'D', 36: 'H', 35: 'F' };
  const SS3 = { 112: 'P', 113: 'Q', 114: 'R', 115: 'S' };
  const CTRL_PUNCT = { 32: '\x00', 50: '\x00', 219: '\x1b', 220: '\x1c', 221: '\x1d', 54: '\x1e', 189: '\x1f', 191: '\x1f' };

  // Translate a relayed key into the bytes a VT/xterm terminal expects.
  function terminalSequence(k, appCursor) {
    const { vk } = k;
    const altGr = k.ctrl && k.alt && k.ch;
    const ctrl = k.ctrl && !altGr, alt = k.alt && !altGr;
    const mod = 1 + (k.shift ? 1 : 0) + (alt ? 2 : 0) + (ctrl ? 4 : 0);

    if (CURSOR[vk]) {
      if (mod > 1) return `\x1b[1;${mod}${CURSOR[vk]}`;
      return (appCursor ? '\x1bO' : '\x1b[') + CURSOR[vk];
    }
    if (TILDE[vk]) return mod > 1 ? `\x1b[${TILDE[vk]};${mod}~` : `\x1b[${TILDE[vk]}~`;
    if (SS3[vk]) return mod > 1 ? `\x1b[1;${mod}${SS3[vk]}` : `\x1bO${SS3[vk]}`;
    const meta = alt ? '\x1b' : '';
    switch (vk) {
      case 8: return meta + (ctrl ? '\x08' : '\x7f');
      case 9: return k.shift ? '\x1b[Z' : '\t';
      case 13: return meta + '\r';
      case 27: return '\x1b';
    }
    if (ctrl) {
      if (vk >= 65 && vk <= 90) return meta + String.fromCharCode(vk - 64);
      if (CTRL_PUNCT[vk]) return meta + CTRL_PUNCT[vk];
      return '';
    }
    return k.ch ? meta + k.ch : '';
  }

  // ---------------------------------------------------------------- text editing
  // Minimal line editor for <input>/<textarea> driven by relayed keys.
  async function editText(el, k, opts) {
    await applyKey(el, k, opts);
    revealCaret(el);
  }

  // setRangeText/setSelectionRange never scroll (only real typing does), so relayed edits
  // could run the caret out of view. measure the caret with a hidden mirror of the field,
  // then scroll the field, and its nearest scrolling ancestor, just enough to show it.
  const MIRROR_PROPS = ['fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'fontVariant', 'letterSpacing', 'wordSpacing', 'lineHeight', 'textTransform', 'textIndent', 'tabSize'];
  function revealCaret(el) {
    if (!el || !el.isConnected || !el.offsetParent) return; // removed or hidden by the key's own handler
    const cs = getComputedStyle(el);
    const multi = el.tagName === 'TEXTAREA';
    const px = (p) => parseFloat(cs[p]) || 0;
    const m = document.createElement('div');
    for (const p of MIRROR_PROPS) m.style[p] = cs[p];
    // content-box width = the field's text area so wrapping matches (clientWidth excludes a scrollbar)
    Object.assign(m.style, {
      position: 'absolute', visibility: 'hidden', top: '0', left: '-9999px', boxSizing: 'content-box', padding: '0', border: '0',
      whiteSpace: multi ? 'pre-wrap' : 'pre', overflowWrap: 'break-word',
      width: multi ? `${el.clientWidth - px('paddingLeft') - px('paddingRight')}px` : 'auto',
    });
    const pos = el.selectionEnd;
    const mark = document.createElement('span');
    mark.textContent = el.value.slice(pos) || '.'; // the rest of the text keeps word-wrap identical
    m.append(el.value.slice(0, pos), mark);
    document.body.append(m);
    const top = mark.offsetTop + px('paddingTop'), left = mark.offsetLeft + px('paddingLeft');
    const lh = parseFloat(cs.lineHeight) || px('fontSize') * 1.25;
    m.remove();

    if (multi) {
      if (top - px('paddingTop') < el.scrollTop) el.scrollTop = top - px('paddingTop');
      else if (top + lh + px('paddingBottom') > el.scrollTop + el.clientHeight) el.scrollTop = top + lh + px('paddingBottom') - el.clientHeight;
    } else {
      const pad = px('paddingRight') + 2; // room for the caret itself
      if (left - px('paddingLeft') < el.scrollLeft) el.scrollLeft = left - px('paddingLeft');
      else if (left + pad > el.scrollLeft + el.clientWidth) el.scrollLeft = left + pad - el.clientWidth;
    }

    // an auto-grown field can be taller than its scroll container (notes grid): reveal the caret line there too
    let box = el.parentElement;
    while (box && !/(auto|scroll)/.test(getComputedStyle(box).overflowY)) box = box.parentElement;
    if (!box) return;
    const er = el.getBoundingClientRect(), br = box.getBoundingClientRect();
    const y = er.top + el.clientTop + top - el.scrollTop; // caret line top in viewport px
    if (y < br.top) box.scrollTop -= br.top - y + 4;
    else if (y + lh > br.bottom) box.scrollTop += y + lh - br.bottom + 4;
  }

  async function applyKey(el, k, opts) {
    opts = opts || {};
    const v = el.value;
    const s = el.selectionStart, e = el.selectionEnd;
    const put = (text, from = s, to = e) => el.setRangeText(text, from, to, 'end');
    const move = (pos) => { pos = Math.max(0, Math.min(v.length, pos)); el.setSelectionRange(pos, pos); };
    const wordLeft = (i) => { while (i > 0 && /\s/.test(v[i - 1])) i--; while (i > 0 && !/\s/.test(v[i - 1])) i--; return i; };
    const wordRight = (i) => { while (i < v.length && /\s/.test(v[i])) i++; while (i < v.length && !/\s/.test(v[i])) i++; return i; };
    const lineStart = (i) => v.lastIndexOf('\n', i - 1) + 1;
    const lineEnd = (i) => { const n = v.indexOf('\n', i); return n < 0 ? v.length : n; };
    const altGr = k.ctrl && k.alt && k.ch;

    if (k.ctrl && !altGr) {
      switch (k.vk) {
        case 65: el.select(); return;                                            // Ctrl+A
        case 67: if (e > s) HUD.send({ t: 'clipboard.set', text: v.slice(s, e) }); return; // Ctrl+C
        case 88: if (e > s) { HUD.send({ t: 'clipboard.set', text: v.slice(s, e) }); put(''); } break; // Ctrl+X
        case 86: { const r = await HUD.request({ t: 'clipboard.get' });           // Ctrl+V
          if (r && r.text) put(opts.multiline ? r.text.replace(/\r\n/g, '\n') : r.text.replace(/\r?\n/g, ' ')); break; }
        case 8: if (e > s) put(''); else put('', wordLeft(s), s); break;          // Ctrl+Backspace
        case 46: if (e > s) put(''); else put('', s, wordRight(s)); break;       // Ctrl+Delete
        case 37: move(wordLeft(s)); return;
        case 39: move(wordRight(e)); return;
        case 13: opts.onEnter && opts.onEnter(); return;                          // Ctrl+Enter
        default: return;
      }
    } else {
      switch (k.vk) {
        case 8: if (e > s) put(''); else if (s > 0) put('', s - 1, s); break;
        case 46: if (e > s) put(''); else if (s < v.length) put('', s, s + 1); break;
        case 37: move(e > s ? s : s - 1); return;
        case 39: move(e > s ? e : e + 1); return;
        case 36: move(opts.multiline ? lineStart(s) : 0); return;
        case 35: move(opts.multiline ? lineEnd(e) : v.length); return;
        case 38: case 40: {
          if (!opts.multiline) return;
          const col = s - lineStart(s);
          if (k.vk === 38) { const ls = lineStart(s); if (ls === 0) { move(0); return; } const ps = lineStart(ls - 1); move(Math.min(ps + col, ls - 1)); }
          else { const le = lineEnd(s); if (le === v.length) { move(v.length); return; } move(Math.min(le + 1 + col, lineEnd(le + 1))); }
          return;
        }
        case 13: if (opts.multiline && !k.shift) put('\n'); else if (opts.onEnter) opts.onEnter(); else if (opts.multiline) put('\n'); break;
        case 27: opts.onEscape ? opts.onEscape() : blur(); return;
        case 9: return;
        default: if (k.ch) put(k.ch); else return;
      }
    }
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }

  return { register, intercept, focus, blur, terminalSequence, editText, revealCaret, active: () => active };
})();
