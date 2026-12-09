#!/usr/bin/env python3
"""Draws the Mode key's symbols, which the artwork sheet does not have, on its two empty tiles.

    python3 test/mode-symbols.py com.awot.element-iv.sdPlugin

Reads imgs/actions/mode/{inactive,active}@2x.png (extract-icons.py makes them) and writes, next
to them, a folder per symbol with

    {inactive,active}@2x.png                the key without a title: the symbol full size
    {inactive,active}-titled@2x.png         the key with a title: smaller and lifted, like the
                                            drawing on every other key with a label
    …-glyph@2x.png                          the symbol alone, for the key-background options

and the icon for the Stream Deck app's action list. To add a symbol: draw it here, list it in
SYMBOLS, then in MODE_SYMBOLS in bin/plugin.js and in the panel (ui/key.html).
"""
import math
import sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageChops, ImageDraw, ImageFilter

plugin = Path(sys.argv[1] if len(sys.argv) > 1 else "com.awot.element-iv.sdPlugin")
out = plugin / "imgs/actions/mode"

KEY = 144                        # a key image is this many pixels wide
TILE_W, TILE_H = 126.7, 120.5    # the tile on it, centred
TITLED = (0.72, 0.44)            # scale and height of the drawing on keys with a label, as in extract-icons.py
K = 6                            # drawn this many times larger, then scaled down


# ---- Drawing ----------------------------------------------------------------------
class Pen:
    """A black canvas to draw on in white, in units of the symbol's own width (0..1)."""

    def __init__(self, width):
        self.unit = width * TILE_W * K
        self.pad = round(0.2 * self.unit)
        side = round(self.unit) + 2 * self.pad
        self.mask = Image.new("L", (side, side), 0)

    def at(self, x, y):
        return self.pad + x * self.unit, self.pad + y * self.unit

    def polygon(self, points, fill=255):
        ImageDraw.Draw(self.mask).polygon([self.at(*p) for p in points], fill=fill)

    def dot(self, x, y, r, fill=255):
        ImageDraw.Draw(self.mask).ellipse([*self.at(x - r, y - r), *self.at(x + r, y + r)], fill=fill)

    def box(self, x0, y0, x1, y1, radius, fill=255, outline=None):
        """A rounded rectangle, filled or (outline = the line's width) in outline."""
        shape = {"fill": fill} if outline is None else {"outline": fill, "width": round(outline * self.unit)}
        ImageDraw.Draw(self.mask).rounded_rectangle([*self.at(x0, y0), *self.at(x1, y1)], radius=radius * self.unit, **shape)

    def round_polygon(self, points, radius):
        """A polygon grown by `radius`, which rounds its corners."""
        self.polygon(points)
        ImageDraw.Draw(self.mask).line([self.at(*p) for p in [*points, points[0]]], fill=255, width=round(2 * radius * self.unit))
        for p in points:
            self.dot(*p, radius)

    def turned(self, degrees, around, draw):
        """Adds what `draw(pen)` draws, turned about a point."""
        layer = Pen.__new__(Pen)
        layer.unit, layer.pad, layer.mask = self.unit, self.pad, Image.new("L", self.mask.size, 0)
        draw(layer)
        self.mask = ImageChops.lighter(self.mask, layer.mask.rotate(degrees, resample=Image.BICUBIC, center=self.at(*around)))


def curve(p0, p1, p2, p3, n=40):
    """Points along a cubic Bézier curve."""
    return [tuple((1 - t) ** 3 * a + 3 * (1 - t) ** 2 * t * b + 3 * (1 - t) * t * t * c + t ** 3 * d for a, b, c, d in zip(p0, p1, p2, p3))
            for t in (i / n for i in range(n + 1))]


def tiles(pen):
    """Four tiles, one of them filled: one way of several."""
    for i, (x, y) in enumerate(((0, 0), (0.56, 0), (0, 0.56), (0.56, 0.56))):
        pen.box(x, y, x + 0.44, y + 0.44, 0.11, outline=0.085 if i else None)


def gamepad(pen):
    right = [*curve((0.68, 0.22), (0.83, 0.22), (0.89, 0.34), (0.935, 0.555)), *curve((0.935, 0.555), (0.975, 0.745), (0.94, 0.815), (0.865, 0.815)),
             *curve((0.865, 0.815), (0.79, 0.815), (0.75, 0.755), (0.70, 0.685)), *curve((0.70, 0.685), (0.675, 0.65), (0.65, 0.635), (0.61, 0.635))]
    pen.polygon([*right, *((1 - x, y) for x, y in reversed(right))])
    for x in (0.27, 0.73):  # shoulder buttons
        pen.box(x - 0.075, 0.175, x + 0.075, 0.30, 0.04)
    x, y, long, short = 0.29, 0.43, 0.098, 0.033  # the cross, cut out
    pen.box(x - short, y - long, x + short, y + long, 0.014, fill=0)
    pen.box(x - long, y - short, x + long, y + short, 0.014, fill=0)
    for dx, dy in ((0, -1), (0, 1), (-1, 0), (1, 0)):  # four buttons, cut out
        pen.dot(0.71 + dx * 0.077, 0.43 + dy * 0.077, 0.034, fill=0)


def notes(pen):
    for x, y in ((0.215, 0.815), (0.735, 0.725)):
        pen.turned(20, (x, y), lambda p: ImageDraw.Draw(p.mask).ellipse([*p.at(x - 0.165, y - 0.125), *p.at(x + 0.165, y + 0.125)], fill=255))
        pen.polygon([(x + 0.092, y - 0.03), (x + 0.164, y - 0.03), (x + 0.164, 0.2), (x + 0.092, 0.2)])
    pen.round_polygon([(0.327, 0.152), (0.879, 0.061), (0.879, 0.209), (0.327, 0.300)], 0.02)


def monitor(pen):
    pen.box(0.02, 0.08, 0.98, 0.71, 0.085, outline=0.082)
    pen.polygon([(0.42, 0.69), (0.58, 0.69), (0.605, 0.86), (0.395, 0.86)])
    pen.box(0.275, 0.835, 0.725, 0.915, 0.04)


def clapperboard(pen):
    pen.box(0, 0.36, 1, 0.94, 0.1, outline=0.085)

    def bar(p):  # striped, open by a few degrees on its hinge at the left
        p.box(0, 0.135, 1, 0.305, 0.045)
        for x in (0.2, 0.47, 0.74):
            p.polygon([(x, 0.12), (x + 0.115, 0.12), (x + 0.035, 0.32), (x - 0.08, 0.32)], fill=0)
    pen.turned(13, (0.03, 0.3), bar)


def moon(pen):
    pen.dot(0.47, 0.53, 0.43)
    pen.dot(0.655, 0.375, 0.355, fill=0)
    for x, y, r in ((0.80, 0.215, 0.135), (0.665, 0.44, 0.075)):  # two stars with four hollow sides
        tip = lambda i, f=1: (x + f * r * math.sin(i * math.pi / 2), y - f * r * math.cos(i * math.pi / 2))
        pen.polygon([p for i in range(4) for p in curve(tip(i), tip(i, 0.22), tip(i + 1, 0.22), tip(i + 1), n=16)])


SYMBOLS = {  # how to draw it, and its width as a share of the tile's
    "tiles": (tiles, 0.50),  # until the user picks one; also the icon in the app's action list
    "game": (gamepad, 0.66),
    "music": (notes, 0.56),
    "pc": (monitor, 0.60),
    "movies": (clapperboard, 0.58),
    "night": (moon, 0.56),
}


# ---- Onto the key -----------------------------------------------------------------
def mask_of(draw, width, scale, height):
    """The symbol as a mask (0..1) for a whole key at K times its size, its middle at `height` of the tile."""
    pen = Pen(width * scale)
    draw(pen)
    drawing = pen.mask.crop(pen.mask.getbbox())
    key = Image.new("L", (KEY * K, KEY * K), 0)
    middle = (KEY / 2 + (height - 0.5) * TILE_H) * K
    key.paste(drawing, (round((KEY * K - drawing.width) / 2), round(middle - drawing.height / 2)))
    return key


def layers(mask, lit):
    """Shadow, glow (lit keys only) and the symbol itself, each a colour with an alpha, bottom to top."""
    px = TILE_W / 306 * K  # the shadow and the glow were tuned on the sheet's 306 px tiles
    soft = lambda r: np.asarray(mask.filter(ImageFilter.GaussianBlur(r * px))).astype(float) / 255
    yield np.zeros(3), np.roll(soft(5), round(5 * px), axis=0) * (0.35 if lit else 0.3)
    if lit:
        yield np.array([255.0, 226, 160]), soft(11) * 0.5
    y = (np.arange(KEY * K) / K - (KEY - TILE_H) / 2) / TILE_H  # from the top of the tile (0) to its bottom (1)
    top, bottom = (np.array([255.0, 255, 252]), np.array([250.0, 240, 222])) if lit else (np.array([133.0, 135, 148]), np.array([103.0, 105, 118]))
    yield top + (bottom - top) * np.clip((y - 0.25) / 0.4, 0, 1)[:, None, None], np.asarray(mask).astype(float) / 255


def flatten(parts):
    """The layers as one picture with an alpha channel, at key size."""
    colour, alpha = np.zeros((KEY * K, KEY * K, 3)), np.zeros((KEY * K, KEY * K, 1))  # colour times alpha
    for c, a in parts:
        a = a[..., None]
        colour, alpha = c * a + colour * (1 - a), a + alpha * (1 - a)
    small = lambda x: x.reshape(KEY, K, KEY, K, -1).mean(axis=(1, 3))
    colour, alpha = small(colour), small(alpha)
    return Image.fromarray(np.dstack([np.clip(colour / np.maximum(alpha, 1e-6), 0, 255), alpha * 255]).round().astype(np.uint8), "RGBA")


written = 0
for name, (draw, width) in SYMBOLS.items():
    (out / name).mkdir(parents=True, exist_ok=True)
    for suffix, (scale, height) in (("", (1, 0.5)), ("-titled", TITLED)):
        mask = mask_of(draw, width, scale, height)
        for state in ("inactive", "active"):
            parts = list(layers(mask, state == "active"))
            key = Image.open(out / f"{state}@2x.png").convert("RGBA")
            key.alpha_composite(flatten(parts))
            key.save(out / name / f"{state}{suffix}@2x.png", optimize=True)
            flatten(parts[-1:]).save(out / name / f"{state}{suffix}-glyph@2x.png", optimize=True)
            written += 2
            if (name, state, suffix) == ("tiles", "active", ""):
                # the list shows the tile without its glow: cut at its edge, corners transparent
                x, y = (KEY - TILE_W) / 2, (KEY - TILE_H) / 2
                for size, file in ((20, "icon.png"), (40, "icon@2x.png")):
                    edge = Image.new("L", (KEY * K, KEY * K), 0)
                    ImageDraw.Draw(edge).rounded_rectangle([x * K, y * K, (KEY - x) * K, (KEY - y) * K], radius=0.17 * TILE_W * K, fill=255)
                    cut = key.copy()
                    cut.putalpha(edge.resize((KEY, KEY), Image.LANCZOS))
                    cut.resize((size, size), Image.LANCZOS, box=(x, x, KEY - x, KEY - x)).save(out / file)
                    written += 1
print(f"wrote {written} files under {out}")
