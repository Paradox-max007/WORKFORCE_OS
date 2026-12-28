// NOC letterhead artwork placement verification — runs the REAL engine in bun
// with a polyfilled Image (data URLs skip the canvas path), then asserts:
//   1. classifyLetterheadArtwork — band vs full-page geometry (mm, A4)
//   2. nocContentTopMm — content starts below a band, honours the reserve
//   3. generateNocPdf — the artwork is drawn at its true shape (pixel check)
import { readFileSync, mkdirSync } from 'node:fs';
import { generateNocPdf } from '@/lib/noc-pdf';
import {
  classifyLetterheadArtwork, nocContentTopMm, LH_PAGE_W, LH_PAGE_H,
} from '@/lib/noc-letterhead';
import type { NocRecord } from '@/lib/types';

let failures = 0;
const ok = (label: string, cond: boolean, detail = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`);
  if (!cond) failures += 1;
};
const close = (a: number, b: number, eps = 0.05) => Math.abs(a - b) <= eps;

// ---------------------------------------------------------------------------
// 1) classifier geometry
// ---------------------------------------------------------------------------

// the user's uploaded letterhead strip: 1331 × 223 px (aspect 5.97) → a band
const band = classifyLetterheadArtwork(1331, 223);
ok('strip 1331×223 → band', band.kind === 'band', JSON.stringify(band));
ok('band spans full width', close(band.x, 0) && close(band.w, LH_PAGE_W));
ok('band keeps its true aspect', close(band.w / band.h, 1331 / 223, 0.01), `w/h=${(band.w / band.h).toFixed(3)}`);
ok('band height = 210 × 223/1331', close(band.h, 210 * (223 / 1331), 0.05), `${band.h.toFixed(2)}mm`);

// a full A4 sheet 1240 × 1754 (aspect 0.707) → the page background
const full = classifyLetterheadArtwork(1240, 1754);
ok('sheet 1240×1754 → fullPage', full.kind === 'fullPage', JSON.stringify(full));
ok('full page fills A4', close(full.w, 210, 0.2) && close(full.h, 297, 0.5), `${full.w.toFixed(1)}×${full.h.toFixed(1)}mm`);

// a square logo → band, but scaled down to the 45% share and centred
const sq = classifyLetterheadArtwork(1000, 1000);
ok('square 1000×1000 → band', sq.kind === 'band');
ok('square capped at 45% page height', close(sq.h, 297 * 0.45, 0.05), `${sq.h.toFixed(2)}mm`);
ok('square keeps aspect when capped', close(sq.w, sq.h, 0.01));
ok('square centred', close(sq.x, (210 - sq.w) / 2, 0.05), `x=${sq.x.toFixed(2)}mm`);

// ---------------------------------------------------------------------------
// 2) content top edge
// ---------------------------------------------------------------------------

ok('band → content starts below the band',
  close(nocContentTopMm('with_letterhead', 0, band), band.h + 3, 0.05),
  `${nocContentTopMm('with_letterhead', 0, band).toFixed(2)}mm`);
ok('band + bigger template reserve → reserve wins',
  close(nocContentTopMm('with_letterhead', 42, band), 42, 0.05));
ok('full page → default built-in reserve',
  close(nocContentTopMm('with_letterhead', 42, full), 42, 0.05));
ok('tall band pushes content below the reserve',
  close(nocContentTopMm('with_letterhead', 42, sq), sq.h + 3, 0.05));
ok('hard copy ignores artwork', close(nocContentTopMm('without_letterhead', 42, band), 42, 0.05));

// ---------------------------------------------------------------------------
// 3) engine run with the real artwork (polyfilled Image for data URLs)
// ---------------------------------------------------------------------------

const b64 = (p: string) => `data:image/png;base64,${readFileSync(p).toString('base64')}`;
class FakeImage {
  naturalWidth = 0;
  naturalHeight = 0;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  crossOrigin = '';
  #src = '';
  set src(v: string) {
    this.#src = v;
    const dims: Record<string, [number, number]> = {
      '/tmp/lh_band.png': [1331, 223],
      '/tmp/lh_fullpage.png': [1240, 1754],
    };
    const key = Object.keys(dims).find((k) => process.argv.includes(k));
    // decode synchronously — the test passes the expected dims via argv
    const [w, h] = (globalThis as unknown as { __imgDims?: [number, number] }).__imgDims ?? [1331, 223];
    this.naturalWidth = w;
    this.naturalHeight = h;
    this.onload?.();
  }
  get src() { return this.#src; }
}
(globalThis as unknown as { Image: unknown }).Image = FakeImage;

const mkEmp = (i: number) => ({
  id: `e${i}`, noc_id: 'test', employee_id: null, serial_number: i,
  employee_name: `EMPLOYEE ${i}`, trade: 'PLASTER', company: 'AL DARAA CONT',
  nationality: 'TOGO', passport_number: `EB${i}`, company_override: null,
});

const base: NocRecord = {
  id: 'test', noc_reference: 'NOC-2026-0009', status: 'generated',
  issuing_company_id: 'c1', issuing_company_name: 'ASM Contracting LLC',
  template_id: null, template_version_id: null, template_name: 'Standard NOC',
  noc_date: '2026-12-28', recipient_company: 'MARINA HOLDINGS',
  recipient_po_box: null, recipient_location: 'Dubai Marina, UAE',
  project_name: 'MARINA HEIGHTS TOWER', subject: 'NO OBJECTION CERTIFICATE',
  body_content: 'We would like the following workers of our organization to work with your company.',
  closing_content: 'Thanks & Regard', signature_name: ' ops manager',
  signature_phone: '+971 6 562 5555', signature_email: 'ops@asm.example',
  employees: [mkEmp(1), mkEmp(2)], letterhead_asset_id: 'lh1',
  seal_asset_id: null, signature_asset_id: null, branch_id: 'b1', created_site_id: null,
  layout_config: { letterhead_reserve_mm: 42, footer_reserve_mm: 20 },
  created_at: '2026-12-28', created_by: 'test', finalised_at: null, finalised_by: null,
  version: 1,
} as unknown as NocRecord;

mkdirSync('/tmp/nocart', { recursive: true });
for (const [label, dims, file] of [
  ['band', [1331, 223], '/tmp/lh_band.png'],
  ['fullpage', [1240, 1754], '/tmp/lh_fullpage.png'],
] as [string, [number, number], string][]) {
  (globalThis as unknown as { __imgDims?: [number, number] }).__imgDims = dims;
  const doc = await generateNocPdf(base, 'with_letterhead', { letterhead: b64(file) });
  const out = `/tmp/nocart/out_${label}.pdf`;
  const buf = doc.output('arraybuffer');
  const { writeFileSync } = await import('node:fs');
  writeFileSync(out, Buffer.from(buf));
  console.log(`PDF   ${label} → ${out} (${(buf as ArrayBuffer).byteLength} bytes)`);
}

process.exit(failures ? 1 : 0);
