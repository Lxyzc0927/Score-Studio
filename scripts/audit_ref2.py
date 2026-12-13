from PIL import Image

def load(name):
    return Image.open(f"references/{name}").convert("RGB")

def mk(im):
    W, H = im.size
    px = im.load()
    def lum(x, y):
        r, g, b = px[x, y]
        return (r * 299 + g * 587 + b * 114) / 1000
    return px, lum, W, H

im1 = load("01_intro_pedal_off.png")
px, lum, W, H = mk(im1)

def runs_x(y, x0, x1, thr=190, minlen=1):
    out, s = [], None
    for x in range(x0, x1):
        hit = lum(x, y) < thr
        if hit and s is None: s = x
        elif not hit and s is not None:
            if x - s >= minlen: out.append((s, x - 1))
            s = None
    if s is not None: out.append((s, x1 - 1))
    return out

def col_dark_frac(x, y0, y1, thr=190):
    n = sum(1 for y in range(y0, y1) if lum(x, y) < thr)
    return n / max(1, y1 - y0)

print("staff line extent y=210", runs_x(210, 30, 1260, 170, 5))
print("staff line extent y=250", runs_x(250, 30, 1260, 170, 5))
print("staff line extent y=350", runs_x(350, 30, 1260, 170, 5))
print("staff line extent y=389", runs_x(389, 30, 1260, 170, 5))
print("barlines (cols dark >75% of 210..389)")
cols = [x for x in range(40, 1260) if col_dark_frac(x, 210, 390) > 0.7]
# compress
grp = []
for x in cols:
    if grp and x - grp[-1][1] <= 2: grp[-1][1] = x
    else: grp.append([x, x])
print([tuple(g) for g in grp])

print("divider subtitle: vertical dark cols in y 64..100, x 160..215")
for x in range(160, 215):
    f = col_dark_frac(x, 64, 100, 200)
    if f > 0.5: print(" col", x, round(f, 2))
print("suben only x>=180 bbox")
xs, ys = [], []
for y in range(60, 100):
    for x in range(180, 420):
        if lum(x, y) < 200: xs.append(x); ys.append(y)
print((min(xs), min(ys), max(xs) + 1, max(ys) + 1) if xs else None)

print("credit rule cols x 960..1010 y 30..95")
for x in range(960, 1010):
    f = col_dark_frac(x, 30, 95, 200)
    if f > 0.5: print(" col", x, round(f, 2))

print("tint: r-g>=9 pixels (score y 180..460)")
xs, ys = [], []
for y in range(180, 470):
    for x in range(40, 1260):
        r, g, b = px[x, y]
        if r - g >= 9 and r > 230 and g > 220:
            xs.append(x); ys.append(y)
print("tint bbox", (min(xs), min(ys), max(xs)+1, max(ys)+1) if xs else None)
# horizontal pink extent at y=300
row = [x for x in range(40,1260) if (lambda p: p[0]-p[1]>=9 and p[0]>230)(px[x,300])]
print("tint row300", (min(row), max(row)) if row else None)

print("== cursor triangle ==")
pts = []
for y in range(170, 210):
    for x in range(180, 210):
        r, g, b = px[x, y]
        if r - g > 35 and r > 130: pts.append((x, y))
if pts:
    print("tri bbox", min(p[0] for p in pts), min(p[1] for p in pts), max(p[0] for p in pts)+1, max(p[1] for p in pts)+1)

print("== felt rows ==")
for y in range(520, 545):
    r, g, b = px[600, y]
    print(y, (r, g, b))

print("== white key top / black key geometry ==")
# white key top: first row where column 100 is bright (>240) after 525
for y in range(525, 545):
    print("x=100", y, px[100, y])
print("black key col 110 runs", [ (y, px[110,y]) for y in range(560,580)])
print("== key vertical gap columns at y=600 ==")
print(runs_x(600, 40, 140, 235, 1))
print("== octave labels bboxes ==")
# find dark-ish text at y 630..650, gray
xs = []
for y in range(625, 655):
    for x in range(60, 1220):
        r, g, b = px[x, y]
        if lum(x, y) < 200 and abs(r-g) < 12 and abs(g-b) < 12:
            xs.append((x, y))
if xs:
    print("label band bbox", min(p[0] for p in xs), min(p[1] for p in xs), max(p[0] for p in xs)+1, max(p[1] for p in xs)+1)
