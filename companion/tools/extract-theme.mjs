// Builds a local HUD theme from a Wallpaper Engine *scene* you're subscribed to.
// Unpacks scene.pkg, converts the chosen .tex textures to PNG and copies fonts.
// Output stays on this machine (wallpaper/themes/<name>/, gitignored).
//
//   node tools/extract-theme.mjs <workshopDir> <outDir> <name=path/in/pkg.tex>... <font=path/in/pkg.otf>...
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

// ---------------------------------------------------------------- scene.pkg
export function readPkg(file) {
  const b = fs.readFileSync(file);
  let o = 0;
  const i32 = () => { const v = b.readInt32LE(o); o += 4; return v; };
  const str = () => { const n = i32(); const s = b.toString('utf8', o, o + n); o += n; return s; };
  str(); // PKGVxxxx
  const entries = [];
  for (let n = i32(); n > 0; n--) entries.push({ name: str(), off: i32(), len: i32() });
  const files = new Map();
  for (const e of entries) files.set(e.name, b.subarray(o + e.off, o + e.off + e.len));
  return files;
}

// ---------------------------------------------------------------- .tex -> RGBA
function unlz4(src, size) {
  const out = Buffer.alloc(size);
  let i = 0, j = 0;
  while (i < src.length) {
    const token = src[i++];
    let lit = token >> 4;
    if (lit === 15) { let x; do { x = src[i++]; lit += x; } while (x === 255); }
    src.copy(out, j, i, i + lit); i += lit; j += lit;
    if (i >= src.length) break;
    const off = src[i] | (src[i + 1] << 8); i += 2;
    let m = token & 15;
    if (m === 15) { let x; do { x = src[i++]; m += x; } while (x === 255); }
    m += 4;
    for (let k = 0; k < m; k++, j++) out[j] = out[j - off];
  }
  return out;
}

const rgb565 = (c) => [((c >> 11) & 31) * 255 / 31 | 0, ((c >> 5) & 63) * 255 / 63 | 0, (c & 31) * 255 / 31 | 0];

function decodeDxt(data, w, h, dxt1) {
  const px = Buffer.alloc(w * h * 4);
  const bs = dxt1 ? 8 : 16;
  let p = 0;
  for (let by = 0; by < h; by += 4) {
    for (let bx = 0; bx < w; bx += 4, p += bs) {
      const cp = dxt1 ? p : p + 8;
      const c0 = data.readUInt16LE(cp), c1 = data.readUInt16LE(cp + 2);
      const a = rgb565(c0), b = rgb565(c1);
      const four = c0 > c1 || !dxt1;
      const pal = [a, b,
        four ? a.map((v, k) => (2 * v + b[k]) / 3 | 0) : a.map((v, k) => (v + b[k]) / 2 | 0),
        four ? a.map((v, k) => (v + 2 * b[k]) / 3 | 0) : null];
      const bits = data.readUInt32LE(cp + 4);
      let alpha = null;
      if (!dxt1) {
        const a0 = data[p], a1 = data[p + 1];
        alpha = [a0, a1];
        if (a0 > a1) for (let k = 1; k < 7; k++) alpha.push(((7 - k) * a0 + k * a1) / 7 | 0);
        else { for (let k = 1; k < 5; k++) alpha.push(((5 - k) * a0 + k * a1) / 5 | 0); alpha.push(0, 255); }
        alpha.bits = data.readUIntLE(p + 2, 6);
      }
      for (let k = 0; k < 16; k++) {
        const x = bx + (k & 3), y = by + (k >> 2);
        if (x >= w || y >= h) continue;
        const q = (y * w + x) * 4;
        const c = pal[(bits >>> (2 * k)) & 3];
        if (!c) continue; // DXT1 transparent
        px[q] = c[0]; px[q + 1] = c[1]; px[q + 2] = c[2];
        px[q + 3] = alpha ? alpha[Math.floor(alpha.bits / 2 ** (3 * k)) & 7] : 255;
      }
    }
  }
  return px;
}

export function texToPng(buf) {
  let o = 0;
  const i32 = () => { const v = buf.readInt32LE(o); o += 4; return v; };
  const tag = () => { const s = buf.toString('latin1', o, o + 8); o += 9; return s; };
  tag(); tag();
  const format = i32(); i32();
  i32(); i32(); // texture (padded) size
  const imgW = i32(), imgH = i32(); i32();
  const container = tag(); i32();
  let fif = -1;
  if (container >= 'TEXB0003') fif = i32();
  if (container >= 'TEXB0004') i32();
  i32(); // mip count
  const w = i32(), h = i32();
  let lz4 = 0, dsize = 0;
  if (container >= 'TEXB0002') { lz4 = i32(); dsize = i32(); }
  const size = i32();
  let data = buf.subarray(o, o + size);
  if (lz4) data = unlz4(data, dsize);
  if (fif !== -1) return { encoded: data, ext: fif === 2 ? '.jpg' : '.png' };

  let px;
  if (format === 0) px = data;
  else if (format === 4 || format === 7) px = decodeDxt(data, w, h, format === 7);
  else throw new Error(`unsupported tex format ${format}`);

  const row = imgW * 4 + 1;
  const raw = Buffer.alloc(row * imgH);
  for (let y = 0; y < imgH; y++) px.copy(raw, y * row + 1, y * w * 4, y * w * 4 + imgW * 4);
  return { encoded: encodePng(raw, imgW, imgH), ext: '.png' };
}

const CRC = new Int32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c; });
function crc32(buf) { let r = -1; for (const x of buf) r = CRC[(r ^ x) & 255] ^ (r >>> 8); return (r ^ -1) >>> 0; }
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
function encodePng(raw, w, h) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 6 })), chunk('IEND', Buffer.alloc(0))]);
}

// ---------------------------------------------------------------- CLI
if (process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]))) {
  const [workshopDir, outDir, ...maps] = process.argv.slice(2);
  const files = readPkg(path.join(workshopDir, 'scene.pkg'));
  fs.mkdirSync(outDir, { recursive: true });
  for (const m of maps) {
    const [name, inner] = m.split('=');
    const buf = files.get(inner);
    if (!buf) { console.error(`missing in pkg: ${inner}`); process.exitCode = 1; continue; }
    if (inner.endsWith('.tex')) {
      const { encoded, ext } = texToPng(buf);
      fs.writeFileSync(path.join(outDir, name + ext), encoded);
    } else {
      fs.writeFileSync(path.join(outDir, name + path.extname(inner)), buf);
    }
    console.log(`  ${name} <- ${inner}`);
  }
}
