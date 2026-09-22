// Renders the wallpaper's background as a still and makes it the Windows lock screen picture.
//
//   node tools/set-lockscreen.mjs [--size 2560x1440] [--out <png>] [--render-only]
//
// The still is the wallpaper itself opened in a headless Edge/Chrome with ?still=1: the same
// WebGL scene, at the primary monitor's resolution, with the settings panel's saved values
// (companion/data/store.json → settings) applied and motion/audio frozen, and no widgets.
// The page is served from a throwaway loopback server on a random port because WebGL cannot
// read file:// textures. The picture then goes through tools/lockscreen.ps1 (WinRT, per-user).
// The companion runs this on the panel's "Set as lock screen"; it works from a shell as well.
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = path.join(ROOT, 'data');
const WALLPAPER_DIR = path.resolve(ROOT, '..', 'wallpaper');
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.otf': 'font/otf', '.woff2': 'font/woff2' };

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : ''; };
const out = path.resolve(opt('--out') || path.join(DATA_DIR, 'lockscreen.png'));
const renderOnly = args.includes('--render-only');

// the panel's overrides, read straight from the store file so the tool needs no companion
function settings() {
  try { return JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'store.json'), 'utf8').replace(/^\uFEFF/, '')).settings || {}; }
  catch { return {}; }
}

// native resolution of the primary display (the lock screen fills it). the video controller
// reports the mode itself, unaffected by dpi scaling; a display without one falls back to 1440p
function screenSize() {
  const m = /^(\d+)x(\d+)$/.exec(opt('--size'));
  if (m) return { w: +m[1], h: +m[2] };
  try {
    const ps = 'Get-CimInstance Win32_VideoController | Where-Object { $_.CurrentHorizontalResolution } | Select-Object -First 1 | ForEach-Object { "$($_.CurrentHorizontalResolution)x$($_.CurrentVerticalResolution)" }';
    const r = /(\d+)x(\d+)/.exec(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', windowsHide: true }));
    if (r) return { w: +r[1], h: +r[2] };
  } catch { /* fall through */ }
  return { w: 2560, h: 1440 };
}

function browser() {
  const pf = process.env['ProgramFiles'] || 'C:\\Program Files', pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const candidates = [
    path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ];
  const found = candidates.find((c) => fs.existsSync(c));
  if (!found) throw new Error('no Edge or Chrome found to render the still with');
  return found;
}

function serve() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      let rel = decodeURIComponent(new URL(req.url, 'http://x').pathname);
      if (rel === '/') rel = '/index.html';
      const file = path.resolve(WALLPAPER_DIR, '.' + rel);
      // the token file is never served, and nothing outside the wallpaper folder
      if (!file.startsWith(WALLPAPER_DIR + path.sep) || path.basename(file) === 'config.js') { res.writeHead(404).end(); return; }
      fs.readFile(file, (err, body) => {
        if (err) { res.writeHead(404).end(); return; }
        res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
        res.end(body);
      });
    });
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}

function render(url, size) {
  return new Promise((resolve, reject) => {
    const profile = path.join(DATA_DIR, 'lockscreen-profile'); // its own profile: runs while the real browser is open
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.rmSync(out, { force: true });
    const flags = [
      '--headless=new', '--hide-scrollbars', '--force-device-scale-factor=1',
      // software webgl: the headless renderer has no gpu process to lean on
      '--enable-unsafe-swiftshader', '--use-angle=swiftshader',
      `--window-size=${size.w},${size.h}`,
      '--virtual-time-budget=8000', // lets the textures load and a few frames draw before the shot
      `--user-data-dir=${profile}`, `--screenshot=${out}`, url,
    ];
    const p = spawn(browser(), flags, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', reject);
    p.on('close', () => {
      if (fs.existsSync(out) && fs.statSync(out).size > 0) resolve(out);
      else reject(new Error('the browser wrote no screenshot' + (err ? `: ${err.trim().split(/\r?\n/).pop()}` : '')));
    });
  });
}

function setLockScreen(png) {
  const r = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(ROOT, 'tools', 'lockscreen.ps1'), '-Image', png], { encoding: 'utf8', windowsHide: true });
  return r.trim();
}

const size = screenSize();
const srv = await serve();
try {
  const url = `http://127.0.0.1:${srv.address().port}/?still=1&props=${encodeURIComponent(JSON.stringify(settings()))}`;
  console.log(`rendering ${size.w}x${size.h} still`);
  await render(url, size);
  console.log(`wrote ${out}`);
  if (!renderOnly) console.log(setLockScreen(out));
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
} finally {
  srv.close();
}
