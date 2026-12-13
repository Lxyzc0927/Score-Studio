from PIL import Image
import sys

im = Image.open("references/01_intro_pedal_off.png").convert("RGB")
W, H = im.size
px = im.load()


def lum(x, y):
    r, g, b = px[x, y]
    return (r * 299 + g * 587 + b * 114) / 1000


def bbox(x0, y0, x1, y1, thr=190):
    xs, ys = [], []
    for y in range(y0, y1):
        for x in range(x0, x1):
            if lum(x, y) < thr:
                xs.append(x)
                ys.append(y)
    if not xs:
        return None
    return (min(xs), min(ys), max(xs) + 1, max(ys) + 1)


def runs_x(y, x0, x1, thr=190, minlen=1):
    out = []
    s = None
    for x in range(x0, x1):
        hit = lum(x, y) < thr
        if hit and s is None:
            s = x
        elif not hit and s is not None:
            if x - s >= minlen:
                out.append((s, x - 1))
            s = None
    if s is not None:
        out.append((s, x1 - 1))
    return out


def col_runs(x, y0, y1, thr=190):
    out = []
    s = None
    for y in range(y0, y1):
        hit = lum(x, y) < thr
        if hit and s is None:
            s = y
        elif not hit and s is not None:
            out.append((s, y - 1))
            s = None
    if s is not None:
        out.append((s, y1 - 1))
    return out


print("== header ==")
print("title", bbox(40, 5, 700, 64))
print("subcn", bbox(40, 64, 170, 104, 200))
print("suben", bbox(170, 64, 420, 104, 200))
print("creditL", bbox(900, 20, 990, 100, 200))
print("creditR", bbox(990, 20, 1240, 100, 160))

print("== rules ==")
for y in range(100, 120):
    row = [lum(x, y) for x in range(60, 1220, 3)]
    if sum(row) / len(row) < 225:
        print("rule row", y, round(sum(row) / len(row)))
for y in range(468, 482):
    row = [lum(x, y) for x in range(60, 1220, 3)]
    if sum(row) / len(row) < 225:
        print("status rule row", y, round(sum(row) / len(row)))

print("== staff geometry (col 1000) ==")
print(col_runs(1000, 120, 470))
print("col 800", col_runs(800, 120, 470))

print("== stave horizontal extent at first treble line ==")
# find first staff line row from col 1000
print("== barlines: dark vertical near y=350 ==")
print(runs_x(350, 40, 1250, 120, 1)[:20])

print("== tint region (pink) ==")
# detect pixels where r-g > 6 and lum>200 in score band
xs, ys = [], []
for y in range(120, 480):
    for x in range(40, 1260):
        r, g, b = px[x, y]
        if r - g >= 7 and r - b >= 3 and lum(x, y) > 215:
            xs.append(x)
            ys.append(y)
if xs:
    print("pink bbox", (min(xs), min(ys), max(xs) + 1, max(ys) + 1))

print("== cursor ==")
xs = []
for x in range(40, 1260):
    r, g, b = px[x, 300]
    if r - g > 40 and r > 150 and b > 80 and b < 160:
        xs.append(x)
print("cursor row300 xs", xs[:20])

print("== status bar items ==")
for name, xx in [("lh_sw", (40, 75)), ("rh_sw", (125, 165))]:
    print(name, bbox(xx[0], 480, xx[1], 520, 200))
print("pedal icon", bbox(230, 478, 280, 518, 220))
print("status right", bbox(1000, 478, 1240, 520, 210))

print("== keyboard ==")
for y in [520, 523, 525, 528, 531, 535, 540, 600, 640, 650, 655, 658, 661, 664, 666, 668]:
    print("row", y, runs_x(y, 30, 1250, 210, 2)[:6])
print("frame bbox", bbox(30, 515, 1260, 675, 120))

print("== timeline ==")
print("time left", bbox(30, 675, 120, 712, 200))
print("time right", bbox(1150, 675, 1260, 712, 220))
for y in range(682, 700):
    rr = runs_x(y, 90, 1180, 225, 1)
    if rr:
        print("track row", y, rr[:4], "count", len(rr))

print("== octave labels ==")
print("labels", bbox(60, 620, 1200, 660, 190))
