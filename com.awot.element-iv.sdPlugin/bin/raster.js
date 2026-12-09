// Small RGBA raster toolkit: decode PNG/JPEG (pure JS), encode PNG, crop, cover-resize,
// alpha-over. Enough to build key and strip images inside Stream Deck's bundled Node,
// which has no image library.

import { readFile } from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";
import { PNG } from "pngjs";
import jpeg from "jpeg-js";

/** @typedef {{ width: number, height: number, data: Buffer }} Raster  RGBA, 4 bytes per pixel */

const CRC_TABLE = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

/** @returns {Buffer} PNG bytes for an RGBA raster */
export function encodePng({ width, height, data }) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter: none
    data.copy(raw, y * (stride + 1) + 1, y * stride, y * stride + stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw, { level: 6 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

export const toDataUrl = (raster) => `data:image/png;base64,${encodePng(raster).toString("base64")}`;

/** Decode a PNG or JPEG file into RGBA. */
export async function loadRaster(file) {
  const ext = path.extname(file).toLowerCase();
  const bytes = await readFile(file);
  if (ext === ".png" || bytes.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))) {
    const png = PNG.sync.read(bytes);
    return { width: png.width, height: png.height, data: Buffer.from(png.data) };
  }
  if (ext === ".jpg" || ext === ".jpeg" || (bytes[0] === 0xff && bytes[1] === 0xd8)) {
    const img = jpeg.decode(bytes, { useTArray: true, formatAsRGBA: true, maxMemoryUsageInMB: 256 });
    return { width: img.width, height: img.height, data: Buffer.from(img.data.buffer, img.data.byteOffset, img.data.byteLength) };
  }
  throw new Error(`Unsupported picture type ${ext || "(none)"}; use PNG or JPEG`);
}

export function blank(width, height, rgba = [0, 0, 0, 0]) {
  const data = Buffer.alloc(width * height * 4);
  if (rgba.some((v) => v)) for (let i = 0; i < data.length; i += 4) { data[i] = rgba[0]; data[i + 1] = rgba[1]; data[i + 2] = rgba[2]; data[i + 3] = rgba[3]; }
  return { width, height, data };
}

export function crop(src, x0, y0, width, height) {
  const out = blank(width, height);
  for (let y = 0; y < height; y++) {
    const sy = y0 + y;
    if (sy < 0 || sy >= src.height) continue;
    for (let x = 0; x < width; x++) {
      const sx = x0 + x;
      if (sx < 0 || sx >= src.width) continue;
      src.data.copy(out.data, (y * width + x) * 4, (sy * src.width + sx) * 4, (sy * src.width + sx) * 4 + 4);
    }
  }
  return out;
}

/** Scale so the source covers width × height (centre crop), bilinear. */
export function resizeCover(src, width, height) {
  const scale = Math.max(width / src.width, height / src.height);
  const sw = width / scale, sh = height / scale;
  const ox = (src.width - sw) / 2, oy = (src.height - sh) / 2;
  const out = blank(width, height);
  const d = src.data;
  for (let y = 0; y < height; y++) {
    const fy = Math.min(src.height - 1, Math.max(0, oy + (y + 0.5) / scale - 0.5));
    const y0 = Math.floor(fy), y1 = Math.min(src.height - 1, y0 + 1), wy = fy - y0;
    for (let x = 0; x < width; x++) {
      const fx = Math.min(src.width - 1, Math.max(0, ox + (x + 0.5) / scale - 0.5));
      const x0 = Math.floor(fx), x1 = Math.min(src.width - 1, x0 + 1), wx = fx - x0;
      const o = (y * width + x) * 4;
      for (let c = 0; c < 4; c++) {
        const p00 = d[(y0 * src.width + x0) * 4 + c], p10 = d[(y0 * src.width + x1) * 4 + c];
        const p01 = d[(y1 * src.width + x0) * 4 + c], p11 = d[(y1 * src.width + x1) * 4 + c];
        out.data[o + c] = Math.round((p00 * (1 - wx) + p10 * wx) * (1 - wy) + (p01 * (1 - wx) + p11 * wx) * wy);
      }
    }
  }
  return out;
}

/** Alpha-composite `src` over `dst` in place (same size). */
export function over(dst, src) {
  const a = dst.data, b = src.data;
  for (let i = 0; i < a.length; i += 4) {
    const sa = b[i + 3] / 255;
    if (sa === 0) continue;
    const da = a[i + 3] / 255;
    const oa = sa + da * (1 - sa);
    for (let c = 0; c < 3; c++) a[i + c] = oa ? Math.round((b[i + c] * sa + a[i + c] * da * (1 - sa)) / oa) : 0;
    a[i + 3] = Math.round(oa * 255);
  }
  return dst;
}

/** `src` in one colour: every pixel keeps its light and shade and its transparency. */
export function tinted(src, [r, g, b]) {
  const data = Buffer.from(src.data);
  for (let i = 0; i < data.length; i += 4) {
    const light = (0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2]) / 255; // how bright the eye finds it
    data[i] = Math.round(r * light);
    data[i + 1] = Math.round(g * light);
    data[i + 2] = Math.round(b * light);
  }
  return { width: src.width, height: src.height, data };
}

export function parseHexColor(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex ?? "").trim());
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
