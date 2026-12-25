"""Assert the generated NOC PDFs carry the reference-letter format on every page."""
import fitz

def check(name, path, expect_pages=None, furniture=True):
    doc = fitz.open(path)
    ok = True
    print(f"\n===== {name}: {len(doc)} pages =====")
    if expect_pages and len(doc) != expect_pages:
        print(f"  FAIL page count {len(doc)} != {expect_pages}")
        ok = False
    for i, page in enumerate(doc):
        t = page.get_text()
        must = []
        if furniture:
            must += [
                'ASM CONTRACTING LLC',                             # letterhead company name
                'Combination of Skills, Strength, Life & Ethics',  # footer tagline
            ]
        if i == 0:
            must += [
                'Noc: NOC-2026-0005',
                'To:',
                'Date: 23-12-2026',
                'M/s LEADERS-FORT CONTRACTING LLC',
                'PO Box 122505',
                'Subject:',
                'NO OBJECTION CERTIFICATE',
                'Project:',
                'SIDRA',
                'Sn.No', 'Continues', 'Name', 'Trade', 'Company', 'Nationality', 'Passport',
            ]
        else:
            must += ['Sn.No', 'Continues', 'Name', 'Trade', 'Company', 'Nationality', 'Passport']
        for m in must:
            if m not in t:
                print(f"  FAIL page {i+1}: missing {m!r}")
                ok = False
    # last page: the closing block
    last = doc[-1].get_text()
    for m in ['Thanks & Regard', 'ASM Contracting LLC', 'Ms. Mafeeda', '050 797 4153', 'noc@asmcontracting.ae']:
        if m not in last:
            print(f"  FAIL last page missing {m!r}")
            ok = False
    print('  ALL CHECKS PASSED' if ok else '  CHECKS FAILED')
    return ok

ok = True
ok &= check('ASM clone — soft copy (built-in letterhead)', '/tmp/nocpdf/out_asm_soft.pdf', expect_pages=1, furniture=True)
many = fitz.open('/tmp/nocpdf/out_many_soft.pdf')
ok &= check(f'Many employees — soft copy ({len(many)} pages)', '/tmp/nocpdf/out_many_soft.pdf', furniture=True)
ok &= check('ASM clone — hard copy (blank band)', '/tmp/nocpdf/out_asm_hard.pdf', expect_pages=1, furniture=False)

# hard copy must NOT carry the letterhead / tagline furniture
hard = fitz.open('/tmp/nocpdf/out_asm_hard.pdf')
ht = hard[0].get_text()
for absent in ['Combination of Skills', 'P.O. Box 97480, Sharjah, UAE', 'www.asmcontracting.ae']:
    if absent in ht:
        print(f'FAIL hard copy shows furniture: {absent!r}')
        ok = False
print('hard copy furniture check:', 'OK' if ok else 'FAILED')

# email colour check on the soft copy (blue link)
soft = fitz.open('/tmp/nocpdf/out_asm_soft.pdf')
blue_found = False
for block in soft[0].get_text('dict')['blocks']:
    if block.get('type') != 0:
        continue
    for line in block['lines']:
        for span in line['spans']:
            if 'noc@asmcontracting.ae' in span['text'] and span['color'] == 255:
                blue_found = True
print('email rendered in blue (link style):', 'OK' if blue_found else 'FAILED')
ok &= blue_found

print('\nRESULT:', 'ALL PASSED' if ok else 'FAILURES ABOVE')
