// Checks for the key/strip look pipeline: app-profile lookup, raster ops, key images.
// Run from the repo root: node test/looks.mjs
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const pluginSrc = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../com.awot.element-iv.sdPlugin");
const { encodePng, loadRaster, blank, crop, resizeCover, over, tinted } = await import(pathToFileURL(path.join(pluginSrc, "bin/raster.js")));
const { appBackgroundFile } = await import(pathToFileURL(path.join(pluginSrc, "bin/app-profiles.js")));
const { backgroundFor, STRIP_W, STRIP_H } = await import(pathToFileURL(path.join(pluginSrc, "bin/strip-background.js")));
const { keyImageFor } = await import(pathToFileURL(path.join(pluginSrc, "bin/key-image.js")));
const { PNG } = await import(pathToFileURL(path.join(pluginSrc, "node_modules/pngjs/lib/png.js")));

const decode = (dataUrl) => {
  assert.match(dataUrl, /^data:image\/png;base64,/);
  const png = PNG.sync.read(Buffer.from(dataUrl.split(",")[1], "base64"));
  return { width: png.width, height: png.height, data: Buffer.from(png.data) };
};
const px = (img, x, y) => [...img.data.subarray((y * img.width + x) * 4, (y * img.width + x) * 4 + 4)];

// A fake <StreamDeck> folder: Plugins/<plugin> (where the plugin thinks it lives) and ProfilesV3.
const root = await mkdtemp(path.join(os.tmpdir(), "sd-"));
const pluginDir = path.join(root, "Plugins", "com.awot.element-iv.sdPlugin");
await mkdir(pluginDir, { recursive: true });
const prof = path.join(root, "ProfilesV3", "ABC.sdProfile");
const pageA = path.join(prof, "Profiles", "PAGE-A");
const pageB = path.join(prof, "Profiles", "PAGE-B");
await mkdir(path.join(pageA, "Images"), { recursive: true });
await mkdir(path.join(pageB, "Images"), { recursive: true });
await mkdir(path.join(prof, "Images"), { recursive: true });

// Strip backgrounds: device-wide one is red; page A overrides with 4 coloured segments.
const solid = (w, h, rgb) => encodePng(blank(w, h, [...rgb, 255]));
await writeFile(path.join(prof, "Images", "strip.png"), solid(800, 100, [200, 0, 0]));
const seg = blank(800, 100);
const colours = [[10, 20, 30], [40, 50, 60], [70, 80, 90], [100, 110, 120]];
for (let x = 0; x < 800; x++) for (let y = 0; y < 100; y++) { const c = colours[Math.floor(x / 200)]; const o = (y * 800 + x) * 4; seg.data[o] = c[0]; seg.data[o + 1] = c[1]; seg.data[o + 2] = c[2]; seg.data[o + 3] = 255; }
await writeFile(path.join(pageA, "Images", "strip.png"), encodePng(seg));
// Key background (page A): a 400 × 200 picture, left half green, right half blue.
const keys = blank(400, 200);
for (let x = 0; x < 400; x++) for (let y = 0; y < 200; y++) { const o = (y * 400 + x) * 4; keys.data[o + 1] = x < 200 ? 200 : 0; keys.data[o + 2] = x < 200 ? 0 : 200; keys.data[o + 3] = 255; }
await writeFile(path.join(pageA, "Images", "keys.png"), encodePng(keys));

const volumeAction = (settings) => ({ Actions: [{ UUID: "com.awot.element-iv.volume", Settings: settings }] });
await writeFile(path.join(prof, "manifest.json"), JSON.stringify({
  Device: { Model: "20GBD9901", UUID: "@(1)[4057/132/TEST]" },
  Pages: { Current: "page-b", Pages: ["page-a", "page-b"] },
  Backgrounds: { Encoder: "Images/strip.png" },
}));
await writeFile(path.join(pageA, "manifest.json"), JSON.stringify({
  Controllers: [
    { Type: "Keypad", Background: "Images/keys.png", Actions: { "3,1": { UUID: "com.awot.element-iv.input", Settings: { background: "app" } } } },
    { Type: "Encoder", Background: "Images/strip.png", Actions: { "1,0": volumeAction({ background: "app", mode: "auto" }) } },
  ],
}));
await writeFile(path.join(pageB, "manifest.json"), JSON.stringify({
  Controllers: [
    { Type: "Keypad", Actions: {} },
    { Type: "Encoder", Actions: { "1,0": volumeAction({ background: "app", mode: "Headphone" }) } },
  ],
}));

try {
  // ---- app-profiles: page chosen by settings match beats the "current" page when both hold the dial
  const ctxA = { pluginDir, controller: "Encoder", actionUuid: "com.awot.element-iv.volume", column: 1, deviceId: "@(1)[4057/132/TEST]", settings: { background: "app", mode: "auto" } };
  assert.equal(await appBackgroundFile(ctxA), path.join(pageA, "Images", "strip.png"), "page A's own strip background");
  const ctxB = { ...ctxA, settings: { background: "app", mode: "Headphone" } };
  assert.equal(await appBackgroundFile(ctxB), path.join(prof, "Images", "strip.png"), "page B has no strip background of its own → the device-wide one");
  const ctxNone = { ...ctxA, column: 3, settings: {} };
  assert.equal(await appBackgroundFile(ctxNone), path.join(prof, "Images", "strip.png"), "unknown slot → current page → device-wide background");
  assert.equal(await appBackgroundFile({ ...ctxA, controller: "Keypad", column: 3, row: 1, actionUuid: "com.awot.element-iv.input" }), path.join(pageA, "Images", "keys.png"));
  assert.equal(await appBackgroundFile({ ...ctxA, controller: "Keypad", column: 0, row: 0, actionUuid: "com.awot.element-iv.mute", settings: {} }), null, "no key background anywhere for the current page");
  console.log("ok  app-profiles: finds the page by slot, settings and current page; falls back to the device-wide background");

  // ---- strip: the slice under dial 1 is page A's second segment colour
  const stripCtx = { pluginDir, actionUuid: "com.awot.element-iv.volume", column: 1, deviceId: "@(1)[4057/132/TEST]", settings: { background: "app", mode: "auto" } };
  const slice = decode(await backgroundFor({ background: "app" }, stripCtx));
  assert.deepEqual([slice.width, slice.height], [STRIP_W, STRIP_H]);
  assert.deepEqual(px(slice, 5, 5), [40, 50, 60, 255]);
  assert.deepEqual(px(slice, 199, 99), [40, 50, 60, 255]);
  const none = decode(await backgroundFor({ background: "app" }, { ...stripCtx, column: 3, settings: {} }));
  assert.deepEqual(px(none, 0, 0), [200, 0, 0, 255], "device-wide red strip when the page has none");
  const transparent = decode(await backgroundFor({ background: "app" }, { pluginDir: path.join(root, "nowhere", "a", "b", "x"), actionUuid: "com.awot.element-iv.volume", column: 0 }));
  assert.equal(px(transparent, 10, 10)[3], 0, "no app files at all → transparent");
  assert.deepEqual(px(decode(await backgroundFor({ background: "color", bgColor: "#336699" })), 1, 1), [0x33, 0x66, 0x99, 255]);
  console.log("ok  strip: app background slice per dial, device-wide fallback, transparent when the app has none");

  // ---- keys: symbol on black / colour / app slice / own picture
  const glyph = path.join(pluginSrc, "imgs/actions/input/optical-glyph@2x.png");
  const black = decode(await keyImageFor({ background: "black" }, 0, { glyph }, {}));
  assert.deepEqual([black.width, black.height], [144, 144]);
  assert.deepEqual(px(black, 2, 2), [0, 0, 0, 255]);
  const centre = px(black, 72, 68); // the optical port's red light
  assert.ok(centre[0] > 150 && centre[1] < 120, `symbol drawn on top (got ${centre})`);
  const col = decode(await keyImageFor({ background: "color", bgColor: "#ff8800" }, 0, { glyph }, {}));
  assert.deepEqual(px(col, 2, 2), [255, 136, 0, 255]);
  const keyCtx = { pluginDir, actionUuid: "com.awot.element-iv.input", column: 3, row: 1, deviceId: "@(1)[4057/132/TEST]", settings: { background: "app" } };
  const app = decode(await keyImageFor({ background: "app" }, 0, { glyph }, keyCtx));
  assert.deepEqual(px(app, 2, 2), [0, 0, 200, 255], "key (3,1) sits in the blue half of the app's key background");
  const noApp = decode(await keyImageFor({ background: "app" }, 0, { glyph }, { ...keyCtx, column: 0, row: 0, actionUuid: "com.awot.element-iv.mute", settings: {} }));
  assert.equal(px(noApp, 2, 2)[3], 0, "no key background in the app → transparent around the symbol");
  assert.equal(await keyImageFor({ background: "tile" }, 0, { glyph }, {}), null, "plugin's own key → no image override");
  assert.equal(await keyImageFor({ background: "own" }, 1, { glyph }, {}), null, "own picture but none chosen for this state → plugin's image");
  const ownFile = path.join(root, "mine.png");
  await writeFile(ownFile, solid(300, 100, [9, 8, 7]));
  const own = decode(await keyImageFor({ background: "own", img1: ownFile }, 1, { glyph }, {}));
  assert.deepEqual([own.width, own.height], [144, 144]);
  assert.deepEqual(px(own, 72, 72), [9, 8, 7, 255], "own picture is cropped to a square and scaled");
  await assert.rejects(keyImageFor({ background: "own", img0: path.join(root, "missing.png") }, 0, { glyph }, {}), /not found/);
  console.log("ok  keys: symbol on black / colour / the app's key background slice; own picture per state; plugin's own tiles untouched");

  // ---- keys: off its tile, a symbol can take the tile's colour along
  /** Green and blue of everything drawn, as a share of its red: [1, 1] is white or grey. */
  const cast = (img) => {
    const sum = [0, 0, 0];
    for (let i = 0; i < img.data.length; i += 4) for (let c = 0; c < 3; c++) sum[c] += img.data[i + c];
    return [sum[1] / sum[0], sum[2] / sum[0]];
  };
  const near = (got, want, what) => assert.ok(got.every((v, i) => Math.abs(v - want[i]) < 0.03), `${what}: ${got.map((v) => v.toFixed(2))}, expected about ${want.map((v) => v.toFixed(2))}`);
  const speaker = path.join(pluginSrc, "imgs/actions/mute/muted-glyph@2x.png");
  const red = "#ff3b47";
  const plain = decode(await keyImageFor({ background: "black" }, 1, { glyph: speaker }, {}));
  assert.ok(cast(plain).every((v) => v > 0.85), `without a tint the symbol is as drawn (${cast(plain)})`);
  const inRed = decode(await keyImageFor({ background: "black" }, 1, { glyph: speaker, tint: red }, {}));
  near(cast(inRed), [0x3b / 0xff, 0x47 / 0xff], "the muted speaker on black");
  assert.deepEqual(px(inRed, 2, 2), [0, 0, 0, 255], "the background is not coloured");
  for (let i = 3; i < plain.data.length; i += 4) assert.equal(inRed.data[i], plain.data[i]); // every pixel as opaque as before
  const lit = (img) => { let n = 0; for (let i = 0; i < img.data.length; i += 4) if (Math.max(img.data[i], img.data[i + 1], img.data[i + 2]) > 40) n++; return n; };
  assert.ok(Math.abs(lit(inRed) - lit(plain)) < lit(plain) * 0.05, "the same shape, light and shade and all");
  const onBlue = decode(await keyImageFor({ background: "color", bgColor: "#000040" }, 1, { glyph: speaker, tint: red }, {}));
  assert.deepEqual(px(onBlue, 2, 2), [0, 0, 0x40, 255]);
  assert.ok(cast(onBlue)[0] < 0.3, "in colour on a colour of the user's as well");
  // the app's background: a tinted and a plain symbol on the same key are two pictures
  const tintCtx = { ...keyCtx, actionUuid: "com.awot.element-iv.mute" };
  const appPlain = await keyImageFor({ background: "app" }, 1, { glyph: speaker }, tintCtx);
  const appRed = await keyImageFor({ background: "app" }, 1, { glyph: speaker, tint: red }, tintCtx);
  assert.notEqual(appRed, appPlain, "the tint is part of what is remembered for the app's background");
  assert.equal(await keyImageFor({ background: "app" }, 1, { glyph: speaker }, tintCtx), appPlain, "and asking again for the plain one gives the plain one");
  assert.equal(await keyImageFor({ background: "tile" }, 1, { glyph: speaker, tint: red }, {}), null, "the plugin's own key has its colour already");
  console.log("ok  keys: a symbol with a tint is drawn in that colour on black, on a colour and on the app's background; never on the plugin's own key");

  // ---- raster ops
  const big = blank(10, 10, [1, 2, 3, 255]);
  const small = resizeCover(big, 4, 2);
  assert.deepEqual([small.width, small.height], [4, 2]);
  assert.deepEqual(px(small, 3, 1), [1, 2, 3, 255]);
  const c = crop(big, 8, 8, 4, 4);
  assert.deepEqual(px(c, 1, 1), [1, 2, 3, 255]);
  assert.deepEqual(px(c, 3, 3), [0, 0, 0, 0], "outside the source is transparent");
  const dst = blank(1, 1, [0, 0, 0, 255]);
  over(dst, blank(1, 1, [255, 255, 255, 128]));
  assert.deepEqual(px(dst, 0, 0), [128, 128, 128, 255]);
  const round = await loadRaster(ownFile);
  assert.deepEqual([round.width, round.height], [300, 100]);
  const greys = blank(2, 1, [128, 128, 128, 200]);
  greys.data.set([255, 255, 255, 255], 4);
  const amber = tinted(greys, [255, 166, 43]);
  assert.deepEqual(px(amber, 1, 0), [255, 166, 43, 255], "white takes the colour whole");
  assert.deepEqual(px(amber, 0, 0), [128, 83, 22, 200], "grey takes half of it, and is as transparent as before");
  assert.deepEqual(px(greys, 0, 0), [128, 128, 128, 200], "the picture it was made from is left alone");
  console.log("ok  raster: cover-resize, crop, alpha-over, tint, PNG round trip");

  console.log("\nall look checks passed");
} finally {
  await rm(root, { recursive: true, force: true });
}
