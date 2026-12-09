// Background image for the Volume dial's touch-strip segment (200 × 100 px).
//
// Options: the Stream Deck app's own touch-strip background (the slice under this
// dial), black, a dark tile like the keys, a solid colour, or a picture of the user's.

import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { appBackgroundFile } from "./app-profiles.js";
import { blank, crop, encodePng, loadRaster, parseHexColor, resizeCover, toDataUrl } from "./raster.js";

export const STRIP_W = 200;
export const STRIP_H = 100;
export const STRIP_SEGMENTS = 4;
const MAX_IMAGE_BYTES = 1.5 * 1024 * 1024;

const dataUrl = (buf, mime) => `data:${mime};base64,${buf.toString("base64")}`;

/** A flat colour over the whole strip segment. */
export function solidBackground(hex) {
  const rgb = parseHexColor(hex) ?? [0, 0, 0];
  return toDataUrl(blank(STRIP_W, STRIP_H, [...rgb, 255]));
}

/** Fully transparent: whatever the app draws underneath shows through. */
export function transparentBackground() {
  return toDataUrl(blank(STRIP_W, STRIP_H));
}

/** The look of the plugin's key tiles: dark rounded tile with a soft lift and a hairline rim. */
export function tileBackground() {
  const inset = 3, radius = 14, rim = 1.5;
  const x0 = inset, y0 = inset, x1 = STRIP_W - inset, y1 = STRIP_H - inset;
  const cx = STRIP_W / 2, cy = STRIP_H * 0.35;
  const sdf = (x, y) => {
    const qx = Math.abs(x - (x0 + x1) / 2) - ((x1 - x0) / 2 - radius);
    const qy = Math.abs(y - (y0 + y1) / 2) - ((y1 - y0) / 2 - radius);
    const ox = Math.max(qx, 0), oy = Math.max(qy, 0);
    return Math.hypot(ox, oy) + Math.min(Math.max(qx, qy), 0) - radius;
  };
  const img = blank(STRIP_W, STRIP_H, [0, 0, 0, 255]);
  for (let y = 0; y < STRIP_H; y++) {
    for (let x = 0; x < STRIP_W; x++) {
      const d = sdf(x + 0.5, y + 0.5);
      if (d > 0.5) continue;
      const edge = Math.min(1, 0.5 - d);
      const r = Math.hypot((x - cx) / STRIP_W, (y - cy) / STRIP_H);
      const lift = Math.max(0, 1 - r * 1.6);
      let c = [40 + 14 * lift, 40 + 14 * lift, 46 + 14 * lift];
      const rimMix = Math.max(0, Math.min(1, (d + rim) / rim));
      c = c.map((v, i) => v + ([70, 70, 80][i] - v) * rimMix);
      const o = (y * STRIP_W + x) * 4;
      img.data[o] = Math.round(c[0] * edge); img.data[o + 1] = Math.round(c[1] * edge); img.data[o + 2] = Math.round(c[2] * edge); img.data[o + 3] = 255;
    }
  }
  return toDataUrl(img);
}

const MIME = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".svg": "image/svg+xml", ".webp": "image/webp" };

export function cleanPath(file) {
  let p = String(file ?? "").trim().replace(/^C:\\fakepath\\/i, "");
  try { p = decodeURIComponent(p); } catch {}
  return p;
}

/** A picture chosen in the property inspector. PNG/JPEG are fitted to the segment; other types pass through. */
export async function imageBackground(file) {
  const p = cleanPath(file);
  if (!p) throw new Error("No picture chosen");
  const ext = path.extname(p).toLowerCase();
  const mime = MIME[ext];
  if (!mime) throw new Error(`Unsupported picture type ${ext || "(none)"}; use PNG, JPEG, GIF, SVG or WebP`);
  const info = await stat(p).catch(() => null);
  if (!info?.isFile()) throw new Error(`Picture not found: ${p}`);
  if (info.size > MAX_IMAGE_BYTES) throw new Error(`Picture is ${(info.size / 1048576).toFixed(1)} MB; keep it under 1.5 MB (the strip shows 200 × 100 px)`);
  if (ext === ".png" || ext === ".jpg" || ext === ".jpeg") {
    return toDataUrl(resizeCover(await loadRaster(p), STRIP_W, STRIP_H));
  }
  return dataUrl(await readFile(p), mime);
}

/** The slice of the app's touch-strip background under dial `column`; transparent when none is set. */
export async function appBackground(ctx) {
  const file = await appBackgroundFile({ ...ctx, controller: "Encoder", row: 0 });
  if (!file) return { value: transparentBackground(), file: null };
  const info = await stat(file).catch(() => null);
  if (!info) return { value: transparentBackground(), file: null };
  const key = `${file}:${info.mtimeMs}:${ctx.column}`;
  if (!appCache.has(key)) {
    let img = await loadRaster(file);
    if (img.width !== STRIP_W * STRIP_SEGMENTS || img.height !== STRIP_H) img = resizeCover(img, STRIP_W * STRIP_SEGMENTS, STRIP_H);
    if (appCache.size >= 16) appCache.clear(); // enough for every dial on a few pages
    appCache.set(key, toDataUrl(crop(img, ctx.column * STRIP_W, 0, STRIP_W, STRIP_H)));
  }
  return { value: appCache.get(key), file };
}

const cache = new Map();
const appCache = new Map();

/**
 * The `bg` pixmap value for a dial's settings:
 *   { background: "app"|"black"|"tile"|"color"|"image", bgColor, bgImage }
 * `ctx` = { pluginDir, actionUuid, column, deviceId, settings } for the "app" option.
 */
export async function backgroundFor(settings = {}, ctx = {}) {
  const kind = settings.background ?? "app";
  if (kind === "app") return (await appBackground(ctx)).value;
  if (kind === "tile") return cache.get("tile") ?? cache.set("tile", tileBackground()).get("tile");
  if (kind === "color") {
    const key = `color:${settings.bgColor ?? ""}`;
    return cache.get(key) ?? cache.set(key, solidBackground(settings.bgColor)).get(key);
  }
  if (kind === "image") {
    const file = cleanPath(settings.bgImage);
    const info = await stat(file).catch(() => null);
    const key = `image:${file}:${info?.mtimeMs ?? 0}`;
    if (!cache.has(key)) cache.set(key, await imageBackground(file));
    return cache.get(key);
  }
  return cache.get("black") ?? cache.set("black", solidBackground("#000000")).get("black");
}

export { encodePng };
