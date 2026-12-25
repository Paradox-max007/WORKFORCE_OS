"""Analyze the uploaded NOC PDF: page size, text spans with font/size/position/color, images, drawings."""
import fitz

doc = fitz.open("/home/z/my-project/upload/NOC LEADERS SIDRA 23-12-2026. (1).pdf")
print("pages:", len(doc))
for pno, page in enumerate(doc):
    print(f"\n===== PAGE {pno+1} size: {page.rect} (pts) =====")
    d = page.get_text("dict")
    for block in d["blocks"]:
        if block["type"] == 0:
            for line in block["lines"]:
                for span in line["spans"]:
                    txt = span["text"]
                    if not txt.strip():
                        continue
                    bbox = [round(v, 1) for v in span["bbox"]]
                    color = span["color"]
                    print(f"  y={bbox[1]:>7} x={bbox[0]:>7} size={span['size']:>5.1f} font={span['font']:<28} color=#{color:06x} | {txt!r}")
        elif block["type"] == 1:
            bbox = [round(v, 1) for v in block["bbox"]]
            print(f"  IMAGE block bbox={bbox}")
    # images
    for img in page.get_images(full=True):
        xref = img[0]
        try:
            pix = fitz.Pixmap(doc, xref)
            print(f"  IMAGE xref={xref} {pix.width}x{pix.height} colorspace={pix.colorspace}")
            if pno == 0:
                pix.save(f"/tmp/nocpdf/img_{xref}.png")
        except Exception as e:
            print("  img err", e)
    # drawings summary (lines/rects)
    drawings = page.get_drawings()
    print(f"  drawings: {len(drawings)}")
    for dr in drawings[:25]:
        r = dr["rect"]
        print(f"    type={dr['type']} rect=({round(r.x0,1)},{round(r.y0,1)},{round(r.x1,1)},{round(r.y1,1)}) fill={dr.get('fill')} color={dr.get('color')} w={dr.get('width')}")
