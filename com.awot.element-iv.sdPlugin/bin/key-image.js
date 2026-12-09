// Key images for the settings keys: the symbol lifted off its tile, drawn on the
// background the user chose (black, the Stream Deck app's key background, a colour,
// a picture), or a picture of the user's own per state.
//
// The tile is what shows a key's state by colour. Where the symbol is the same drawing in
// both states, the key gives it a tint for the state that counts, and off its tile the
// symbol is drawn in that colour.
//
// Settings: { background: "tile"|"black"|"app"|"color"|"image"|"own", bgColor, bgImage, img0, img1, img2 }
// "tile" (the default) means the plugin's own key images, untouched.

import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { appBackgroundFile } from "./app-profiles.js";
import { blank, crop, loadRaster, over, parseHexColor, resizeCover, tinted, toDataUrl } from "./raster.js";
import { cleanPath } from "./strip-background.js";

export const KEY_PX = 144; // @2x; the app scales it to the key
const KEY_COLUMNS = 4, KEY_ROWS = 2; // Stream Deck +
const MAX_IMAGE_BYTES = 3 * 1024 * 1024;

const glyphCache = new Map();
const tileCache = new Map();
const rasterCache = new Map();
const appKeyCache = new Map(); // finished keys on the app's background: asked for again every few seconds

async function cachedRaster(file) {
  const info = await stat(file).catch(() => null);
  if (!info?.isFile()) throw new Error(`Picture not found: ${file}`);
  if (info.size > MAX_IMAGE_BYTES) throw new Error(`Picture is ${(info.size / 1048576).toFixed(1)} MB; keep it under 3 MB`);
  const key = `${file}:${info.mtimeMs}`;
  if (!rasterCache.has(key)) {
    if (rasterCache.size > 40) rasterCache.clear();
    rasterCache.set(key, await loadRaster(file));
  }
  return rasterCache.get(key);
}

/** The symbol alone: as it was drawn, or in the colour `tint` ("#rrggbb"). */
async function glyph(file, tint) {
  const key = tint ? `${file}|${tint}` : file;
  if (!glyphCache.has(key)) {
    const rgb = tint ? parseHexColor(tint) : null;
    if (tint && !rgb) throw new Error(`No colour: ${tint}`);
    glyphCache.set(key, rgb ? tinted(await glyph(file), rgb) : await loadRaster(file));
  }
  return glyphCache.get(key);
}

/** One of the plugin's own key images, as it is. */
async function ownKey(file) {
  if (!tileCache.has(file)) tileCache.set(file, `data:image/png;base64,${(await readFile(file)).toString("base64")}`);
  return tileCache.get(file);
}

/** The slice of the app's key background under key (column,row). */
async function appKeySlice(file, ctx) {
  const img = await cachedRaster(file);
  // The app's picture spans the whole key area; take this key's cell of it.
  const cw = img.width / KEY_COLUMNS, ch = img.height / KEY_ROWS;
  const cell = crop(img, Math.round(ctx.column * cw), Math.round(ctx.row * ch), Math.round(cw), Math.round(ch));
  return resizeCover(cell, KEY_PX, KEY_PX);
}

/**
 * Data URL for one state of a key, or null to show the image named in the manifest.
 * `files` = { glyph, tile, tint }: the symbol alone, the plugin's own key where that is not the
 * one in the manifest (the Mode key has more looks than a manifest can name), and the colour
 * the symbol has in this state when it stands without its tile (none: as it was drawn).
 * `ctx` = { pluginDir, actionUuid, column, row, deviceId, settings }.
 */
export async function keyImageFor(settings = {}, stateIndex = 0, { glyph: glyphFile, tile, tint } = {}, ctx = {}) {
  const pluginsOwn = tile ? await ownKey(tile) : null;
  const kind = settings.background ?? "tile";
  if (kind === "own") {
    const file = cleanPath(settings[`img${stateIndex}`]);
    if (!file) return pluginsOwn; // no picture for this state
    return toDataUrl(resizeCover(await cachedRaster(file), KEY_PX, KEY_PX));
  }
  if (kind === "tile" || !glyphFile) return pluginsOwn;
  if (kind === "app") {
    const file = await appBackgroundFile({ ...ctx, controller: "Keypad" });
    const key = `${file}:${file ? (await stat(file).catch(() => null))?.mtimeMs : ""}:${ctx.column},${ctx.row}:${glyphFile}:${tint ?? ""}`;
    if (!appKeyCache.has(key)) {
      const base = file ? await appKeySlice(file, ctx) : blank(KEY_PX, KEY_PX); // transparent: the app's own background shows
      if (appKeyCache.size >= 64) appKeyCache.clear();
      appKeyCache.set(key, toDataUrl(over(base, await glyph(glyphFile, tint))));
    }
    return appKeyCache.get(key);
  }
  let base;
  if (kind === "black") base = blank(KEY_PX, KEY_PX, [0, 0, 0, 255]);
  else if (kind === "color") base = blank(KEY_PX, KEY_PX, [...(parseHexColor(settings.bgColor) ?? [0, 0, 0]), 255]);
  else if (kind === "image") base = resizeCover(await cachedRaster(cleanPath(settings.bgImage) || "(none)"), KEY_PX, KEY_PX);
  else return pluginsOwn;
  over(base, await glyph(glyphFile, tint));
  return toDataUrl(base);
}

/** True when the look depends on the app's files and should be re-checked now and then. */
export const followsApp = (settings = {}) => (settings.background ?? "tile") === "app";

export { path };
