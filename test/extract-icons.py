#!/usr/bin/env python3
"""Cut the plugin's icons out of the icon sheet (test/icons-source.jpg).

The sheet is the artwork as supplied: four rows of key tiles (5, 6, 5 and 5 of
them, in the order listed in TILES) with a label under each. This script only
crops; it does not redraw anything. What it adds is an alpha channel, so the flat
sheet background outside each tile becomes transparent (the tiles' glows are
kept). The tiles also serve as the icons in the Stream Deck app's action list,
so what you drag onto a key is what the key shows, and each symbol is lifted off
its tile once more for the key-background options.

    python3 test/extract-icons.py com.awot.element-iv.sdPlugin [test/icons-source.jpg]

The plugin's own icon (marketplace and category icon) is cut from a second sheet of the
same layout, test/icons-source-plugin.jpg, when that file exists: only its last tile (the
Element IV itself) is used, every key keeps its tile from the main sheet.

The one exception to "only crops" is the Scene key, which the sheet does not have: its symbol
(a clapperboard) is drawn at the end of this script, on the EQ profile's two tiles with their
own drawing taken off.
"""
import sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageChops, ImageDraw, ImageFilter

plugin = Path(sys.argv[1] if len(sys.argv) > 1 else "com.awot.element-iv.sdPlugin")
source = Path(sys.argv[2] if len(sys.argv) > 2 else Path(__file__).with_name("icons-source.jpg"))
out = plugin / "imgs"

sheet = Image.open(source).convert("RGB")
A = np.asarray(sheet).astype(float)
LUM = A.mean(axis=2)
H, W = LUM.shape
# Sheet background: the median colour of the outer border.
BG = np.median(np.concatenate([A[:4].reshape(-1, 3), A[-4:].reshape(-1, 3), A[:, :4].reshape(-1, 3), A[:, -4:].reshape(-1, 3)]), axis=0)

TILES = [
    ["volume", "headphones", "speakers", "usb", "optical"],
    ["unmuted", "muted", "loudness-off", "loudness-on", "crossfeed-off", "crossfeed-on"],
    ["dac-fast", "dac-slow", "dac-min", "led-on", "led-off"],
    ["profile-off", "profile-on", "set-volume", "send-json", "plugin"],
]


# ---- Finding the tiles ----------------------------------------------------------
# A tile's rim is a long straight line, so it dominates the edge-strength profile of the
# sheet (mean |gradient| across the other axis). Each rim shows as a close pair of peaks
# (its outer and inner edge); tiles are rims about one tile size apart. All tiles in a row
# share their top/bottom and all tiles in a column their left/right, so the boxes are
# consistent across the sheet.
def edge_fraction(block, axis):
    """Per row (axis=0) or column (axis=1): the fraction of pixels sitting on a sharp edge.
    A rim gives a high fraction whatever its brightness; text and symbols give a low one."""
    if axis == 0:
        g = np.abs(block[2:] - block[:-2]) / 2
        return np.concatenate([[0], (g > 6).mean(axis=1), [0]])
    g = np.abs(block[:, 2:] - block[:, :-2]) / 2
    return np.concatenate([[0], (g > 6).mean(axis=0), [0]])


def rims(profile, frac=0.4, gap=12):
    """(lo, hi) of each rim in an edge-fraction profile: runs above `frac` of its peak."""
    thr = profile.max() * frac
    groups = []
    for i, v in enumerate(profile):
        if v <= thr:
            continue
        if groups and i - groups[-1][-1] <= gap:
            groups[-1].append(i)
        else:
            groups.append([i])
    return [(g[0], g[-1]) for g in groups]


def tile_spans(profile, count=None):
    """Outer extents (lo, hi) of the tiles along one axis."""
    r = rims(profile)
    gaps = [b[0] - a[0] for a, b in zip(r, r[1:])]
    big = [g for g in gaps if g > len(profile) * 0.08]
    size = int(np.median(big))
    spans, i = [], 0
    while i < len(r):
        j = next((j for j in range(i + 1, len(r)) if abs(r[j][1] - r[i][0] - size) <= size * 0.08), None)
        if j is None:
            i += 1
            continue
        spans.append((r[i][0], r[j][1]))
        i = j + 1
    return spans if count is None else spans[:count]


# Rows are read off the right-hand third of the sheet, which every row's last tile crosses
# but the left-aligned headings do not.
ROWS = tile_spans(edge_fraction(LUM[:, int(W * 0.66):], 0), len(TILES))
assert len(ROWS) == len(TILES), f"found {len(ROWS)} tile rows, expected {len(TILES)}: {ROWS}"
BOXES = {}
for names, (top, bottom) in zip(TILES, ROWS):
    cols = tile_spans(edge_fraction(LUM[top + 30:bottom - 30], 1), len(names))
    assert len(cols) == len(names), f"row {top}-{bottom}: found {len(cols)} tiles, expected {len(names)}: {cols}"
    for name, (left, right) in zip(names, cols):
        BOXES[name] = (left, top, right, bottom)


def corner_radius(box):
    """Radius of the rounded corners: how far in along the diagonal the tile starts, scaled."""
    x0, y0, x1, y1 = box
    outside = np.median([LUM[y0 - 4, x0 - 4], LUM[y0 - 4, x1 + 4], LUM[y1 + 4, x0 - 4], LUM[y1 + 4, x1 + 4]])
    radii = []
    for (sx, sy, dx, dy) in ((x0, y0, 1, 1), (x1, y0, -1, 1), (x0, y1, 1, -1), (x1, y1, -1, -1)):
        for k in range(0, 120):
            if LUM[sy + dy * k, sx + dx * k] > outside + 15:
                radii.append(k / (1 - 1 / np.sqrt(2)))
                break
    return int(round(np.median(radii))) if radii else 40


TILE = int(np.median([b[2] - b[0] for b in BOXES.values()]))
RADII = {name: corner_radius(b) for name, b in BOXES.items()}
CORNER = int(np.median(list(RADII.values())))
MARGIN = max(12, int(TILE * 0.07))  # sheet kept around each tile (its glow)
print(f"tiles ≈ {TILE} px wide, corner radius ≈ {CORNER} px (per tile: {sorted(set(RADII.values()))}), margin {MARGIN} px")
for name, box in BOXES.items():
    print(f"{name:14s} {box} {box[2] - box[0]}x{box[3] - box[1]}")


# ---- Symbols alone (for the key-background options) ---------------------------------
# The symbol lifted off its tile, RGBA on transparent, so the plugin can put it on black,
# a colour, the Stream Deck app's key background or a picture. Each tile class has its own
# rule for "this pixel belongs to the symbol, not the tile"; the tile's own fill colour is
# measured from its corners (inside the rim, away from the symbol).
CLASS = {
    "dark": ["unmuted", "loudness-off", "crossfeed-off", "dac-fast", "dac-slow", "dac-min", "led-off", "profile-off", "set-volume", "send-json"],
    "amber": ["headphones", "speakers", "usb", "loudness-on", "crossfeed-on", "led-on", "profile-on"],
    "teal": ["optical"],
    "red": ["muted"],
}


def fill_colour(box):
    x0, y0, x1, y1 = box
    k = int(TILE * 0.12)
    samples = np.concatenate([A[y0 + k:y0 + 2 * k, x0 + k:x0 + 2 * k].reshape(-1, 3), A[y1 - 2 * k:y1 - k, x1 - 2 * k:x1 - k].reshape(-1, 3),
                              A[y0 + k:y0 + 2 * k, x1 - 2 * k:x1 - k].reshape(-1, 3), A[y1 - 2 * k:y1 - k, x0 + k:x0 + 2 * k].reshape(-1, 3)])
    return np.median(samples, axis=0)


def glyph_alpha(kind, region, fill):
    r, g, b = region[..., 0], region[..., 1], region[..., 2]
    minc, maxc = region.min(axis=2), region.max(axis=2)
    fmax, fmin = fill.max(), fill.min()
    if kind == "dark":
        return np.clip((maxc - (fmax + 28)) / 50, 0, 1)
    if kind == "amber":
        return np.clip((minc - (fmin + 70)) / 110, 0, 1)
    if kind == "teal":
        return np.maximum(np.clip((minc - (fmin + 70)) / 110, 0, 1), np.clip(((r - g) - 70) / 80, 0, 1))
    if kind == "red":
        return np.clip((minc - (fmin + 55)) / 120, 0, 1)
    raise ValueError(kind)




# ---- Smaller drawings ------------------------------------------------------------
# On every key tile the drawing alone is made smaller (72 %) and lifted a little, the
# tile around it untouched, so the key's label sits under the drawing instead of on it
# (and, on the keys without a label, the drawing is centred).
# The drawing (with its interiors and its glow) is lifted off as a patch, the tile is
# filled in behind it from its own surrounding fill, and the patch goes back scaled with
# its centre at the given height. The Volume tile and the plugin's own icon carry no label
# and are left as they are.
DRAWING_SCALE = 0.72
DRAWING_CENTRE_Y = 0.44
SMALLER_DRAWING = {name: (DRAWING_SCALE, DRAWING_CENTRE_Y) for names in CLASS.values() for name in names}
# Keys that carry no label (the picture alone says what is live): the LED drawing sits in
# the middle of the tile instead, and the Output and Input tiles are left exactly as drawn
# on the sheet (full-size picture, already centred).
SMALLER_DRAWING.update({"led-on": (DRAWING_SCALE, 0.5), "led-off": (DRAWING_SCALE, 0.5)})
for name in ("headphones", "speakers", "usb", "optical"):
    del SMALLER_DRAWING[name]


def lift_drawing(box, kind):
    """Takes the drawing off a tile: (the tile filled in behind it, the drawing as RGBA, its centre)."""
    from scipy.ndimage import binary_fill_holes, gaussian_filter
    x0, y0, x1, y1 = box
    region = A[y0:y1, x0:x1].copy()
    h, w = region.shape[:2]
    fill = fill_colour(box)
    inset = int(TILE * 0.06)
    interior = rounded_mask((w, h), (inset, inset, w - inset, h - inset), max(CORNER - inset, 4))
    alpha = glyph_alpha(kind, region, fill) * interior
    dilate = lambda m, k: np.asarray(Image.fromarray((m > 0).astype(np.uint8) * 255, "L").filter(ImageFilter.MaxFilter(k))) > 0
    # the drawing itself: its outline plus whatever it encloses (ear cushions, cones, dials)
    core = binary_fill_holes(dilate(alpha > 0.03, 5)) & (interior > 0.5)
    core = core & ~(dilate(~core, 5) & ~(alpha > 0.03))  # undo the dilation at the outer edge

    def estimate(mask):
        """The tile's fill under the drawing: a smooth surface (quadratic in x and y, which
        follows the tiles' lift and gradient) fitted to the untouched part of the tile."""
        keep = (~dilate(mask, 21)) & (interior > 0.5)
        yy, xx = np.mgrid[0:h, 0:w]
        u, v = (xx - w / 2) / w, (yy - h / 2) / h
        basis = np.stack([np.ones_like(u), u, v, u * u, v * v, u * v], axis=-1)
        out = np.empty_like(region)
        for c in range(3):
            coef, *_ = np.linalg.lstsq(basis[keep], region[..., c][keep], rcond=None)
            out[..., c] = basis @ coef
        return np.clip(out, 0, 255)

    # what to fill in: the drawing, then also its halo (where the tile differs from the fill
    # estimated without the drawing), found in a second pass
    mask = dilate(core, 21) & (interior > 0.5)
    filled = estimate(mask)
    # (the residual is smoothed so thin texture such as a grid does not count, only wide halos)
    residual = gaussian_filter(np.abs(region - filled).max(axis=2), 5)
    mask = (mask | ((residual > 14) & dilate(mask, 61))) & (interior > 0.5)
    filled = estimate(mask)
    soft = np.clip(gaussian_filter(mask.astype(float), 3), 0, 1) * interior
    cleaned = region * (1 - soft[..., None]) + filled * soft[..., None]
    # the patch: original pixels inside the drawing, the glow's own soft alpha around it
    patch_alpha = np.maximum(alpha, core.astype(float))
    a_safe = np.maximum(patch_alpha, 1e-3)[..., None]
    rgb = np.where(core[..., None] | (alpha[..., None] >= 0.98), region, np.clip(fill + (region - fill) / a_safe, 0, 255))
    patch = Image.fromarray(np.dstack([rgb, patch_alpha * 255]).round().astype(np.uint8), "RGBA")
    ys, xs = np.nonzero(core)
    return cleaned, patch, ((xs.min() + xs.max()) / 2, (ys.min() + ys.max()) / 2)


def shrink_drawing(box, kind, factor, centre_y):
    x0, y0, x1, y1 = box
    cleaned, patch, (bx, by) = lift_drawing(box, kind)
    h, w = cleaned.shape[:2]
    small = patch.resize((int(round(w * factor)), int(round(h * factor))), Image.LANCZOS)
    canvas = Image.fromarray(np.dstack([cleaned, np.full((h, w), 255.0)]).round().astype(np.uint8), "RGBA")
    canvas.alpha_composite(small, (int(round(w / 2 - bx * factor)), int(round(h * centre_y - by * factor))))
    A[y0:y1, x0:x1] = np.asarray(canvas).astype(float)[..., :3]


# ---- Cutting ----------------------------------------------------------------------
def save(img, rel, size):
    """Write rel.png at `size` and rel@2x.png at double size."""
    path = out / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    img.resize((2 * size, 2 * size), Image.LANCZOS).save(f"{path}@2x.png")
    img.resize((size, size), Image.LANCZOS).save(f"{path}.png")


def rounded_mask(size, box, radius):
    """Anti-aliased mask of a rounded rectangle (box in canvas pixels), 0..1."""
    s = 4
    m = Image.new("L", (size[0] * s, size[1] * s), 0)
    ImageDraw.Draw(m).rounded_rectangle([v * s for v in box], radius=radius * s, fill=255)
    return np.asarray(m.resize(size, Image.LANCZOS)).astype(float) / 255


def square(rgba_region):
    """Centre an RGBA region on a square transparent canvas."""
    h, w = rgba_region.shape[:2]
    side = max(w, h)
    canvas = Image.new("RGBA", (side, side), (0, 0, 0, 0))
    canvas.paste(Image.fromarray(rgba_region, "RGBA"), ((side - w) // 2, (side - h) // 2))
    return canvas


def cut_tile(box):
    """A tile plus its glow as RGBA: opaque inside the rounded tile, glow-weighted alpha outside."""
    x0, y0, x1, y1 = box
    m = MARGIN
    region = A[y0 - m:y1 + m, x0 - m:x1 + m]
    h, w = region.shape[:2]
    # Label and heading text can sit inside the margin, bathed in the glow. Text is sharp
    # and much brighter than the smooth halo around it: pixels well above the local level
    # (median over 41 px, wider than a bold heading), grown by 2 px for their anti-aliased edges, are painted over with
    # that local level, i.e. with the glow that is there.
    region = region.copy()
    local = np.dstack([np.asarray(Image.fromarray(region[..., c].astype(np.uint8), "L").filter(ImageFilter.MedianFilter(41))) for c in range(3)]).astype(float)
    text = np.asarray(Image.fromarray(((region.mean(axis=2) - local.mean(axis=2)) > 18).astype(np.uint8) * 255, "L").filter(ImageFilter.MaxFilter(5))) > 0
    tile_alpha = rounded_mask((w, h), (m - 3, m - 3, w - m + 3, h - m + 3), CORNER)
    outside = tile_alpha < 0.5
    # The paint is the glow the text covers, continued smoothly from the glow around it:
    # the text pixels are relaxed to the mean of their neighbours (a Laplace fill) from a
    # start interpolated along their rows. A wide median would reach into the tile's rim
    # and tint the paint; the row median would miss how the glow fades sideways.
    mask = text & outside
    if mask.any():
        ys, xs = np.nonzero(mask)
        y0_, y1_, x0_ = max(ys.min() - 8, 0), min(ys.max() + 9, h), max(xs.min() - 8, 0)
        x1_ = min(xs.max() + 9, w)
        sub, sm = region[y0_:y1_, x0_:x1_].copy(), mask[y0_:y1_, x0_:x1_]
        for y in np.nonzero(sm.any(axis=1))[0]:
            keep = ~sm[y]
            if keep.any():
                xi = np.nonzero(keep)[0]
                for c in range(3):
                    sub[y, sm[y], c] = np.interp(np.nonzero(sm[y])[0], xi, sub[y, xi, c])
        for _ in range(300):
            nb = (np.roll(sub, 1, 0) + np.roll(sub, -1, 0) + np.roll(sub, 1, 1) + np.roll(sub, -1, 1)) / 4
            sub[sm] = nb[sm]
        region[y0_:y1_, x0_:x1_] = sub
    diff = np.abs(region - BG).max(axis=2)
    # Outside the tile only coloured light counts as glow; grey text remnants stay out.
    chroma = region.max(axis=2) - region.min(axis=2)
    glow_alpha = np.clip((diff - 6) / 40, 0, 1) * np.clip((chroma - 8) / 20, 0, 1)
    alpha = np.maximum(tile_alpha, glow_alpha)
    a_safe = np.maximum(alpha, 1e-3)[..., None]
    rgb = np.where(alpha[..., None] >= 0.999, region, np.clip(BG + (region - BG) / a_safe, 0, 255))
    return square(np.dstack([rgb, alpha * 255]).round().astype(np.uint8))


def tile_only(box):
    """The tile cut exactly at its edge, square, corners transparent (for the small list icons)."""
    x0, y0, x1, y1 = box
    side = max(x1 - x0, y1 - y0)
    region = A[y0:y0 + side, x0:x0 + side]
    alpha = rounded_mask((side, side), (0, 0, side, side), CORNER)
    return Image.fromarray(np.dstack([region, alpha * 255]).round().astype(np.uint8), "RGBA")


KEYS = {
    "actions/volume/key": "volume",
    "actions/volume/encoder": "volume",
    "actions/output/headphones": "headphones",
    "actions/output/speakers": "speakers",
    "actions/input/usb": "usb",
    "actions/input/optical": "optical",
    "actions/mute/unmuted": "unmuted",
    "actions/mute/muted": "muted",
    "actions/loudness/off": "loudness-off",
    "actions/loudness/on": "loudness-on",
    "actions/crossfeed/off": "crossfeed-off",
    "actions/crossfeed/on": "crossfeed-on",
    "actions/dac-filter/fast": "dac-fast",
    "actions/dac-filter/slow": "dac-slow",
    "actions/dac-filter/minphase": "dac-min",
    "actions/led/on": "led-on",
    "actions/led/off": "led-off",
    "actions/profile/inactive": "profile-off",
    "actions/profile/active": "profile-on",
    "actions/set-volume/key": "set-volume",
    "actions/send-json/key": "send-json",
}
# The EQ profile's tiles without their drawing, for the Scene key (see the end of the script).
# The fill is smooth by nature, so a wide blur inside the rim takes out what is left of the drawing.
def blank_tile(box, kind):
    from scipy.ndimage import gaussian_filter
    cleaned = lift_drawing(box, kind)[0]
    h, w = cleaned.shape[:2]
    inset = TILE * 0.13
    inside = gaussian_filter(rounded_mask((w, h), (inset, inset, w - inset, h - inset), CORNER * 0.6), 6)[..., None]
    return cleaned * (1 - inside) + gaussian_filter(cleaned, (16, 16, 0)) * inside


BLANK = {name: blank_tile(BOXES[name], kind) for name, kind in (("profile-off", "dark"), ("profile-on", "amber"))}

for name, (factor, centre_y) in SMALLER_DRAWING.items():
    shrink_drawing(BOXES[name], {k: v for v, ks in CLASS.items() for k in ks}[name], factor, centre_y)

tiles = {name: cut_tile(box) for name, box in BOXES.items()}
for rel, name in KEYS.items():
    save(tiles[name], rel, 72)


# ---- The plugin's own icon --------------------------------------------------------
PLUGIN_SHEET = Path(__file__).with_name("icons-source-plugin.jpg")


def plugin_tile_from(path):
    """The last tile of another sheet with this layout, cut like the others: (tile with
    its glow, tile alone). The sheet's own grid is found the same way; the cutting
    functions read the module's sheet arrays, so those are swapped in for the call."""
    global A, LUM, BG
    saved = A, LUM, BG
    A = np.asarray(Image.open(path).convert("RGB")).astype(float)
    LUM = A.mean(axis=2)
    BG = np.median(np.concatenate([A[:4].reshape(-1, 3), A[-4:].reshape(-1, 3), A[:, :4].reshape(-1, 3), A[:, -4:].reshape(-1, 3)]), axis=0)
    try:
        rows = tile_spans(edge_fraction(LUM[:, int(W * 0.66):], 0), len(TILES))
        assert len(rows) == len(TILES), f"{path}: found {len(rows)} tile rows, expected {len(TILES)}"
        top, bottom = rows[-1]
        cols = tile_spans(edge_fraction(LUM[top + 30:bottom - 30], 1), len(TILES[-1]))
        assert len(cols) == len(TILES[-1]), f"{path}: last row has {len(cols)} tiles, expected {len(TILES[-1])}"
        left, right = cols[-1]
        box = (left, top, right, bottom)
        print(f"plugin icon from {path.name}: tile {box} {right - left}x{bottom - top}")
        # the tile alone, cut exactly at its edge on all four sides (the label under it is
        # closer than on the main sheet), centred on a square
        alone = np.dstack([A[top:bottom, left:right], rounded_mask((right - left, bottom - top), (0, 0, right - left, bottom - top), CORNER) * 255])
        return cut_tile(box), square(alone.round().astype(np.uint8))
    finally:
        A, LUM, BG = saved


if PLUGIN_SHEET.exists():
    plugin_tile, plugin_tile_alone = plugin_tile_from(PLUGIN_SHEET)
else:
    plugin_tile, plugin_tile_alone = tiles["plugin"], tile_only(BOXES["plugin"])
save(plugin_tile, "plugin/marketplace", 256)

# Action-list icons: one state stands for each action, the same tile as on the key.
LIST_ICONS = {
    "actions/volume/icon": "volume",
    "actions/output/icon": "headphones",
    "actions/input/icon": "usb",
    "actions/mute/icon": "unmuted",
    "actions/loudness/icon": "loudness-on",
    "actions/crossfeed/icon": "crossfeed-on",
    "actions/dac-filter/icon": "dac-fast",
    "actions/led/icon": "led-on",
    "actions/profile/icon": "profile-on",
    "actions/set-volume/icon": "set-volume",
    "actions/send-json/icon": "send-json",
    "plugin/category-icon": "plugin",
}
for rel, name in LIST_ICONS.items():
    save(plugin_tile_alone if name == "plugin" else tile_only(BOXES[name]), rel, 28 if rel.endswith("category-icon") else 20)


# ---- Symbols alone (for the key-background options) ---------------------------------
def cut_glyph_only(box, kind):
    x0, y0, x1, y1 = box
    m = MARGIN
    region = A[y0 - m:y1 + m, x0 - m:x1 + m]
    h, w = region.shape[:2]
    fill = fill_colour(box)
    alpha = glyph_alpha(kind, region, fill)
    inset = int(TILE * 0.03) + 6   # never the tile's rim: keep to the interior
    alpha *= rounded_mask((w, h), (m + inset, m + inset, w - m - inset, h - m - inset), max(CORNER - inset, 4))
    a_safe = np.maximum(alpha, 1e-3)[..., None]
    rgb = np.where(alpha[..., None] >= 0.98, region, np.clip(fill + (region - fill) / a_safe, 0, 255))
    return square(np.dstack([rgb, alpha * 255]).round().astype(np.uint8))


kind_of = {name: kind for kind, names in CLASS.items() for name in names}
for rel, name in KEYS.items():
    if name in kind_of and not rel.startswith("actions/volume/"):
        cut_glyph_only(BOXES[name], kind_of[name]).resize((144, 144), Image.LANCZOS).save(out / (rel + "-glyph@2x.png"))



# ---- The Scene key ------------------------------------------------------------------
# A clapperboard in the manner of the other symbols: near-white with a glow on the lit tile,
# grey on the dark one, a soft shadow under it. Same width and height on the tile as theirs.
def clapperboard(w, h):
    """Mask (0..1) of the symbol on a w × h tile."""
    k = 6
    size = 0.43 * w * k  # width of the board
    left, top = (w * k - size) / 2, h * k * DRAWING_CENTRE_Y - size * 0.43
    at = lambda x, y: (left + x * size, top + y * size)
    mask = Image.new("L", (w * k, h * k), 0)
    # the board, in outline like most of the other symbols
    ImageDraw.Draw(mask).rounded_rectangle([at(0, 0.36), at(1, 0.9)], radius=0.1 * size, outline=255, width=round(0.085 * size))
    # the clapper: a striped bar, open by a few degrees on its hinge at the left
    bar = Image.new("L", mask.size, 0)
    d = ImageDraw.Draw(bar)
    d.rounded_rectangle([at(0, 0.135), at(1, 0.305)], radius=0.045 * size, fill=255)
    for i in range(3):
        x = 0.2 + i * 0.27
        d.polygon([at(x, 0.12), at(x + 0.115, 0.12), at(x + 0.035, 0.32), at(x - 0.08, 0.32)], fill=0)
    bar = bar.rotate(13, resample=Image.BICUBIC, center=at(0.03, 0.3))
    mask = ImageChops.lighter(mask, bar)
    return np.asarray(mask.resize((w, h), Image.LANCZOS)).astype(float) / 255


def scene_tile(blank, lit):
    h, w = blank.shape[:2]
    mask = clapperboard(w, h)[..., None]
    blur = lambda m, r: np.asarray(Image.fromarray((m[..., 0] * 255).astype(np.uint8), "L").filter(ImageFilter.GaussianBlur(r))).astype(float)[..., None] / 255
    shade = np.roll(blur(mask, 5), 5, axis=0) * (0.35 if lit else 0.3)
    img = blank * (1 - shade)
    if lit:
        img = img + (np.array([255, 226, 160]) - img) * blur(mask, 11) * 0.5
    y = np.linspace(0, 1, h)[:, None, None]
    top, bottom = (np.array([255.0, 255, 252]), np.array([250.0, 240, 222])) if lit else (np.array([133.0, 135, 148]), np.array([103.0, 105, 118]))
    return img * (1 - mask) + (top + (bottom - top) * np.clip((y - 0.25) / 0.4, 0, 1)) * mask


for state, name, lit in (("inactive", "profile-off", False), ("active", "profile-on", True)):
    x0, y0, x1, y1 = BOXES[name]
    A[y0:y1, x0:x1] = np.clip(scene_tile(BLANK[name], lit), 0, 255)  # from here on a tile like any other
    save(cut_tile(BOXES[name]), f"actions/scene/{state}", 72)
    cut_glyph_only(BOXES[name], kind_of[name]).resize((144, 144), Image.LANCZOS).save(out / f"actions/scene/{state}-glyph@2x.png")
    if lit:
        save(tile_only(BOXES[name]), "actions/scene/icon", 20)

print("wrote", len(list(out.rglob("*.png"))), "files under", out)
