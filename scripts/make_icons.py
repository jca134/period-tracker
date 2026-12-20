"""Draws the app icons: a white droplet on a plum gradient. Needs Pillow.
Run: python3 scripts/make_icons.py"""
import math
import os

from PIL import Image, ImageDraw

SUPERSAMPLE = 4
TOP, BOTTOM = (122, 56, 104), (74, 31, 62)


def draw_icon(size, scale=1.0):
    big = size * SUPERSAMPLE
    image = Image.new('RGB', (big, big))
    pixels = image.load()
    for y in range(big):
        t = y / big
        row = tuple(round(TOP[k] * (1 - t) + BOTTOM[k] * t) for k in range(3))
        for x in range(big):
            pixels[x, y] = row
    draw = ImageDraw.Draw(image)
    cx, cy, radius, tip_y = big / 2, big * 0.57, big * 0.2 * scale, big * 0.57 - big * 0.2 * scale * 2.2
    tangent = math.asin(radius / (cy - tip_y))
    left = (cx - radius * math.cos(tangent), cy - radius * math.sin(tangent))
    right = (cx + radius * math.cos(tangent), cy - radius * math.sin(tangent))
    draw.ellipse([cx - radius, cy - radius, cx + radius, cy + radius], fill='white')
    draw.polygon([(cx, tip_y), right, left], fill='white')
    return image.resize((size, size), Image.LANCZOS)


out = os.path.join(os.path.dirname(__file__), '..', 'public', 'period-tracker', 'icons')
os.makedirs(out, exist_ok=True)
for name, size, scale in [('icon-512.png', 512, 1.0), ('icon-192.png', 192, 1.0), ('apple-touch-icon.png', 180, 1.0), ('icon-maskable-512.png', 512, 0.8)]:
    draw_icon(size, scale).save(os.path.join(out, name))
    print('wrote', name)
