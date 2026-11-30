#!/usr/bin/env python3
"""Contact sheets for design reviews (PLAN §6): labelled grids of the frames capture-all.sh pulled.

  tools/screens/sheets.py <prefix> <out-dir> <name> <cols> <rows> <scale>

Collects companion-*.png from <prefix>-a, -b, -c and -x (or from <prefix> itself when none exists), sorted by
frame name (a later group wins on a duplicate name), and writes <out-dir>/<name>-NN.webp with <cols> x <rows>
frames each, scaled by <scale>, plus an index of frame names per sheet on stdout.
Phone frames: 4 2 0.5. Tablet frames: 2 3 0.5 (or 4 2 0.25 for a colour check). Needs Pillow.
"""
import sys, os, glob
from PIL import Image, ImageDraw, ImageFont
prefix, out, name, cols, rows, scale = sys.argv[1], sys.argv[2], sys.argv[3], int(sys.argv[4]), int(sys.argv[5]), float(sys.argv[6])
files = []
for d in sorted(glob.glob(prefix + "-[abcx]")) or [prefix]:
    files += sorted(glob.glob(os.path.join(d, "companion-*.png")))
seen = {}
for f in files: seen[os.path.basename(f)] = f
files = [seen[k] for k in sorted(seen)]
try: font = ImageFont.truetype("/usr/share/fonts/google-noto/NotoSans-Bold.ttf", 28)
except Exception: font = ImageFont.load_default()
per = cols * rows; os.makedirs(out, exist_ok=True)
index = []
for i in range(0, len(files), per):
    chunk = files[i:i+per]
    ims = [Image.open(f).convert("RGB") for f in chunk]
    w = int(ims[0].width * scale); h = int(ims[0].height * scale); lab = 40; gap = 12
    sheet = Image.new("RGB", (cols*w + (cols+1)*gap, rows*(h+lab) + (rows+1)*gap), (128,128,128))
    d = ImageDraw.Draw(sheet)
    for j, (f, im) in enumerate(zip(chunk, ims)):
        x = gap + (j % cols)*(w+gap); y = gap + (j//cols)*(h+lab+gap)
        d.rectangle([x, y, x+w, y+lab], fill=(0,0,0))
        d.text((x+8, y+4), os.path.basename(f)[len("companion-"):-4], fill=(255,255,255), font=font)
        sheet.paste(im.resize((w, h), Image.LANCZOS), (x, y+lab))
    p = os.path.join(out, f"{name}-{i//per+1:02d}.webp")
    sheet.save(p, "WEBP", quality=72, method=6)
    index.append((os.path.basename(p), [os.path.basename(f)[10:-4] for f in chunk]))
for p, names in index: print(p, ":", ", ".join(names))
