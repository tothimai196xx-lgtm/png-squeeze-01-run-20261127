// png-squeeze: a lossless PNG recompressor for 1280x720 screenshots.
//
// Approach (written from scratch for this entry):
//   1. Decode the stored RGBA input PNG (zlib inflate + PNG unfiltering).
//   2. Analyse the pixels: count distinct colours, test for grey (R=G=B) and
//      for fully opaque alpha. Pick the cheapest colour representation:
//      palette (<=256 colours), grey / grey+alpha, RGB, or RGBA.
//   3. Choose a PNG filter per scanline by brute force over the five
//      filters, scoring each by the sum of absolute values of the signed
//      filtered bytes, and keep the best filter for that row.
//   4. Deflate the filtered data at zlib level 9 (memLevel 9) with both the
//      default strategy and Z_FILTERED, and keep the smallest output.
//   5. Emit a minimal PNG: only IHDR, PLTE, tRNS, IDAT, IEND chunks,
//      bit depth 8, no interlacing, one zlib stream.
//
// Deterministic: fixed candidate set, no clock, no randomness, no network.
// Reads MAKEFUN_INPUT_DIR (default /input), writes MAKEFUN_OUTPUT_DIR
// (default /output), one image.png per instance id.
//
// SPDX-License-Identifier: MIT
import { inflateSync, deflateSync, constants as zlibConstants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const W = 1280;
const H = 720;

// ---- CRC32 (PNG chunk checksums) ----
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

// ---- PNG decoding to RGBA ----
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodePng(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47 || buf.readUInt32BE(4) !== 0x0d0a1a0a) {
    throw new Error('not a PNG');
  }
  let pos = 8;
  let width = 0, height = 0, bitDepth = 0, colorType = 0;
  let plte = null, trns = null;
  const idat = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      if (bitDepth !== 8) throw new Error('unsupported bit depth ' + bitDepth);
    } else if (type === 'PLTE') {
      plte = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    pos += 12 + len;
  }
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : 1;
  const rowBytes = width * bpp;
  const raw = inflateSync(Buffer.concat(idat));
  // Unfilter into a packed buffer of width*height*bpp bytes.
  const packed = Buffer.alloc(rowBytes * height);
  let src = 0;
  for (let y = 0; y < height; y++) {
    const f = raw[src++];
    const row = packed.subarray(y * rowBytes, (y + 1) * rowBytes);
    const prev = y > 0 ? packed.subarray((y - 1) * rowBytes, y * rowBytes) : null;
    for (let x = 0; x < rowBytes; x++) {
      const v = raw[src++];
      const left = x >= bpp ? row[x - bpp] : 0;
      const up = prev ? prev[x] : 0;
      const upLeft = (x >= bpp && prev) ? prev[x - bpp] : 0;
      let r;
      if (f === 0) r = v;
      else if (f === 1) r = v + left;
      else if (f === 2) r = v + up;
      else if (f === 3) r = v + ((left + up) >> 1);
      else r = v + paeth(left, up, upLeft);
      row[x] = r & 0xff;
    }
  }
  // Expand to RGBA.
  const rgba = Buffer.alloc(width * height * 4);
  if (colorType === 6) {
    packed.copy(rgba);
  } else if (colorType === 2) {
    for (let i = 0, j = 0; i < packed.length; i += 3, j += 4) {
      rgba[j] = packed[i]; rgba[j + 1] = packed[i + 1]; rgba[j + 2] = packed[i + 2]; rgba[j + 3] = 255;
    }
  } else if (colorType === 0) {
    for (let i = 0, j = 0; i < packed.length; i++, j += 4) {
      rgba[j] = packed[i]; rgba[j + 1] = packed[i]; rgba[j + 2] = packed[i]; rgba[j + 3] = 255;
    }
  } else if (colorType === 4) {
    for (let i = 0, j = 0; i < packed.length; i += 2, j += 4) {
      rgba[j] = packed[i]; rgba[j + 1] = packed[i]; rgba[j + 2] = packed[i]; rgba[j + 3] = packed[i + 1];
    }
  } else if (colorType === 3) {
    if (!plte) throw new Error('palette PNG without PLTE');
    for (let i = 0, j = 0; i < packed.length; i++, j += 4) {
      const idx = packed[i] * 3;
      rgba[j] = plte[idx]; rgba[j + 1] = plte[idx + 1]; rgba[j + 2] = plte[idx + 2];
      rgba[j + 3] = trns && i < trns.length ? trns[packed[i]] : 255;
    }
  } else {
    throw new Error('unsupported colour type ' + colorType);
  }
  return { width, height, rgba };
}

// ---- Pixel analysis ----
function analyse(rgba) {
  const n = rgba.length / 4;
  let grey = true;
  let opaque = true;
  const seen = new Map();
  for (let i = 0; i < rgba.length; i += 4) {
    const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2], a = rgba[i + 3];
    if (r !== g || g !== b) grey = false;
    if (a !== 255) opaque = false;
    if (seen.size <= 256) {
      const key = ((r * 256 + g) * 256 + b) * 256 + a;
      if (!seen.has(key)) seen.set(key, seen.size);
    }
  }
  return { grey, opaque, distinct: seen.size, palette: seen };
}

// ---- Per-scanline brute-force filter choice ----
// For every row, all five PNG filters are computed and scored two ways:
//   * SAD: sum of |signed filtered byte| (cheap, good for flat areas);
//   * ENT: histogram peakedness, sum c*log2(c) over the row's byte values
//     (an entropy proxy; the most peaked distribution deflates smallest).
// The best row under each score is kept, giving two filtered versions of
// the image; the caller deflates both and keeps the smaller result.
// Fixed-filter versions (one filter for every row) are ALSO tried by the
// caller: on screenshots with large flat areas, filter 0 (None) routinely
// beats per-row adaptive filtering, because identical raw rows give the
// LZ77 matcher long cross-row matches that filter switching destroys
// (measured on practice: i001 12,358 vs 14,377; i002 52,216 vs 58,234;
// i007 60,833 vs 78,486 bytes of IDAT).
const LOG2C = (() => {
  const t = new Float64Array(8192);
  for (let i = 1; i < t.length; i++) t[i] = i * Math.log2(i);
  return t;
})();

function filterRows(pixels, width, height, bpp) {
  const rowBytes = width * bpp;
  const outs = [Buffer.alloc((rowBytes + 1) * height), Buffer.alloc((rowBytes + 1) * height)];
  const scratch = [];
  for (let f = 0; f < 5; f++) scratch.push(Buffer.alloc(rowBytes));
  const zero = Buffer.alloc(rowBytes);
  const hist = new Uint32Array(256);
  for (let y = 0; y < height; y++) {
    const row = pixels.subarray(y * rowBytes, (y + 1) * rowBytes);
    const prev = y > 0 ? pixels.subarray((y - 1) * rowBytes, y * rowBytes) : zero;
    let bestSadF = 0, bestSad = Infinity;
    let bestEntF = 0, bestEnt = -Infinity;
    for (let f = 0; f < 5; f++) {
      const dst = scratch[f];
      let sad = 0;
      hist.fill(0);
      for (let x = 0; x < rowBytes; x++) {
        const v = row[x];
        const left = x >= bpp ? row[x - bpp] : 0;
        const up = prev[x];
        const upLeft = x >= bpp ? prev[x - bpp] : 0;
        let pred;
        if (f === 0) pred = 0;
        else if (f === 1) pred = left;
        else if (f === 2) pred = up;
        else if (f === 3) pred = (left + up) >> 1;
        else pred = paeth(left, up, upLeft);
        const d = (v - pred) & 0xff;
        dst[x] = d;
        sad += d >= 128 ? 256 - d : d;
        hist[d]++;
      }
      let ent = 0;
      for (let k = 0; k < 256; k++) ent += LOG2C[hist[k]];
      if (sad < bestSad) { bestSad = sad; bestSadF = f; }
      if (ent > bestEnt) { bestEnt = ent; bestEntF = f; }
    }
    for (let v = 0; v < 2; v++) {
      const f = v === 0 ? bestSadF : bestEntF;
      const o = y * (rowBytes + 1);
      outs[v][o] = f;
      scratch[f].copy(outs[v], o + 1);
    }
  }
  return outs;
}

// One filter for every row (used as extra candidates; see note above).
function fixedFilter(pixels, width, height, bpp, f) {
  const rowBytes = width * bpp;
  const out = Buffer.alloc((rowBytes + 1) * height);
  const zero = Buffer.alloc(rowBytes);
  for (let y = 0; y < height; y++) {
    const row = pixels.subarray(y * rowBytes, (y + 1) * rowBytes);
    const prev = y > 0 ? pixels.subarray((y - 1) * rowBytes, y * rowBytes) : zero;
    const o = y * (rowBytes + 1);
    out[o] = f;
    for (let x = 0; x < rowBytes; x++) {
      const v = row[x];
      const left = x >= bpp ? row[x - bpp] : 0;
      const up = prev[x];
      const upLeft = x >= bpp ? prev[x - bpp] : 0;
      let pred = 0;
      if (f === 1) pred = left;
      else if (f === 2) pred = up;
      else if (f === 3) pred = (left + up) >> 1;
      else if (f === 4) pred = paeth(left, up, upLeft);
      out[o + 1 + x] = (v - pred) & 0xff;
    }
  }
  return out;
}

// ---- Candidate encodings ----
// Each candidate: { colorType, plte, trns, pixels, bpp, filtered } where
// filtered is [sadBest, entBest]: two filter-byte-prefixed scanline
// buffers, one per row-scoring rule, each ready for deflate; pixels is
// the unfiltered pixel data (for the fixed-filter variants).
function buildCandidates(rgba, info) {
  const px = W * H;
  const candidates = [];
  if (info.distinct <= 256) {
    // Palette path: indices in first-seen order.
    const idx = Buffer.alloc(px);
    for (let p = 0, i = 0; p < rgba.length; p += 4, i++) {
      const key = ((rgba[p] * 256 + rgba[p + 1]) * 256 + rgba[p + 2]) * 256 + rgba[p + 3];
      idx[i] = info.palette.get(key);
    }
    const plte = Buffer.alloc(info.distinct * 3);
    const trns = Buffer.alloc(info.distinct);
    let hasAlpha = false;
    for (const [key, pos] of info.palette) {
      plte[pos * 3] = (key / 16777216) & 0xff;
      plte[pos * 3 + 1] = (key / 65536) & 0xff;
      plte[pos * 3 + 2] = (key / 256) & 0xff;
      trns[pos] = key & 0xff;
      if ((key & 0xff) !== 255) hasAlpha = true;
    }
    candidates.push({
      colorType: 3,
      plte,
      trns: hasAlpha ? trns : null,
      pixels: idx,
      bpp: 1,
      filtered: filterRows(idx, W, H, 1),
    });
  }
  if (info.grey) {
    // Grey (or grey+alpha) path: one byte per pixel, two with alpha.
    if (info.opaque) {
      const g = Buffer.alloc(px);
      for (let p = 0, i = 0; p < rgba.length; p += 4, i++) g[i] = rgba[p];
      candidates.push({ colorType: 0, plte: null, trns: null, pixels: g, bpp: 1, filtered: filterRows(g, W, H, 1) });
    } else {
      const ga = Buffer.alloc(px * 2);
      for (let p = 0, i = 0; p < rgba.length; p += 4, i += 2) {
        ga[i] = rgba[p]; ga[i + 1] = rgba[p + 3];
      }
      candidates.push({ colorType: 4, plte: null, trns: null, pixels: ga, bpp: 2, filtered: filterRows(ga, W, H, 2) });
    }
  }
  if (info.distinct > 256 && !info.grey) {
    // Direct RGB / RGBA path.
    if (info.opaque) {
      const rgb = Buffer.alloc(px * 3);
      for (let p = 0, i = 0; p < rgba.length; p += 4, i += 3) {
        rgb[i] = rgba[p]; rgb[i + 1] = rgba[p + 1]; rgb[i + 2] = rgba[p + 2];
      }
      candidates.push({ colorType: 2, plte: null, trns: null, pixels: rgb, bpp: 3, filtered: filterRows(rgb, W, H, 3) });
    } else {
      candidates.push({ colorType: 6, plte: null, trns: null, pixels: rgba, bpp: 4, filtered: filterRows(rgba, W, H, 4) });
    }
  }
  return candidates;
}

function encodePng(width, height, cand, idat) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = cand.colorType;
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter method
  ihdr[12] = 0; // no interlace
  const parts = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr)];
  if (cand.plte) parts.push(chunk('PLTE', cand.plte));
  if (cand.trns) parts.push(chunk('tRNS', cand.trns));
  parts.push(chunk('IDAT', idat));
  parts.push(chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

function compressImage(rgba) {
  const info = analyse(rgba);
  const candidates = buildCandidates(rgba, info);
  let best = null;
  const strategies = [zlibConstants.Z_DEFAULT_STRATEGY, zlibConstants.Z_FILTERED];
  const tryIdat = (cand, filtered, strategy) => {
    const idat = deflateSync(filtered, { level: 9, memLevel: 9, strategy });
    const png = encodePng(W, H, cand, idat);
    if (!best || png.length < best.length) best = png;
  };
  for (const cand of candidates) {
    for (const filtered of cand.filtered) {
      for (const strategy of strategies) tryIdat(cand, filtered, strategy);
    }
    // Fixed-filter variants (default strategy only): filter 0 in particular
    // wins big on flat screenshots (see note on filterRows).
    for (let f = 0; f < 5; f++) {
      tryIdat(cand, fixedFilter(cand.pixels, W, H, cand.bpp, f), zlibConstants.Z_DEFAULT_STRATEGY);
    }
  }
  return best;
}

// ---- Main: one run over the whole set ----
const INPUT = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(INPUT).sort()) {
  const src = join(INPUT, id, 'image.png');
  const { width, height, rgba } = decodePng(readFileSync(src));
  if (width !== W || height !== H) throw new Error(id + ': unexpected size ' + width + 'x' + height);
  const png = compressImage(rgba);
  const dir = join(OUTPUT, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'image.png'), png);
}
