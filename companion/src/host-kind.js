// hostConflict: the companion's warning when a second HUD page connects with a different host
// (Wallpaper Engine plus the desktop host, say). Two HUDs fight over the terminal size and the
// key relay, so the user should turn one off. Attach windows (popped-out terminals) are not
// HUDs and never count. Pure; used by server.js in the hello handler.
//   tests: node --test companion/src/host-kind.test.mjs

/**
 * Decides whether a newly connected client conflicts with the HUDs already connected.
 *
 * @param {Array<{role: string, host?: string}>} existingHosts - the authed clients before this one
 * @param {{role: string, host?: string}} newHost - the client that just said hello
 * @returns {string|null} a warning for the log, or null when there is no conflict
 * @example
 * const warning = hostConflict([...clients].map((c) => c.hud), ws.hud);
 * if (warning) log(warning);
 */
export function hostConflict(existingHosts, newHost) {
  if (!newHost || newHost.role !== 'widget') return null;
  const kind = hostKind(newHost.host);
  const other = (existingHosts || []).find((c) => c && c.role === 'widget' && hostKind(c.host) !== kind);
  if (!other) return null;
  return `two HUDs are connected (${hostKind(other.host)} and ${kind}): they fight over terminal size and key relay; `
    + 'turn one off (desktopHost.enabled in companion/config.json, or unload the Wallpaper Engine wallpaper)';
}

/**
 * Normalizes the host kind a hello message carried.
 *
 * @param {unknown} v - the hello message's host field
 * @returns {string} "desktop", "we" or "browser"; "unknown" for anything else (a page that predates host kinds)
 */
function hostKind(v) {
  return v === 'desktop' || v === 'we' || v === 'browser' ? v : 'unknown';
}
