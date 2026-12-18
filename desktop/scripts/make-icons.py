#!/usr/bin/env python3
"""Generate the desktop app icons (PNG / ICO / ICNS) with Pillow.

Run with a Python that has Pillow installed:
    python scripts/make-icons.py
"""
from __future__ import annotations

import struct
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter

DESKTOP = Path(__file__).resolve().parent.parent
ICONS = DESKTOP / "src-tauri" / "icons"


def rounded_mask(size: int, radius: int) -> Image.Image:
    mask = Image.new("L", (size, size), 0)
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, size - 1, size - 1), radius=radius, fill=255)
    return mask


def make_icon(size: int = 1024) -> Image.Image:
    # vertical gradient background
    gradient = Image.new("RGB", (1, size))
    top, bottom = (78, 136, 232), (36, 78, 162)
    for y in range(size):
        t = y / max(1, size - 1)
        gradient.putpixel((0, y), tuple(int(top[i] + (bottom[i] - top[i]) * t) for i in range(3)))
    base = gradient.resize((size, size))

    # stacked "layers" (three isometric diamonds)
    layer = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    draw = ImageDraw.Draw(layer)

    def diamond(cy: int, alpha: int, dy: int = 0):
        pts = [(size * 0.5, cy), (size * 0.79 + dy, cy + size * 0.145), (size * 0.5, cy + size * 0.29), (size * 0.21 - dy, cy + size * 0.145)]
        return pts, alpha

    for cy, alpha in ((size * 0.29, 110), (size * 0.38, 175), (size * 0.47, 255)):
        pts, a = diamond(int(cy), alpha)
        draw.polygon(pts, fill=(255, 255, 255, a))
    # top face highlight
    draw.polygon([(size * 0.5, size * 0.47), (size * 0.79, size * 0.615), (size * 0.5, size * 0.76), (size * 0.21, size * 0.615)], fill=(255, 255, 255, 255))
    draw.polygon([(size * 0.5, size * 0.47), (size * 0.79, size * 0.615), (size * 0.5, size * 0.66), (size * 0.21, size * 0.615)], fill=(214, 231, 255, 255))

    layer = layer.filter(ImageFilter.GaussianBlur(radius=0.6))
    base = base.convert("RGBA")
    base.alpha_composite(layer)
    base.putalpha(rounded_mask(size, int(size * 0.22)))
    return base


def save_all():
    ICONS.mkdir(parents=True, exist_ok=True)
    master = make_icon(1024)
    master.save(ICONS / "icon.png")

    sizes = {"32x32.png": 32, "128x128.png": 128, "128x128@2x.png": 256, "Square30x30Logo.png": 30,
             "Square44x44Logo.png": 44, "Square71x71Logo.png": 71, "Square89x89Logo.png": 89,
             "Square107x107Logo.png": 107, "Square142x142Logo.png": 142, "Square150x150Logo.png": 150,
             "Square284x284Logo.png": 284, "Square310x310Logo.png": 310, "StoreLogo.png": 50}
    for name, px in sizes.items():
        master.resize((px, px), Image.LANCZOS).save(ICONS / name)

    ico_sizes = [16, 24, 32, 48, 64, 128, 256]
    master.save(ICONS / "icon.ico", format="ICO", sizes=[(s, s) for s in ico_sizes])

    # ICNS: container of PNG chunks (types as documented by Apple's icon format)
    chunks = [(b"ic11", 32), (b"ic12", 64), (b"ic07", 128), (b"ic13", 256), (b"ic08", 256),
              (b"ic14", 512), (b"ic09", 512), (b"ic10", 1024)]
    payload = b""
    for kind, px in chunks:
        import io
        buf = io.BytesIO()
        master.resize((px, px), Image.LANCZOS).save(buf, format="PNG")
        data = buf.getvalue()
        payload += kind + struct.pack(">I", len(data) + 8) + data
    icns = b"icns" + struct.pack(">I", len(payload) + 8) + payload
    (ICONS / "icon.icns").write_bytes(icns)
    print("icons written to", ICONS, "| icns bytes:", len(icns))


if __name__ == "__main__":
    save_all()
