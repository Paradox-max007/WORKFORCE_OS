"""Create a small PNG and a 2-page PDF for preview verification."""
import struct, zlib

# ---- 1x1-ish simple PNG (600x400 solid blue with white bar) ----
W, H = 600, 400
rows = []
for y in range(H):
    row = b'\x00'
    for x in range(W):
        if 180 < y < 220:
            row += bytes([255, 255, 255])
        else:
            row += bytes([30, 90, 200])
    rows.append(row)
raw = b''.join(rows)

def chunk(tag, data):
    c = struct.pack('>I', len(data)) + tag + data
    return c + struct.pack('>I', zlib.crc32(tag + data) & 0xFFFFFFFF)

png = (b'\x89PNG\r\n\x1a\n'
       + chunk(b'IHDR', struct.pack('>IIBBBBB', W, H, 8, 2, 0, 0, 0))
       + chunk(b'IDAT', zlib.compress(raw, 6))
       + chunk(b'IEND', b''))
with open('/tmp/test_passport.png', 'wb') as f:
    f.write(png)
print('PNG bytes:', len(png))

# ---- minimal 2-page PDF (A4, blue rects, page numbers) ----
def pdf_page(num):
    return f"""{num} 0 obj
<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842]
 /Resources << /Font << /F1 3 0 R >> >> /Contents {num+5} 0 R >>
endobj
"""

def content_stream(num, label):
    ops = (
        "0.15 0.35 0.75 rg 0 0 595 842 re f 1 1 1 rg "
        "60 700 475 60 re f "
        "BT /F1 24 Tf 0.1 0.1 0.1 rg 90 720 Td (TEST DOC - PAGE {label}) Tj ET "
        "BT /F1 14 Tf 90 650 Td (Pulse preview verification) Tj ET "
        "0.9 0.9 0.95 rg 60 100 475 500 re f"
    )
    return f"{num} 0 obj\n<< /Length {len(ops)} >>\nstream\n{ops}\nendstream\nendobj\n"

objs = ""
objs += "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n"
objs += "2 0 obj\n<< /Type /Pages /Kids [4 0 R 5 0 R] /Count 2 >>\nendobj\n"
objs += "3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n"
objs += pdf_page(4)
objs += pdf_page(5)
objs += content_stream(9, "1")
objs += content_stream(10, "2")

body = "%PDF-1.4\n" + objs
xref_pos = len(body)
body += f"xref\n0 11\n0000000000 65535 f \n"
# compute offsets
offset = body.index("1 0 obj")
# simpler: rebuild with tracked offsets
parts = ["%PDF-1.4\n"]
offsets = {}
def add(num, s):
    offsets[num] = sum(len(p) for p in parts)
    parts.append(s)

add(1, "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n")
add(2, "2 0 obj\n<< /Type /Pages /Kids [4 0 R 5 0 R] /Count 2 >>\nendobj\n")
add(3, "3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n")
add(4, pdf_page(4))
add(5, pdf_page(5))
add(9, content_stream(9, "1"))
add(10, content_stream(10, "2"))
pdf = "".join(parts)
xref = len(pdf)
pdf += "xref\n0 11\n0000000000 65535 f \n"
for i in range(1, 11):
    n = offsets.get(i)
    if n is None:
        # objects 6,7,8 unused — reuse offset of obj 1 (harmless for strict parsers? better: link to 4)
        n = offsets[1]
    pdf += f"{n:010d} 00000 n \n"
pdf += "trailer\n<< /Size 11 /Root 1 0 R >>\nstartxref\n" + str(xref) + "\n%%EOF\n"
with open('/tmp/test_contract.pdf', 'wb') as f:
    f.write(pdf.encode('latin-1'))
print('PDF bytes:', len(pdf))
