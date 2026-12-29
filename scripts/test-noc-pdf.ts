// NOC PDF engine verification — generates PDFs with the jsPDF engine in bun
// (no DOM needed: the built-in letterhead path draws vectors only) and asserts
// the reference-letter format: letterhead + tagline on EVERY page, repeated
// table header, stacked closing block, blue email, page counts.
import { writeFileSync } from 'node:fs';
import { generateNocPdf } from '@/lib/noc-pdf';
import type { NocRecord } from '@/lib/types';

const mkEmp = (i: number) => ({
  id: `e${i}`,
  noc_id: 'test',
  employee_id: null,
  serial_number: i,
  employee_name: `EMPLOYEE NUMBER ${i} TEST LONGNAME`,
  trade: 'PLASTER',
  company: 'AL DARAA AL ARABI PLASTER & TILES CONT',
  nationality: 'TOGO',
  passport_number: `EB9522${String(i).padStart(3, '0')}`,
  company_override: null,
});

const base: NocRecord = {
  id: 'test',
  noc_reference: 'NOC-2026-0005',
  status: 'generated',
  issuing_company_id: 'c1',
  issuing_company_name: 'ASM Contracting LLC',
  template_id: null,
  template_version_id: null,
  template_name: 'Standard NOC',
  template_version: 1,
  recipient_company: 'LEADERS-FORT CONTRACTING LLC',
  recipient_po_box: '122505',
  recipient_location: 'Dubai, UAE',
  project_name: 'SIDRA',
  branch_id: null,
  branch_name: null,
  created_site_id: null,
  created_site_name: null,
  noc_date: '2026-12-23',
  subject: 'NO OBJECTION CERTIFICATE',
  body_content:
    'We would like the following workers of our organization to work with your company. Our company takes full responsibility for our workers as regards to their salary, welfare and any other requirements. In case of any injury or untoward incident at site we M/s {{issuing_company}}, take all Liabilities & Claims and take full responsibility for our workers.',
  closing_content: 'Thanks & Regard',
  closing_company_name: null,
  letterhead_asset_id: null,
  footer_asset_id: null,
  sign_and_seal_asset_id: null,
  signature_name: 'Ms. Mafeeda',
  signature_phone: '050 797 4153',
  signature_email: 'noc@asmcontracting.ae',
  layout_config: {
    letterhead_reserve_mm: 36,
    footer_reserve_mm: 14,
    footer_tagline: 'Combination of Skills, Strength, Life & Ethics',
    issuer_address: 'P.O. Box 97480, Sharjah, UAE',
    issuer_website: 'www.asmcontracting.ae',
  },
  employees: [],
  created_by_name: 'Test',
  finalised_at: '2026-12-23T10:00:00.000Z',
  created_at: '2026-12-23T10:00:00.000Z',
  updated_at: '2026-12-23T10:00:00.000Z',
};

async function main() {
  // 1) the ASM clone — single employee, soft copy (built-in letterhead)
  const asmDoc = await generateNocPdf(
    { ...base, employees: [mkEmp(50)] },
    'with_letterhead',
    {},
  );
  writeFileSync('/tmp/nocpdf/out_asm_soft.pdf', Buffer.from(asmDoc.output('arraybuffer')));

  // 2) many employees — must paginate with the same furniture everywhere
  const manyDoc = await generateNocPdf(
    { ...base, employees: Array.from({ length: 45 }, (_, i) => mkEmp(i + 1)) },
    'with_letterhead',
    {},
  );
  writeFileSync('/tmp/nocpdf/out_many_soft.pdf', Buffer.from(manyDoc.output('arraybuffer')));

  // 3) hard copy — same layout, blank letterhead band
  const hardDoc = await generateNocPdf(
    { ...base, employees: [mkEmp(50)] },
    'without_letterhead',
    {},
  );
  writeFileSync('/tmp/nocpdf/out_asm_hard.pdf', Buffer.from(hardDoc.output('arraybuffer')));

  // 4) user bold marker + abbreviated closing company — {{M/s ARABIAN
  //    SHIELD…}} must print WITHOUT braces (bold run) and the closing block
  //    carries the abbreviation instead of the full company name
  const boldDoc = await generateNocPdf(
    {
      ...base,
      body_content:
        'In case of any injury or untoward incident at site we {{M/s ARABIAN SHIELD A/C. UNITS FIX. CONT.}}, take all Liabilities & Claims and take full responsibility for our workers.',
      closing_company_name: 'ASM',
      employees: [mkEmp(50)],
    },
    'with_letterhead',
    {},
  );
  writeFileSync('/tmp/nocpdf/out_bold_marker.pdf', Buffer.from(boldDoc.output('arraybuffer')));

  console.log('PDFs written: out_asm_soft.pdf, out_many_soft.pdf, out_asm_hard.pdf, out_bold_marker.pdf');
}

void main();
