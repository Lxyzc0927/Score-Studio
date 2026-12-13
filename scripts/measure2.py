from PIL import Image
import sys

im = Image.open("references/01_intro_pedal_off.png").convert("RGB")
W, H = im.size
px = im.load()

def runs_on_row(y, x0=0, x1=None, thr=200, bg=None, minlen=1):
    x1 = x1 or W
    out = []
    start = None
    for x in range(x0, x1):
        r, g, b = px[x, y]
        lum = (r + g + b) / 3
        hit = lum < thr
        if hit and start is None:
            start = x
        elif not hit and start is not None:
            if x - start >= minlen:
                out.append((start, x - 1))
            start = None
    if start is not None:
        out.append((start, x1 - 1))
    return out

def runs_on_col(x, y0=0, y1=None, thr=200, minlen=1):
    y1 = y1 or H
    out = []
    start = None
    for y in range(y0, y1):
        r, g, b = px[x, y]
        lum = (r + g + b) / 3
        hit = lum < thr
        if hit and start is None:
            start = y
        elif not hit and start is not None:
            if y - start >= minlen:
                out.append((start, y - 1))
            start = None
    if start is not None:
        out.append((start, y1 - 1))
    return out

print("ROW110 runs:", runs_on_row(110, 0, 1280, 225, minlen=2))
print("ROW475 runs:", runs_on_row(475, 0, 1280, 225, minlen=2))
print("ROW474 runs:", runs_on_row(474, 0, 1280, 225, minlen=2))
print("ROW691 runs:", runs_on_row(691, 0, 1280, 235, minlen=2)[:40])
print("ROW90 (subtitle) runs:", runs_on_row(90, 0, 1280, 200, minlen=1)[:40])
print("ROW48 (names) runs:", runs_on_row(48, 900, 1280, 200, minlen=1)[:20])
print("COL 987 runs:", runs_on_col(987, 0, 120, 225))
print("COL 988 runs:", runs_on_col(988, 0, 120, 225))
print("COL 52 runs:", runs_on_col(52, 0, 200, 225))

# keyboard frame: scan rows
print("KEY row scan col 640:", runs_on_col(640, 500, 700, 245))
print("KEY row600 runs:", runs_on_row(600, 0, 1280, 220, minlen=2)[:10])
print("KEY row 530 runs:", runs_on_row(530, 0, 200, 245, minlen=1)[:10])
print("KEY row 660 runs:", runs_on_row(660, 0, 200, 245, minlen=1)[:10])

# white key samples across a key
for y in [529, 532, 540, 560, 600, 630, 645, 650, 655, 658]:
    print("wk px", y, "#%02X%02X%02X" % px[80, y], "#%02X%02X%02X" % px[100, y])
# black key sample
for y in [530, 540, 560, 580, 600, 605, 610]:
    print("bk px", y, "#%02X%02X%02X" % px[104, y])
# felt
for y in [523, 524, 525, 526, 527, 528, 529]:
    print("felt", y, "#%02X%02X%02X" % px[640, y], "#%02X%02X%02X" % px[300, y])

# status bar run scan
print("STATUS row 498:", runs_on_row(498, 40, 1240, 245, minlen=2)[:30])

# tint rect + cursor
print("ROW 300 runs 150-800:", runs_on_row(300, 150, 800, 252, minlen=2)[:20])
print("tint sample", "#%02X%02X%02X" % px[300, 300], "#%02X%02X%02X" % px[420, 300])
print("tint top/bottom col 300:", runs_on_col(300, 180, 480, 252, minlen=1)[:6])
print("cursor col scan 195-200:", [(x, runs_on_col(x, 180, 420, 240)) for x in range(190, 202)])

# title bbox
minx, miny, maxx, maxy = 9999, 9999, 0, 0
for y in range(20, 70):
    for x in range(40, 700):
        r, g, b = px[x, y]
        if (r + g + b) / 3 < 120:
            minx = min(minx, x); maxx = max(maxx, x)
            miny = min(miny, y); maxy = max(maxy, y)
print("title bbox", minx, miny, maxx, maxy, "w", maxx - minx, "h", maxy - miny)
