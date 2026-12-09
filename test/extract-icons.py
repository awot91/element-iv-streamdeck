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

The Mode keys have a sheet of their own, test/icons-source-modes.jpg: five symbols, a row of lit
tiles and a row of dark ones. The only thing this script draws itself is the symbol a Mode key
shows until the user picks one (four tiles), on one of that sheet's tiles with its drawing taken off.
"""
import sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFilter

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
def edge_fraction(block, axis, sharp=6):
    """Per row (axis=0) or column (axis=1): the fraction of pixels sitting on a sharp edge.
    A rim gives a high fraction whatever its brightness; text and symbols give a low one."""
    if axis == 0:
        g = np.abs(block[2:] - block[:-2]) / 2
        return np.concatenate([[0], (g > sharp).mean(axis=1), [0]])
    g = np.abs(block[:, 2:] - block[:, :-2]) / 2
    return np.concatenate([[0], (g > sharp).mean(axis=0), [0]])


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


def tile_spans(profile, count=None, frac=0.4):
    """Outer extents (lo, hi) of the tiles along one axis."""
    r = rims(profile, frac)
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
# On every key with a label the drawing alone is made smaller (72 %) and lifted a little,
# the tile around it untouched, so the label sits under the drawing instead of on it.
# The drawing (with its interiors and its glow) is lifted off as a patch, the tile is
# filled in behind it from its own surrounding fill, and the patch goes back scaled with
# its centre at the given height. Tiles without a label are left exactly as drawn on the
# sheet, full size: the keys named below, the Volume tile and the plugin's own icon.
DRAWING_SCALE = 0.72
DRAWING_CENTRE_Y = 0.44
NO_LABEL = {"headphones", "speakers", "usb", "optical", "unmuted", "muted", "led-on", "led-off"}
SMALLER_DRAWING = [name for names in CLASS.values() for name in names if name not in NO_LABEL]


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
            around = np.pad(sub, ((1, 1), (1, 1), (0, 0)), mode="edge")
            nb = (around[:-2, 1:-1] + around[2:, 1:-1] + around[1:-1, :-2] + around[1:-1, 2:]) / 4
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
    """The tile cut exactly at its edge on all four sides, centred on a square (for the small list icons)."""
    x0, y0, x1, y1 = box
    w, h = x1 - x0, y1 - y0
    return square(np.dstack([A[y0:y1, x0:x1], rounded_mask((w, h), (0, 0, w, h), CORNER) * 255]).round().astype(np.uint8))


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
for name in SMALLER_DRAWING:
    shrink_drawing(BOXES[name], {k: v for v, ks in CLASS.items() for k in ks}[name], DRAWING_SCALE, DRAWING_CENTRE_Y)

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
        return cut_tile(box), tile_only(box)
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


# ---- The Mode keys ----------------------------------------------------------------
MODES = ["game", "music", "pc", "movies", "night"]
MODE_STATES = {"active": "amber", "inactive": "dark"}  # the sheet's two rows, and the class of their tiles


def mode_boxes(img):
    """The tiles on the Mode sheet. The captions, and the black keys the tiles sit on, have edges
    as well, so only strong lines along most of a row or column count as rims here."""
    lum = np.asarray(img).astype(float).mean(axis=2)
    rows = tile_spans(edge_fraction(lum, 0, 15), frac=0.7)
    assert len(rows) == len(MODE_STATES), f"modes: found {len(rows)} tile rows, expected {len(MODE_STATES)}: {rows}"
    boxes = {}
    for state, (top, bottom) in zip(MODE_STATES, rows):
        cols = tile_spans(edge_fraction(lum[top + 60:bottom - 60], 1, 15), frac=0.7)
        assert len(cols) == len(MODES), f"modes, {state}: found {len(cols)} tiles, expected {len(MODES)}: {cols}"
        boxes.update({(symbol, state): (left, top, right, bottom) for symbol, (left, right) in zip(MODES, cols)})
    return boxes


# From here on this sheet takes the main sheet's place, scaled so that its tiles have the size
# that all the numbers above were chosen for.
sheet = Image.open(Path(__file__).with_name("icons-source-modes.jpg")).convert("RGB")
scale = TILE / np.median([x1 - x0 for x0, _, x1, _ in mode_boxes(sheet).values()])
sheet = sheet.resize((round(sheet.width * scale), round(sheet.height * scale)), Image.LANCZOS)
A = np.asarray(sheet).astype(float)
LUM, BG = A.mean(axis=2), np.zeros(3)  # around a tile is the black of the key
MODE_BOXES = mode_boxes(sheet)


# A Mode key's title is the user's, and optional. Without one the drawing is as drawn; with
# one it makes room like on every key with a label; and for a title of two lines it is
# smaller and higher still (58 %, its centre at 29 % of the tile's height).
MODE_TITLES = {"": None, "-titled": (DRAWING_SCALE, DRAWING_CENTRE_Y), "-titled2": (0.58, 0.29)}


def save_mode(symbol, state, box):
    """A Mode key for each length of title; of each the finished key and the symbol alone."""
    (out / "actions/mode" / symbol).mkdir(parents=True, exist_ok=True)
    x0, y0, x1, y1 = box
    as_drawn = A[y0:y1, x0:x1].copy()
    for suffix, room in MODE_TITLES.items():
        A[y0:y1, x0:x1] = as_drawn  # each one from the drawing itself, not from a smaller one
        if room:
            shrink_drawing(box, MODE_STATES[state], *room)
        for part, img in (("", cut_tile(box)), ("-glyph", cut_glyph_only(box, MODE_STATES[state]))):
            img.resize((144, 144), Image.LANCZOS).save(out / f"actions/mode/{symbol}/{state}{suffix}{part}@2x.png")


def blank_tile(box, kind):
    """The tile without its drawing. The fill is smooth by nature, so a wide blur inside the rim
    takes out what is left of it."""
    from scipy.ndimage import gaussian_filter
    cleaned = lift_drawing(box, kind)[0]
    h, w = cleaned.shape[:2]
    inset = TILE * 0.13
    inside = gaussian_filter(rounded_mask((w, h), (inset, inset, w - inset, h - inset), CORNER * 0.6), 6)[..., None]
    return np.clip(cleaned * (1 - inside) + gaussian_filter(cleaned, (16, 16, 0)) * inside, 0, 255)


def four_tiles(blank, lit):
    """The general symbol, one tile filled and three in outline, drawn on an empty tile in the
    manner of the others: in their colours, with a soft shadow, and a glow when lit."""
    h, w = blank.shape[:2]
    k, size = 6, 0.5 * w
    big = Image.new("L", (w * k, h * k), 0)
    for i, (x, y) in enumerate(((0, 0), (0.56, 0), (0, 0.56), (0.56, 0.56))):
        left, top = (w - size) / 2 + x * size, (h - size) / 2 + y * size
        shape = {"outline": 255, "width": round(0.085 * size * k)} if i else {"fill": 255}
        ImageDraw.Draw(big).rounded_rectangle([v * k for v in (left, top, left + 0.44 * size, top + 0.44 * size)], radius=0.11 * size * k, **shape)
    mask = big.resize((w, h), Image.LANCZOS)
    soft = lambda r: np.asarray(mask.filter(ImageFilter.GaussianBlur(r))).astype(float)[..., None] / 255
    img = blank * (1 - np.roll(soft(5), 5, axis=0) * (0.35 if lit else 0.3))
    if lit:
        img = img + (np.array([255, 226, 160]) - img) * soft(11) * 0.5
    top, bottom = (np.array([255.0, 255, 250]), np.array([255.0, 240, 220])) if lit else (np.array([226.0, 230, 238]), np.array([158.0, 160, 173]))
    y = np.clip((np.linspace(0, 1, h)[:, None, None] - 0.25) / 0.5, 0, 1)
    m = np.asarray(mask).astype(float)[..., None] / 255
    return img * (1 - m) + (top + (bottom - top) * y) * m


for state, kind in MODE_STATES.items():
    empty = blank_tile(MODE_BOXES["music", state], kind)
    for symbol in MODES:
        save_mode(symbol, state, MODE_BOXES[symbol, state])
    x0, y0, x1, y1 = box = MODE_BOXES["music", state]  # free now
    # The empty tile is the one the manifest names: it is on the key until the plugin has sent the symbol.
    A[y0:y1, x0:x1] = empty
    save(cut_tile(box), f"actions/mode/{state}", 72)
    A[y0:y1, x0:x1] = four_tiles(empty, state == "active")
    if state == "active":
        save(tile_only(box), "actions/mode/icon", 20)
    save_mode("tiles", state, box)

print("wrote", len(list(out.rglob("*.png"))), "files under", out)
