from PIL import Image

im = Image.open("references/01_intro_pedal_off.png").convert("RGB")
W, H = im.size
px = im.load()

def col_dark(x, y0, y1, thr=180):
    ys = []
    for y in range(y0, y1):
        r, g, b = px[x, y]
        if (r + g + b) / 3 < thr:
            ys.append(y)
    return ys

def runs(ys):
    out = []
    s = None
    p = None
    for y in ys:
        if s is None:
            s = y
        elif y != p + 1:
            out.append((s, p))
            s = y
        p = y
    if s is not None:
        out.append((s, p))
    return out

for x in [700, 800, 900, 1100, 1200]:
    print("col", x, runs(col_dark(x, 170, 460, 190)))

# keyboard: white key boundaries at y=630 (below blacks)
row = 630
edges = []
for x in range(40, 260):
    r, g, b = px[x, row]
    lum = (r + g + b) / 3
    edges.append((x, round(lum)))
print("key row630 lum", edges)

# black key runs at y=550
def row_dark(y, x0, x1, thr=150):
    xs = []
    for x in range(x0, x1):
        r, g, b = px[x, y]
        if (r + g + b) / 3 < thr:
            xs.append(x)
    return xs

print("black row550", runs(row_dark(550, 40, 400, 120)))
print("frame rows col 46", runs(col_dark(46, 510, 680, 120)))
print("frame cols row 600", runs(row_dark(600, 30, 70, 120)))
print("frame right row 600", [r for r in runs(row_dark(600, 1200, 1250, 120))])

# status bar text bbox for 左手 etc
def bbox(x0, x1, y0, y1, thr=170):
    minx, miny, maxx, maxy = 9999, 9999, 0, 0
    for y in range(y0, y1):
        for x in range(x0, x1):
            r, g, b = px[x, y]
            if (r + g + b) / 3 < thr:
                minx = min(minx, x); maxx = max(maxx, x); miny = min(miny, y); maxy = max(maxy, y)
    return (minx, miny, maxx, maxy, maxx - minx + 1, maxy - miny + 1)

print("左手 bbox", bbox(70, 110, 480, 515))
print("右手 bbox", bbox(158, 200, 480, 515))
print("pedal label bbox", bbox(258, 350, 480, 515))
print("前奏 bbox", bbox(1010, 1070, 480, 515, 220))
print("01 bbox", bbox(1085, 1130, 478, 518, 150))
print("小节 bbox", bbox(1130, 1200, 480, 515, 200))
print("time left bbox", bbox(40, 100, 675, 710, 150))
print("time right bbox", bbox(1170, 1240, 675, 710, 150))
print("names bbox", bbox(1000, 1240, 30, 65, 150))
print("labels 作曲 bbox", bbox(920, 980, 30, 60, 200))
print("subtitle line1 bbox", bbox(50, 200, 72, 102, 200))
print("subtitle en bbox", bbox(210, 450, 72, 102, 200))
