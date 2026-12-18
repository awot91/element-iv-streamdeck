#!/usr/bin/env python3
"""Assembles docs/keys.png, the overview in the README, from the plugin's own images.

    python3 test/keys-sheet.py

The strip is drawn after layouts/volume.json with the colours of bin/plugin.js; the keys are
the image files, with the labels the plugin puts on them.
"""
import json
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent
PLUGIN = ROOT / "com.awot.element-iv.sdPlugin"
FONTS = Path("/usr/share/fonts/truetype/dejavu")
bold = lambda px: ImageFont.truetype(str(FONTS / "DejaVuSans-Bold.ttf"), px)
plain = lambda px: ImageFont.truetype(str(FONTS / "DejaVuSans.ttf"), px)

BG, TILE, GAP, LEFT = (26, 27, 31), 144, 16, 16
ROWS = [  # image, label on the key, caption, what it shows
    [
        ("output/headphones", "", "Output", "headphones live"),
        ("output/speakers", "", "Output", "speakers live"),
        ("input/usb", "", "Input", "USB"),
        ("input/optical", "", "Input", "optical"),
        ("mute/unmuted", "", "Mute", "unmuted"),
        ("mute/muted", "", "Mute", "muted"),
        ("led/on", "", "LED", "on"),
        ("led/off", "", "LED", "off"),
    ],
    [
        ("loudness/off", "Loudness", "Loudness", "off"),
        ("loudness/on", "Loudness", "Loudness", "on"),
        ("crossfeed/off", "Crossfeed", "Crossfeed", "off"),
        ("crossfeed/on", "Crossfeed", "Crossfeed", "on"),
        ("dac-filter/fast", "Fast", "DAC Filter", "fast roll-off"),
        ("dac-filter/slow", "Slow", "DAC Filter", "slow roll-off"),
        ("dac-filter/minphase", "Min phase", "DAC Filter", "minimum phase"),
    ],
    [
        ("mode/game/active", "", "Mode", "Game Mode"),
        ("mode/game/inactive", "", "Mode", "not in use"),
        ("mode/music/active", "", "Mode", "Music"),
        ("mode/pc/active", "", "Mode", "PC"),
        ("mode/movies/active", "", "Mode", "Movies"),
        ("mode/night/active", "", "Mode", "Night"),
        ("mode/tiles/active", "", "Mode", "Tiles"),
    ],
    [
        ("mode/game/active-titled", "Game", "Mode", "with a title"),
        ("mode/movies/active-titled2", "Movie\nnight", "Mode", "a longer title"),
        ("profile/inactive", "Flat", "EQ Profile", "not active"),
        ("profile/active", "Flat", "EQ Profile", "active"),
        ("set-volume/key", "-45 dB", "Set Volume", "shows its level"),
        ("send-json/key", "Describe", "Send JSON", "with a title"),
        ("page/modes-titled", "Modes", "Modes Page", "opens the page"),
        ("page/back-titled", "Back", "Modes Page", "set to go back"),
    ],
]
BAR = [(0, "#2e9e5b"), (0.55, "#e0b23a"), (0.82, "#d9462b"), (1, "#7a1d12")]
GREY_BAR = [(0, "#5a5a60"), (1, "#5a5a60")]
rgb = lambda h: tuple(int(h[i:i + 2], 16) for i in (1, 3, 5))


def gradient(stops, t):
    for (a, ca), (b, cb) in zip(stops, stops[1:]):
        if t <= b:
            f = (t - a) / (b - a)
            return tuple(round(x + (y - x) * f) for x, y in zip(rgb(ca), rgb(cb)))
    return rgb(stops[-1][1])


def strip(label, label_colour, value, value_colour, level, stops):
    """The dial's segment of the touch strip at twice its size."""
    k = 2
    items = {i["key"]: i for i in json.loads((PLUGIN / "layouts/volume.json").read_text())["items"]}
    img = Image.new("RGB", (200 * k, 100 * k), (0, 0, 0))
    d = ImageDraw.Draw(img)
    for key, text, colour in (("label", label, label_colour), ("value", value, value_colour)):
        x, y, w, h = items[key]["rect"]
        d.text(((x + w / 2) * k, (y + h / 2) * k), text, font=bold(round(items[key]["font"]["size"] * k * 0.94)), fill=colour, anchor="mm")
    x, y, w, h = (v * k for v in items["indicator"]["rect"])
    bar = Image.new("RGB", (w, h), (43, 43, 43))
    for i in range(round(w * level)):
        bar.paste(gradient(stops, i / w), (i, 0, i + 1, h))
    mask = Image.new("L", (w, h), 0)
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, w - 1, h - 1), radius=h // 2, fill=255)
    img.paste(bar, (x, y), mask)
    return img


def main():
    sheet = Image.new("RGB", (LEFT + max(map(len, ROWS)) * (TILE + GAP), 276 + len(ROWS) * 204), BG)
    d = ImageDraw.Draw(sheet)
    level = (-30 + 80) / 94
    strips = [
        (strip("Headphones", "#ffffff", "-30.0 dB", "#ffffff", level, BAR), "Volume dial", "output, level, bar toward high gain"),
        (strip("Headphones", "#ff3b47", "-30.0 dB", "#ff3b47", level, GREY_BAR), "Volume dial", "pressed: muted, level kept"),
    ]
    for i, (img, name, what) in enumerate(strips):
        x = LEFT + i * 480
        sheet.paste(img, (x, 16))
        d.rounded_rectangle((x - 1, 15, x + 400, 216), radius=6, outline=(70, 71, 78))
        d.text((x, 228), name, font=bold(13), fill=(205, 205, 210))
        d.text((x + d.textlength(name + "  ", font=bold(13)), 228), "· " + what, font=plain(13), fill=(150, 150, 156))
    for row, col, (image, label, name, what) in ((r, c, key) for r, keys in enumerate(ROWS) for c, key in enumerate(keys)):
        x, y = LEFT + col * (TILE + GAP), 276 + row * 204
        d.rounded_rectangle((x, y, x + TILE - 1, y + TILE - 1), radius=18, fill=(0, 0, 0))
        tile = Image.open(PLUGIN / f"imgs/actions/{image}@2x.png").convert("RGBA")
        sheet.paste(tile, (x, y), tile)
        for up, line in enumerate(reversed(label.split("\n") if label else [])):  # the last line sits where a single one does
            d.text((x + TILE / 2, y + 106 - up * 23), line, font=bold(19), fill="white", stroke_width=2, stroke_fill="black", anchor="mm")
        d.text((x + TILE / 2, y + 156), name, font=bold(13), fill=(205, 205, 210), anchor="mm")
        d.text((x + TILE / 2, y + 174), what, font=plain(13), fill=(150, 150, 156), anchor="mm")
    sheet.save(ROOT / "docs/keys.png", optimize=True)
    print("docs/keys.png", sheet.size)


main()
