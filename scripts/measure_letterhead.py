"""Measure the letterhead geometry from the rendered sample page:
- black center panel x-range (columns where most pixels in the band are dark)
- band height (rows with any dark pixels)
- text baselines in left/right zones.
"""
from PIL import Image

img = Image.open("/tmp/nocpdf/page-1.png").convert("RGB")
W, H = img.size
s = 100 / 72.0  # pt -> px

def is_dark(px, thr=120):
    return sum(px) / 3 < thr

# Band region: y 0..94pt
x0, x1 = 40, 575
y0, y1 = 0, int(96 * s)
dark_cols = []
for x in range(x0, x1):
    dark = sum(1 for y in range(y0, y1, 3) if is_dark(img.getpixel((x, y))))
    if dark > (y1 - y0) / 3 * 0.55:
        dark_cols.append(x)
if dark_cols:
    print(f"black panel px cols: {min(dark_cols)}..{max(dark_cols)} -> pt {min(dark_cols)/s:.1f}..{max(dark_cols)/s:.1f}"
          f" (width {(max(dark_cols)-min(dark_cols))/s:.1f}pt, center {(min(dark_cols)+max(dark_cols))/2/s:.1f}pt)")
    print(f"  as mm on A4(210mm/612pt): left={min(dark_cols)/s*210/612:.1f}mm width={(max(dark_cols)-min(dark_cols))/s*210/612:.1f}mm")

# Band bottom: last row in 0..110pt with dark pixels (excluding panel cols)
panel_l, panel_r = (min(dark_cols), max(dark_cols)) if dark_cols else (0, 0)
rows = []
for y in range(0, int(110 * s)):
    dark = sum(1 for x in list(range(40, panel_l - 5, 4)) + list(range(panel_r + 5, 575, 4))
               if is_dark(img.getpixel((x, y))))
    if dark > 2:
        rows.append(y)
print("content rows (outside panel) last y:", max(rows) / s if rows else None, "pt")

# Left zone text rows: dark pixel row profile x 46..panel_left
prof = []
for y in range(0, int(100 * s)):
    cnt = sum(1 for x in range(46, panel_l - 8, 2) if is_dark(img.getpixel((x, y))))
    prof.append((y, cnt))
# group contiguous non-zero runs
runs, cur = [], None
for y, c in prof:
    if c > 0 and cur is None:
        cur = [y, y, c]
    elif c > 0:
        cur[1] = y; cur[2] = max(cur[2], c)
    elif cur is not None:
        runs.append(cur); cur = None
if cur: runs.append(cur)
print("LEFT zone text runs (pt):", [(round(a/s,1), round(b/s,1), c) for a,b,c in runs])

# Right zone text rows
prof = []
for y in range(0, int(100 * s)):
    cnt = sum(1 for x in range(panel_r + 8, 575, 2) if is_dark(img.getpixel((x, y))))
    prof.append((y, cnt))
runs, cur = [], None
for y, c in prof:
    if c > 0 and cur is None:
        cur = [y, y, c]
    elif c > 0:
        cur[1] = y; cur[2] = max(cur[2], c)
    elif cur is not None:
        runs.append(cur); cur = None
if cur: runs.append(cur)
print("RIGHT zone text runs (pt):", [(round(a/s,1), round(b/s,1), c) for a,b,c in runs])

# Center panel: white content rows inside the panel
prof = []
for y in range(0, int(100 * s)):
    cnt = sum(1 for x in range(panel_l + 8, panel_r - 8, 2) if not is_dark(img.getpixel((x, y)), 200))
    prof.append((y, cnt))
runs, cur = [], None
for y, c in prof:
    if c > 1 and cur is None:
        cur = [y, y, c]
    elif c > 1:
        cur[1] = y; cur[2] = max(cur[2], c)
    elif cur is not None:
        runs.append(cur); cur = None
if cur: runs.append(cur)
print("CENTER panel white runs (pt):", [(round(a/s,1), round(b/s,1), c) for a,b,c in runs][:12])
