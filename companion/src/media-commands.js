// Pure builders for the HudHelper media command lines. The id is a media session id from the
// helper's "sources" list; without one the helper acts on the followed session (old behaviour).

const ACTIONS = ['playpause', 'next', 'prev'];

/** Session id safe to put on a command line: a trimmed string with no line breaks, else ''. */
export function cleanId(id) {
  if (typeof id !== 'string' || /[\r\n]/.test(id)) return '';
  return id.trim();
}

const withId = (base, id) => { const c = cleanId(id); return c ? `${base} ${c}` : base; };

/** "media <action> [id]", or null for an unknown action. */
export function mediaLine(action, id) {
  return ACTIONS.includes(action) ? withId(`media ${action}`, id) : null;
}

/** "seek <seconds> [id]", or null unless seconds is a finite number >= 0. */
export function seekLine(seconds, id) {
  const s = Number(seconds);
  return Number.isFinite(s) && s >= 0 ? withId(`seek ${s.toFixed(3)}`, id) : null;
}

/** "follow [id]": pins the HUD to a session; no id returns to the automatic pick. */
export function followLine(id) {
  return withId('follow', id);
}
