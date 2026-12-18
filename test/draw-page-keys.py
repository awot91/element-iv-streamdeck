#!/usr/bin/env python3
"""Draws the Modes Page keys: "Modes", which opens the Modes page, and "Back", which leaves it.

    python3 test/draw-page-keys.py [com.awot.element-iv.sdPlugin]

The other keys are cut from artwork (test/extract-icons.py). These two symbols are drawn here,
the way that script draws the one symbol it makes itself (four_tiles, for Mode keys): white
to grey from top to bottom, with a soft shadow, on the empty dark tile it cut out
(imgs/actions/mode/inactive@2x.png): 64 px across on a key without a title, as that symbol, and
56 px and higher up on a key with one, as the Set Volume and EQ Profile symbols (the Mode
keys' own shrinks to 47 px, which is small for a symbol with no title of its own to help). The drawings are Tabler Icons' "adjustments"
(sliders) and "arrow-back-up" (MIT), at the weight of the plugin's own symbols.

For each key, in imgs/actions/page/: the finished key without a title, with one, and with one of
two lines (modes@2x.png, modes-titled@2x.png, modes-titled2@2x.png, ...), the symbol alone for the Look options
(...-glyph@2x.png), and once, the action-list icon (icon.png, icon@2x.png) and the 72 px key
the manifest names (modes-titled.png).
"""
import sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFilter

plugin = Path(sys.argv[1] if len(sys.argv) > 1 else Path(__file__).resolve().parent.parent / "com.awot.element-iv.sdPlugin")
out = plugin / "imgs" / "actions" / "page"
out.mkdir(parents=True, exist_ok=True)

PX = 144
K = 8  # drawn K times larger, then scaled down: smooth edges
TILE = Image.open(plugin / "imgs" / "actions" / "mode" / "inactive@2x.png").convert("RGBA")
assert TILE.size == (PX, PX), TILE.size

# Where a symbol goes: its outer size in px and its centre.
UNTITLED = (64, (72, 72))
TITLED = (56, (72, 64))
TITLED2 = (40, (72, 46))  # above a title of two lines, as the Mode keys' (38 px at 72, 46)
WEIGHT = 0.093  # stroke width / symbol size, as the outlines of that symbol

# The drawings on Tabler's 24-unit grid: (strokes, circles, arcs, extent).
#   strokes: polylines [(x, y), ...]; circles: (cx, cy, r); arcs: (cx, cy, r, from°, to°), clockwise
#   from three o'clock (Pillow's angles); extent: the grid box the drawing fills (x0, y0, x1, y1).
SLIDERS = (
    [[(6, 4), (6, 8)], [(6, 12), (6, 20)], [(12, 4), (12, 14)], [(12, 18), (12, 20)], [(18, 4), (18, 5)], [(18, 9), (18, 20)]],
    [(6, 10, 2), (12, 16, 2), (18, 7, 2)],
    [],
    (4, 4, 20, 20),
)
BACK = (
    [[(9, 14), (5, 10), (9, 6)], [(5, 10), (16, 10)], [(16, 18), (15, 18)]],
    [],
    [(16, 14, 4, 270, 90)],
    (5, 6, 20, 18),
)


def mask(drawing, size, centre):
    """The drawing as an alpha mask (0..1), `size` px across its longer side with the stroke."""
    strokes, circles, arcs, (gx0, gy0, gx1, gy1) = drawing
    width = WEIGHT * size
    unit = (size - width) / max(gx1 - gx0, gy1 - gy0)
    cx, cy = centre
    ox, oy = cx - (gx0 + gx1) / 2 * unit, cy - (gy0 + gy1) / 2 * unit
    at = lambda x, y: ((ox + x * unit) * K, (oy + y * unit) * K)
    w = width * K
    big = Image.new("L", (PX * K, PX * K), 0)
    d = ImageDraw.Draw(big)
    dot = lambda p: d.ellipse([p[0] - w / 2, p[1] - w / 2, p[0] + w / 2, p[1] + w / 2], fill=255)  # round caps and joins
    for line in strokes:
        points = [at(*p) for p in line]
        d.line(points, fill=255, width=round(w))
        for p in points:
            dot(p)
    for x, y, r in circles:
        (px, py), R = at(x, y), r * unit * K
        d.ellipse([px - R - w / 2, py - R - w / 2, px + R + w / 2, py + R + w / 2], outline=255, width=round(w))
    for x, y, r, start, end in arcs:
        (px, py), R = at(x, y), r * unit * K
        d.arc([px - R - w / 2, py - R - w / 2, px + R + w / 2, py + R + w / 2], start, end, fill=255, width=round(w))
    small = big.resize((PX, PX), Image.LANCZOS)
    return small


def colours():
    """White to grey from top to bottom, over the middle half of the key (four_tiles, dark tile)."""
    top, bottom = np.array([226.0, 230, 238]), np.array([158.0, 160, 173])
    y = np.clip((np.linspace(0, 1, PX)[:, None, None] - 0.25) / 0.5, 0, 1)
    return np.broadcast_to(top + (bottom - top) * y, (PX, PX, 3))


def key(drawing, size, centre):
    """(the finished key, the symbol alone)."""
    m_img = mask(drawing, size, centre)
    m = np.asarray(m_img).astype(float)[..., None] / 255
    shadow = np.asarray(m_img.filter(ImageFilter.GaussianBlur(2.1))).astype(float)[..., None] / 255
    shadow = np.roll(shadow, 2, axis=0)  # a little below, as if lit from above
    tile = np.asarray(TILE).astype(float)
    rgb = tile[..., :3] * (1 - shadow * 0.3)
    rgb = rgb * (1 - m) + colours() * m
    finished = np.dstack([rgb, tile[..., 3:]]).round().astype(np.uint8)
    alone = np.dstack([colours(), m * 255]).round().astype(np.uint8)
    return Image.fromarray(finished, "RGBA"), Image.fromarray(alone, "RGBA")


def tile_only(img):
    """The key cut at the tile's edge and centred on a square, for the small list icon."""
    a = np.asarray(img)[..., 3]
    ys, xs = np.where(a > 250)
    box = img.crop((xs.min(), ys.min(), xs.max() + 1, ys.max() + 1))
    side = max(box.size)
    square = Image.new("RGBA", (side, side), (0, 0, 0, 0))
    square.paste(box, ((side - box.width) // 2, (side - box.height) // 2))
    return square


for name, drawing in (("modes", SLIDERS), ("back", BACK)):
    for suffix, (size, centre) in (("", UNTITLED), ("-titled", TITLED), ("-titled2", TITLED2)):
        finished, alone = key(drawing, size, centre)
        finished.save(out / f"{name}{suffix}@2x.png")
        alone.save(out / f"{name}{suffix}-glyph@2x.png")
        if name == "modes" and suffix == "-titled":
            finished.resize((72, 72), Image.LANCZOS).save(out / f"{name}{suffix}.png")  # the manifest's: Modes, titled
        if name == "modes" and suffix == "":
            icon = tile_only(finished)
            icon.resize((40, 40), Image.LANCZOS).save(out / "icon@2x.png")
            icon.resize((20, 20), Image.LANCZOS).save(out / "icon.png")

print("wrote", len(list(out.glob("*.png"))), "files in", out)
