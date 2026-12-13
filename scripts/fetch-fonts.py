#!/usr/bin/env python3
"""Download Google Fonts referenced by a local CSS file and rewrite URLs to /fonts/google/*."""
import os
import re
import sys
import urllib.request

CSS_IN = sys.argv[1] if len(sys.argv) > 1 else "vendor_dl/fonts.css"
OUT_DIR = sys.argv[2] if len(sys.argv) > 2 else "public/fonts/google"
CSS_OUT = sys.argv[3] if len(sys.argv) > 3 else "public/fonts/google-fonts.css"
os.makedirs(OUT_DIR, exist_ok=True)

with open(CSS_IN, "r", encoding="utf-8") as fh:
    css = fh.read()

urls = sorted(set(re.findall(r"url\((https://fonts\.gstatic\.com/[^)]+)\)", css)))
mapping = {}
for url in urls:
    name = url.rsplit("/", 1)[-1]
    dest = os.path.join(OUT_DIR, name)
    if not os.path.exists(dest) or os.path.getsize(dest) == 0:
        req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
        with urllib.request.urlopen(req, timeout=60) as resp, open(dest, "wb") as out:
            out.write(resp.read())
    mapping[url] = "/fonts/google/" + name

for url, local in mapping.items():
    css = css.replace(url, local)

with open(CSS_OUT, "w", encoding="utf-8") as fh:
    fh.write(css)

print(f"downloaded {len(mapping)} files -> {OUT_DIR}")
print(f"rewrote css -> {CSS_OUT}")
