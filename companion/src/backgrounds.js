// Background folder routes (issue #8): the page shuffles the images of one local folder behind
// the glass panels. The companion lists that folder and serves one image at a time over http, so
// an <img> can load it from the desktop host, a browser or wallpaper engine's file:// page alike.
//
// the companion token travels in the x-hud-token header, never in a url (urls land in logs,
// history and caches): the page fetches each picture and shows it through an object url.
//
// the folder comes from the saved settings (store.json `settings.background_folder`) or, with no
// saved value, config.json `backgrounds.folder`; never from the request. a request names one
// file, and only a plain image file name directly inside that folder is served: no separators,
// no drive or stream colons, no other extension, and the real path (links resolved) must sit
// directly inside the folder's real path.
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { sendJson, corsHeaders, answerPreflight, headerTokenOk } from './http-auth.js';

/** Served extensions and their content types. */
export const IMAGE_TYPES = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' };

const NO_FOLDER = 'no background folder set: type one in Settings → Background folder, or set backgrounds.folder in companion/config.json';

/** A refused or failed background request, with the http status to answer it with. */
export class BackgroundError extends Error {
  /**
   * Creates a background error.
   *
   * @param {number} status - http status: 400 bad name or folder, 403 outside the folder, 404 missing
   * @param {string} message - actionable text for the page and the log; never a stack or a secret
   */
  constructor(status, message) {
    super(message);
    this.name = 'BackgroundError';
    this.status = status;
  }
}

/**
 * Picks the folder the routes serve: the saved setting when there is one, else the config default.
 *
 * @param {unknown} settings - store.data.settings (the hud settings panel's saved overrides)
 * @param {unknown} fallback - config.json backgrounds.folder
 * @returns {string} the trimmed folder; '' when none is set (a saved '' turns the folder off)
 * @example
 * backgroundFolder(store.data.settings, cfg.backgrounds.folder); // 'C:/Users/me/Pictures/backgrounds'
 */
export function backgroundFolder(settings, fallback) {
  const saved = settings && typeof settings === 'object' ? settings.background_folder : undefined;
  if (typeof saved === 'string') return saved.trim();
  return typeof fallback === 'string' ? fallback.trim() : '';
}

/**
 * Tests whether two resolved paths name the same location (case-insensitive on Windows).
 *
 * @param {string} a - first absolute path
 * @param {string} b - second absolute path
 * @returns {boolean} true when they are equal
 */
function samePath(a, b) {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * Resolves the configured folder to its real path and checks it is a folder.
 *
 * @param {string} folder - the configured folder
 * @returns {Promise<string>} the folder's real path
 * @throws {BackgroundError} 404 when unset or missing or not a folder, 400 when not absolute
 */
async function realFolder(folder) {
  if (!folder) throw new BackgroundError(404, NO_FOLDER);
  if (!path.isAbsolute(folder)) throw new BackgroundError(400, 'the background folder must be an absolute path, e.g. C:/Users/you/Pictures/backgrounds');
  try {
    const real = await fs.realpath(folder);
    if ((await fs.stat(real)).isDirectory()) return real;
  } catch { /* missing or unreadable: same answer below */ }
  throw new BackgroundError(404, 'the background folder does not exist or is not a folder: check the path in Settings → Background folder');
}

/**
 * Lists the image files directly inside the folder.
 *
 * @param {string} folder - absolute folder path
 * @returns {Promise<string[]>} file names with a served extension (any case), sorted
 * @throws {BackgroundError} when the folder is unset, relative or missing
 * @example
 * await listImages('C:/Users/me/Pictures/backgrounds'); // ['beach.jpg', 'forest.png']
 */
export async function listImages(folder) {
  const real = await realFolder(folder);
  const entries = await fs.readdir(real, { withFileTypes: true });
  return entries
    .filter((e) => e.isFile() && Object.hasOwn(IMAGE_TYPES, path.extname(e.name).toLowerCase()))
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' }));
}

/**
 * Checks a requested file name and resolves it to a real path inside the folder.
 *
 * @param {string} folder - absolute folder path (from the saved settings, never the request)
 * @param {unknown} name - the requested file name
 * @returns {Promise<string>} the image's real path
 * @throws {BackgroundError} 400 for a name that is not a plain image file name, 403 when the real
 *   path leaves the folder (a link), 404 when the folder or the file is missing
 * @example
 * await resolveImage('C:/Users/me/Pictures/backgrounds', 'beach.jpg');
 */
export async function resolveImage(folder, name) {
  if (typeof name !== 'string' || !name || name === '.' || name === '..' || /[\\/:\0]/.test(name) || path.isAbsolute(name) || path.basename(name) !== name) {
    throw new BackgroundError(400, 'name must be a plain file name from the background list');
  }
  if (!Object.hasOwn(IMAGE_TYPES, path.extname(name).toLowerCase())) {
    throw new BackgroundError(400, 'only .jpg, .jpeg, .png and .webp files are served');
  }
  const real = await realFolder(folder);
  let file;
  try {
    file = await fs.realpath(path.join(real, name));
  } catch {
    throw new BackgroundError(404, 'no such image in the background folder; it may have been moved or deleted');
  }
  if (!samePath(path.dirname(file), real)) throw new BackgroundError(403, 'that file is outside the background folder');
  if (!(await fs.stat(file)).isFile()) throw new BackgroundError(404, 'no such image in the background folder');
  return file;
}

/**
 * Builds the http handler for GET /backgrounds/list and GET /backgrounds/image?name=.
 *
 * @param {{tokenOk: (token: unknown) => boolean, folder: () => string, origins: Set<string>, log?: (msg: string) => void}} o -
 *   tokenOk: the companion's constant-time token check; folder: the folder to serve, read on
 *   every request; origins: page origins that may read the list from another origin (wallpaper
 *   engine's file:// page reports "null"); log: where unexpected failures go
 * @returns {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => boolean}
 *   a handler that answers and returns true for a background path, and returns false otherwise
 * @remarks Both routes take the token from the x-hud-token header only, so it never sits in a
 *   url; the page sends it from fetch and shows the picture through an object url. A cross-origin
 *   page (wallpaper engine's file://) gets a cors preflight answer for that header. The list is
 *   json; the image is streamed, so memory stays flat whatever the file size.
 * @example
 * const backgrounds = createBackgroundsRoute({ tokenOk, folder: () => backgroundFolder(store.data.settings, cfg.backgrounds.folder), origins: ALLOWED_ORIGINS, log });
 * http.createServer((req, res) => { if (backgrounds(req, res)) return; ... });
 */
export function createBackgroundsRoute({ tokenOk, folder, origins, log = () => {} }) {
  return (req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname !== '/backgrounds/list' && url.pathname !== '/backgrounds/image') return false;
    const cors = corsHeaders(req, origins);
    // cors preflight for the token header: only the listed page origins get an allow answer
    if (req.method === 'OPTIONS') { answerPreflight(res, cors, 'GET'); return true; }
    if (req.method !== 'GET') { sendJson(res, 405, { error: 'use GET' }, { ...cors, allow: 'GET, OPTIONS' }); return true; }
    if (!headerTokenOk(req, res, tokenOk, cors)) return true;

    /**
     * Answers a failure: a BackgroundError with its own status, anything else as a logged 500.
     *
     * @param {unknown} e - the failure
     * @returns {void}
     */
    const fail = (e) => {
      if (e instanceof BackgroundError) { sendJson(res, e.status, { error: e.message }, cors); return; }
      log(`backgrounds: ${e instanceof Error ? e.message : String(e)}`);
      if (!res.headersSent) sendJson(res, 500, { error: 'could not read the background folder (see data/logs/companion.log)' }, cors);
      else res.destroy();
    };

    /**
     * Answers the list route with the folder's image names.
     *
     * @param {string[]} images - file names
     * @returns {void}
     */
    const sendList = (images) => sendJson(res, 200, { images }, cors);

    /**
     * Streams one checked image file; headers go out only once the file is open.
     *
     * @param {string} file - real path from resolveImage
     * @returns {void}
     */
    const sendImage = (file) => {
      const stream = createReadStream(file);
      stream.on('error', fail);
      stream.once('open', () => {
        res.writeHead(200, { ...cors, 'content-type': IMAGE_TYPES[path.extname(file).toLowerCase()], 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
        stream.pipe(res);
      });
    };

    if (url.pathname === '/backgrounds/list') listImages(folder()).then(sendList, fail);
    else resolveImage(folder(), url.searchParams.get('name') ?? undefined).then(sendImage, fail);
    return true;
  };
}
