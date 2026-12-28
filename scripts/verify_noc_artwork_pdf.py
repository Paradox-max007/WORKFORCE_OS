"""Pixel-verify the NOC artwork PDFs: band at top (true aspect, content below),
full-page sheet as background, nothing stretched."""
import subprocess, glob
from PIL import Image

subprocess.run(['rm', '-rf', '/tmp/nocart/render'], check=True)
subprocess.run(['mkdir', '-p', '/tmp/nocart/render'], check=True)
for pdf in glob.glob('/tmp/nocart/out_*.pdf'):
    subprocess.run(['pdftoppm', '-r', '60', '-jpeg', '-jpegopt', 'quality=60',
                    pdf, f"/tmp/nocart/render/{pdf.split('_')[-1].split('.')[0]}"], check=True)

def px(img, xpct, ypct):
    w, h = img.size
    return img.getpixel((int(w * xpct), int(h * ypct)))

def is_dark(p): return sum(p[:3]) / 3 < 120
def is_white(p): return sum(p[:3]) / 3 > 230

fails = []
def check(label, cond):
    print(('PASS  ' if cond else 'FAIL  ') + label)
    if not cond: fails.append(label)

# ---- band PDF ----
band = Image.open(glob.glob('/tmp/nocart/render/band-1.jpg')[0]).convert('RGB')
print('band page size', band.size)
# artwork strip present in the top 1-10% (ASM artwork: black frame + black logo)
top_dark = any(is_dark(px(band, x / 100, y / 100)) for x in (10, 30, 50, 70, 90) for y in (2, 5, 8, 10))
check('band: artwork pixels in top strip (y 2-10%)', top_dark)
# gap between band bottom (35.2mm = 11.85%) and content top (42mm = 14.1%) is white
gap_white = all(is_white(px(band, x / 100, y / 1000)) for x in (25, 50, 75) for y in (125, 130, 135))
check('band: white gap below the strip (y 12.5-13.5%)', gap_white)
# content (Noc: reference + To block) starts at ~14-16%
content_dark = any(is_dark(px(band, x / 100, y / 100)) for x in (60, 70, 80, 90) for y in (15, 16, 17))
check('band: content starts below the band (y 15-17%)', content_dark)
# NO artwork smearing below: left edge (x 2%) white from 20% to 95% (outside margins)
lower_white = all(is_white(px(band, 2 / 100, y / 100)) for y in range(20, 96, 5))
check('band: no stretched artwork in lower page (x 2%, y 20-95%)', lower_white)
# table present mid-page: a row band with dark pixels spanning >60% of the
# content width (the black table grid) somewhere in y 25-45%
import numpy as np
arr = np.asarray(band).mean(axis=2)
table_found = False
for ypct in range(25, 45):
    row = arr[int(band.size[1] * ypct / 100):int(band.size[1] * (ypct + 1) / 100)]
    dark_cols = np.where((row < 150).any(axis=0))[0]
    if len(dark_cols) and (dark_cols.max() - dark_cols.min()) > band.size[0] * 0.6:
        table_found = True
        break
check('band: employee table rendered mid-page', table_found)

# ---- fullpage PDF ----
full = Image.open(glob.glob('/tmp/nocart/render/fullpage-1.jpg')[0]).convert('RGB')
print('full page size', full.size)
# my test sheet: black header box spans y 2.3-12.5%, full width minus small inset
hdr_dark = all(is_dark(px(full, x / 100, 6 / 100)) for x in (15, 30, 50, 70, 85))
check('fullpage: sheet header box at top (y 6%)', hdr_dark)
# border line at ~1.6% from left visible mid-page
border_dark = any(is_dark(px(full, x / 1000, 50 / 100)) for x in (14, 16, 18, 20, 22))
check('fullpage: sheet border visible at left edge (x 1.4-2.2%)', border_dark)
# centre white
check('fullpage: page centre white', is_white(px(full, 50 / 100, 50 / 100)))

print('RESULT:', 'ALL PASS' if not fails else f'{len(fails)} FAILURES')
exit(1 if fails else 0)
