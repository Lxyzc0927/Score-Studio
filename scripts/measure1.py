from PIL import Image
import sys

im = Image.open("references/01_intro_pedal_off.png").convert("RGB")
W, H = im.size
print("size", W, H)
px = im.load()

def hexc(c):
    return "#%02X%02X%02X" % c

points = {
    "bg_topleft": (10, 10),
    "bg_midtop": (640, 8),
    "bg_right": (1260, 300),
    "bg_bottomright": (1250, 712),
    "bg_midscore": (900, 450),
    "bg_behind_title": (300, 30),
}
for k, (x, y) in points.items():
    print(k, (x, y), hexc(px[x, y]))

# find horizontal separator lines: rows where many pixels differ from local bg
import statistics
for y in range(0, H):
    row = [px[x, y] for x in range(60, 1220, 4)]
    avg = tuple(sum(c[i] for c in row) / len(row) for i in range(3))
    # look for rows darker than 235
    if sum(avg) / 3 < 232:
        print("dark row", y, tuple(round(v) for v in avg))
