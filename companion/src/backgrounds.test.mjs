// unit tests for the background folder routes (backgrounds.js, issue #8): which folder counts,
// which files are listed, and that nothing outside the folder can be read.
//   node --test companion/src/backgrounds.test.mjs
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { backgroundFolder, listImages, resolveImage, createBackgroundsRoute, BackgroundError } from './backgrounds.js';
import { TOKEN_HEADER } from './http-auth.js';

let dir, folder, outside;
before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-bg-'));
  folder = path.join(dir, 'backgrounds');
  outside = path.join(dir, 'secret.jpg');
  fs.mkdirSync(folder);
  for (const f of ['b.jpg', 'a.JPG', 'c.jpeg', 'd.png', 'e.webp', 'notes.txt', 'anim.gif', 'trap.jpg.exe']) fs.writeFileSync(path.join(folder, f), `img:${f}`);
  fs.mkdirSync(path.join(folder, 'dir.jpg'));
  fs.writeFileSync(outside, 'secret');
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('backgroundFolder: a saved setting wins over the config default, even when it is empty', () => {
  assert.equal(backgroundFolder({ background_folder: ' D:/walls ' }, 'C:/default'), 'D:/walls');
  assert.equal(backgroundFolder({ background_folder: '' }, 'C:/default'), '');
});

test('backgroundFolder: no saved setting falls back to the config default; junk is ignored', () => {
  assert.equal(backgroundFolder({}, 'C:/default'), 'C:/default');
  assert.equal(backgroundFolder({ background_folder: 42 }, 'C:/default'), 'C:/default');
  assert.equal(backgroundFolder(null, undefined), '');
});

test('listImages: only .jpg .jpeg .png .webp files, any case, sorted; no folders or other types', async () => {
  assert.deepEqual(await listImages(folder), ['a.JPG', 'b.jpg', 'c.jpeg', 'd.png', 'e.webp']);
});

test('listImages: no folder set, a relative folder or a missing folder is a structured error', async () => {
  await assert.rejects(listImages(''), (e) => e instanceof BackgroundError && e.status === 404 && /no background folder/.test(e.message));
  await assert.rejects(listImages('relative/walls'), (e) => e instanceof BackgroundError && e.status === 400 && /absolute path/.test(e.message));
  await assert.rejects(listImages(path.join(dir, 'missing')), (e) => e instanceof BackgroundError && e.status === 404);
  await assert.rejects(listImages(outside), (e) => e instanceof BackgroundError && e.status === 404, 'a file is not a folder');
});

test('resolveImage: a listed name resolves to its real path inside the folder', async () => {
  // .native expands windows short names (RUNNER~1) the way the code's fs.promises.realpath does
  assert.equal(await resolveImage(folder, 'b.jpg'), fs.realpathSync.native(path.join(folder, 'b.jpg')));
});

test('resolveImage: traversal, separators, absolute names, empty and odd names are refused with 400', async () => {
  for (const name of ['../secret.jpg', '..\\secret.jpg', 'sub/b.jpg', 'sub\\b.jpg', outside, 'C:\\x.jpg', '/x.jpg', '', '.', '..', 'b.jpg\0.png', 'C:b.jpg', 'b.jpg:stream.jpg', undefined, 7]) {
    await assert.rejects(resolveImage(folder, name), (e) => e instanceof BackgroundError && e.status === 400, String(name));
  }
});

test('resolveImage: other extensions are refused with 400', async () => {
  for (const name of ['notes.txt', 'anim.gif', 'trap.jpg.exe', '.jpg']) {
    await assert.rejects(resolveImage(folder, name), (e) => e instanceof BackgroundError && e.status === 400, name);
  }
});

test('resolveImage: a missing file or a folder named like an image is 404', async () => {
  await assert.rejects(resolveImage(folder, 'nope.jpg'), (e) => e instanceof BackgroundError && e.status === 404);
  await assert.rejects(resolveImage(folder, 'dir.jpg'), (e) => e instanceof BackgroundError && e.status === 404);
});

test('resolveImage: a link inside the folder that points outside it is refused with 403', async (t) => {
  const link = path.join(folder, 'link.jpg');
  try { fs.symlinkSync(outside, link, 'file'); } catch (e) {
    if (e.code === 'EPERM') { t.skip('creating symlinks needs developer mode or admin on Windows'); return; }
    throw e;
  }
  try {
    await assert.rejects(resolveImage(folder, 'link.jpg'), (e) => e instanceof BackgroundError && e.status === 403);
  } finally { fs.rmSync(link, { force: true }); }
});

test('resolveImage: a junction inside the folder that points outside it is refused with 403', async () => {
  // junctions need no admin on windows, so this escape is always tested there
  const target = path.join(dir, 'elsewhere');
  const link = path.join(folder, 'junction.jpg');
  fs.mkdirSync(target, { recursive: true });
  fs.symlinkSync(target, link, 'junction');
  try {
    await assert.rejects(resolveImage(folder, 'junction.jpg'), (e) => e instanceof BackgroundError && e.status === 403);
  } finally { fs.rmSync(link, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------- http route
let server, base, current;
before(async () => {
  current = folder;
  const route = createBackgroundsRoute({ tokenOk: (t) => t === 'tok', folder: () => current, origins: new Set(['null', 'file://']) });
  server = http.createServer((req, res) => { if (!route(req, res)) res.writeHead(418).end(); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server?.close());

/** The token header every allowed request carries. */
const AUTH = { [TOKEN_HEADER]: 'tok' };

/**
 * Sends a GET (or another method) to the test server.
 *
 * @param {string} p - path and query
 * @param {{method?: string, headers?: Record<string, string>}} [o] - request options
 * @returns {Promise<{status: number, headers: http.IncomingHttpHeaders, body: Buffer}>} the response
 */
function get(p, o = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(base + p, { method: o.method || 'GET', headers: o.headers || {} }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('route: other paths are left to the static server', async () => {
  assert.equal((await get('/index.html')).status, 418);
});

test('route: a missing or wrong token is 403 on both routes', async () => {
  for (const p of ['/backgrounds/list', '/backgrounds/image?name=b.jpg']) {
    assert.equal((await get(p)).status, 403, p);
    assert.equal((await get(p, { headers: { [TOKEN_HEADER]: 'bad' } })).status, 403, p);
  }
});

test('route: the token is read from its header only; a token in the url is refused and never served', async () => {
  for (const p of ['/backgrounds/list?token=tok', '/backgrounds/image?token=tok&name=b.jpg']) {
    const r = await get(p);
    assert.equal(r.status, 403, p);
    assert.match(JSON.parse(r.body).error, new RegExp(TOKEN_HEADER), p);
  }
});

test('route: a cors preflight from the wallpaper engine page allows the token header; other origins are refused', async () => {
  const pre = { method: 'OPTIONS', headers: { origin: 'null', 'access-control-request-method': 'GET', 'access-control-request-headers': TOKEN_HEADER } };
  const r = await get('/backgrounds/image?name=b.jpg', pre);
  assert.equal(r.status, 204);
  assert.equal(r.headers['access-control-allow-origin'], 'null');
  assert.match(r.headers['access-control-allow-headers'], new RegExp(TOKEN_HEADER, 'i'));
  assert.match(r.headers['access-control-allow-methods'], /GET/);
  const evil = await get('/backgrounds/list', { ...pre, headers: { ...pre.headers, origin: 'https://evil.example' } });
  assert.equal(evil.status, 403);
  assert.equal(evil.headers['access-control-allow-origin'], undefined);
});

test('route: list returns the image names as json, never cached', async () => {
  const r = await get('/backgrounds/list', { headers: AUTH });
  assert.equal(r.status, 200);
  assert.match(r.headers['content-type'], /application\/json/);
  assert.equal(r.headers['cache-control'], 'no-store');
  assert.deepEqual(JSON.parse(r.body).images, ['a.JPG', 'b.jpg', 'c.jpeg', 'd.png', 'e.webp']);
});

test('route: image serves the file with its image type', async () => {
  const r = await get('/backgrounds/image?name=e.webp', { headers: AUTH });
  assert.equal(r.status, 200);
  assert.equal(r.headers['content-type'], 'image/webp');
  assert.equal(r.body.toString(), 'img:e.webp');
  assert.equal((await get('/backgrounds/image?name=a.JPG', { headers: AUTH })).headers['content-type'], 'image/jpeg');
});

test('route: traversal and other files are refused, the error is json and names no path', async () => {
  for (const name of ['..%2Fsecret.jpg', '..%5Csecret.jpg', encodeURIComponent(outside), 'notes.txt', 'anim.gif']) {
    const r = await get(`/backgrounds/image?name=${name}`, { headers: AUTH });
    assert.equal(r.status, 400, name);
    const { error } = JSON.parse(r.body);
    assert.ok(error, name);
    assert.ok(!error.includes(dir), `no path in the error for ${name}`);
  }
});

test('route: the folder comes from the saved settings, a folder in the request is ignored', async () => {
  const r = await get(`/backgrounds/list?folder=${encodeURIComponent(dir)}`, { headers: AUTH });
  assert.deepEqual(JSON.parse(r.body).images, ['a.JPG', 'b.jpg', 'c.jpeg', 'd.png', 'e.webp']);
  assert.equal((await get(`/backgrounds/image?folder=${encodeURIComponent(dir)}&name=secret.jpg`, { headers: AUTH })).status, 404);
});

test('route: the folder is read on every request, and no folder is a 404 that says how to set one', async () => {
  current = '';
  try {
    const r = await get('/backgrounds/list', { headers: AUTH });
    assert.equal(r.status, 404);
    assert.match(JSON.parse(r.body).error, /backgrounds\.folder/);
  } finally { current = folder; }
});

test('route: only GET', async () => {
  assert.equal((await get('/backgrounds/list', { method: 'POST', headers: AUTH })).status, 405);
});

test('route: the wallpaper engine page (file://, origin null) may read the list; other origins get no cors header', async () => {
  assert.equal((await get('/backgrounds/list', { headers: { ...AUTH, origin: 'null' } })).headers['access-control-allow-origin'], 'null');
  assert.equal((await get('/backgrounds/list', { headers: { ...AUTH, origin: 'https://evil.example' } })).headers['access-control-allow-origin'], undefined);
});
