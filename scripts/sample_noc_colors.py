"""Sample pixel colors from the rendered NOC page + extract embedded images for VLM analysis."""
from PIL import Image

img = Image.open("/tmp/nocpdf/page-1.png").convert("RGB")
W, H = img.size
print("rendered size:", W, H)  # 100dpi: 612pt->850px, scale 1.3889
s = 100 / 72.0

def sample(name, xpt, ypt):
    x, y = int(xpt * s), int(ypt * s)
    if 0 <= x < W and 0 <= y < H:
        print(f"{name:<38} pt({xpt},{ypt}) px({x},{y}) -> RGB{img.getpixel((x, y))} #%02x%02x%02x" % (*img.getpixel((x, y)),))

# letterhead band scan (vertical strip at x=300pt)
for ypt in [5, 20, 40, 60, 75, 85, 92]:
    sample(f"letterhead@y={ypt}", 300, ypt)
# left side of letterhead (logo area)
for ypt in [10, 30, 50, 70, 88]:
    sample(f"lh-left@y={ypt}", 70, ypt)
# Noc line
sample("noc-line bg", 400, 118)
# table header background / text / borders
sample("header bg center", 300, 340)
sample("header bg col1", 75, 335)
sample("header bg col2", 150, 340)
sample("data row bg", 300, 363)
sample("data row bg2", 150, 368)
sample("table outer border left", 52.4, 360)
sample("table header bottom line", 300, 352.3)
sample("table col line name/trade", 205.8, 365)
# signature block area
sample("sig area bg", 150, 550)
# stamp area
for ypt in [545, 580, 620]:
    sample(f"stamp@y={ypt}", 450, ypt)
# footer bar scan
for xpt in [60, 150, 300, 450, 540]:
    sample(f"footer-bar@x={xpt}", xpt, 772)
# blue line under email
sample("blue line", 150, 609.6)
# page background
sample("page bg", 300, 480)

# save crops for VLM
def crop(name, x0, y0, x1, y1):
    img.crop((int(x0*s), int(y0*s), int(x1*s), int(y1*s))).save(f"/tmp/nocpdf/crop_{name}.png")

crop("letterhead", 40, 0, 560, 100)
crop("table", 40, 315, 570, 385)
crop("signature", 40, 525, 570, 640)
crop("footerbar", 40, 755, 570, 790)
crop("fullpage_small", 0, 0, 612, 792)
print("crops saved")
