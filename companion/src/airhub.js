// shared airhub plumbing for the panels it feeds (src/pulse.js, src/decide.js): the api url built
// from config.json airhub.url, and the one way a panel click opens an airhub page.
//   tests: node --test companion/src/pulse.test.mjs companion/src/decide.test.mjs

/**
 * @typedef {(cmd: string, args: string[], opts: object) => {unref: () => void}} SpawnFn
 */

/**
 * Builds an airhub api url from the configured base url.
 *
 * @param {unknown} base - airhub.url from config.json
 * @param {string} apiPath - the path to append, starting with a slash (e.g. "/api/decisions")
 * @returns {string} base origin and path without a trailing slash, plus apiPath
 * @throws {Error} when base is not an http or https url; the message names the config key
 * @example
 * airhubUrl('http://127.0.0.1:8790/', '/api/decisions'); // 'http://127.0.0.1:8790/api/decisions'
 */
export function airhubUrl(base, apiPath) {
  let u = null;
  try { u = new URL(String(base)); } catch { /* reported below */ }
  if (!u || (u.protocol !== 'http:' && u.protocol !== 'https:')) {
    throw new Error(`airhub.url in companion/config.json must be an http(s) url like "http://127.0.0.1:8790" (got ${JSON.stringify(base)})`);
  }
  return `${u.origin}${u.pathname.replace(/\/+$/, '')}${apiPath}`;
}

/**
 * Opens one fixed airhub page in the default browser.
 *
 * @param {SpawnFn} spawnFn - child_process.spawn or a test fake
 * @param {string} url - a page url constant owned by the calling module, never a client value
 * @returns {boolean} true once the launch is handed to explorer
 * @remarks The url goes in as one argv entry with no shell, so nothing in it is interpreted.
 * @example
 * openFixedPage(spawn, 'https://hub.isru.dev/decide.html');
 */
export function openFixedPage(spawnFn, url) {
  spawnFn('explorer.exe', [url], { detached: true, stdio: 'ignore' }).unref();
  return true;
}
