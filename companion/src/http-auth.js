// shared token and cors handling for the companion's http routes (backgrounds, fonts,
// widget-config). the companion token travels in the x-hud-token header, never in a url (urls
// land in logs, history and caches); a token in the url is refused like a missing one.

/** The request header that carries the companion token; a token in the url is refused. */
export const TOKEN_HEADER = 'x-hud-token';

/**
 * Sends a json answer that is never cached.
 *
 * @param {import('node:http').ServerResponse} res - the response
 * @param {number} status - http status
 * @param {unknown} body - the json body
 * @param {Record<string, string>} headers - extra headers (cors, allow, connection)
 * @returns {void}
 * @example
 * sendJson(res, 404, { error: 'no such file' }, corsHeaders(req, origins));
 */
export function sendJson(res, status, body, headers) {
  res.writeHead(status, { ...headers, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

/**
 * Gives the cors headers for a request: an allow answer for a listed page origin, none otherwise.
 *
 * @param {import('node:http').IncomingMessage} req - the request
 * @param {Set<string>} origins - page origins that may read the answer (wallpaper engine's file:// page reports "null")
 * @returns {Record<string, string>} the allow-origin and vary headers, or an empty object
 * @example
 * const cors = corsHeaders(req, new Set(['null'])); // { 'access-control-allow-origin': 'null', vary: 'origin' }
 */
export function corsHeaders(req, origins) {
  const origin = req.headers.origin;
  return typeof origin === 'string' && origins.has(origin) ? { 'access-control-allow-origin': origin, vary: 'origin' } : {};
}

/**
 * Answers a cors preflight: 204 with the methods and headers a listed origin may use, 403 otherwise.
 *
 * @param {import('node:http').ServerResponse} res - the response
 * @param {Record<string, string>} cors - the request's corsHeaders(); empty means the origin is not listed
 * @param {string} methods - the allowed methods, e.g. 'GET' or 'GET, PUT'
 * @param {string[]} [headers] - request headers the page may send besides the token header
 * @returns {void}
 * @remarks The token header is always allowed, so the page can authenticate from another origin.
 * @example
 * if (req.method === 'OPTIONS') { answerPreflight(res, cors, 'GET, PUT', ['content-type']); return true; }
 */
export function answerPreflight(res, cors, methods, headers = []) {
  if (!cors['access-control-allow-origin']) { sendJson(res, 403, { error: 'origin not allowed' }, {}); return; }
  res.writeHead(204, {
    ...cors,
    'access-control-allow-methods': methods,
    'access-control-allow-headers': [TOKEN_HEADER, ...headers].join(', '),
    'access-control-max-age': '600',
  });
  res.end();
}

/**
 * Checks the token header; answers 403 with an actionable message when it is missing or wrong.
 *
 * @param {import('node:http').IncomingMessage} req - the request
 * @param {import('node:http').ServerResponse} res - the response, answered only on a refusal
 * @param {(token: unknown) => boolean} tokenOk - the companion's constant-time token check
 * @param {Record<string, string>} cors - cors headers for the refusal
 * @returns {boolean} true when the token is good and the route may go on
 * @remarks The url is never read, so a token there counts as no token.
 * @example
 * if (!headerTokenOk(req, res, tokenOk, cors)) return true;
 */
export function headerTokenOk(req, res, tokenOk, cors) {
  if (tokenOk(req.headers[TOKEN_HEADER])) return true;
  sendJson(res, 403, { error: `bad token: send the companion token in the ${TOKEN_HEADER} header, never in the url` }, cors);
  return false;
}
