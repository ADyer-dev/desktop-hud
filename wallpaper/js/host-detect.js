/*
 * Which program shows the page. Loaded before core.js, which stores the answer in HUD.host.
 *   "desktop"  HudHost.exe, the desktop layer host (issue #1); it opens ?host=desktop
 *   "we"       Wallpaper Engine (its API functions exist)
 *   "browser"  anything else, e.g. the dev page on http://127.0.0.1:17865
 * Tests: companion/tools/desktop-host.test.mjs
 */

/**
 * Names the host of the page from its query string and the Wallpaper Engine API.
 *
 * @param {string|undefined} search - location.search, e.g. "?host=desktop"
 * @param {boolean} hasWeApi - true when Wallpaper Engine's API functions exist
 * @returns {'desktop'|'we'|'browser'} the host kind
 * @example
 * hudHostKind('?host=desktop', false); // 'desktop'
 */
function hudHostKind(search, hasWeApi) {
  if (new URLSearchParams(search || '').get('host') === 'desktop') return 'desktop';
  return hasWeApi ? 'we' : 'browser';
}
