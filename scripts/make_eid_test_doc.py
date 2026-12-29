"""Generate an Emirates-ID-style test PDF (labelled fields + TD1 MRZ) for the
Add-Employee auto-fill headless check. Dev-only helper — not part of the app."""
from fpdf import FPDF

# TD1 MRZ, three 30-char lines (UAE EID layout: I<ARE + 15-digit ID on line 1)
L1 = "I<ARE784199012345671" + "<" * 10          # I<ARE + 784-1990-1234567-1
L2 = "9203149M2711306BGD<<<4" + "<" * 8          # DOB/sex/expiry/nationality
L3 = "RAHMAN<<MD<KARIM" + "<" * 14               # surname<<given names
assert len(L1) == 30 and len(L2) == 30 and len(L3) == 30, (len(L1), len(L2), len(L3))

pdf = FPDF()
pdf.add_page()
pdf.set_font("Helvetica", "B", 15)
pdf.cell(0, 10, "UNITED ARAB EMIRATES - IDENTITY CARD", ln=True, align="C")
pdf.set_font("Helvetica", size=11)
pdf.cell(0, 8, "Residence Identity", ln=True)
pdf.cell(0, 8, "ID Number: 784-1990-1234567-1", ln=True)
pdf.cell(0, 8, "Name: MD KARIM RAHMAN", ln=True)
pdf.cell(0, 8, "Nationality: BANGLADESH", ln=True)
pdf.cell(0, 8, "Date of Birth: 14/03/1992", ln=True)
pdf.cell(0, 8, "Sex: M", ln=True)
pdf.cell(0, 8, "Expiry Date: 30/11/2027", ln=True)
pdf.cell(0, 8, "Sponsor: AL NOOR CONSTRUCTION LLC", ln=True)
pdf.set_font("Courier", size=10)
pdf.ln(6)
for line in (L1, L2, L3):
    pdf.cell(0, 6, line, ln=True)
pdf.output("/tmp/eid-test.pdf")
print("PDF written: /tmp/eid-test.pdf")
