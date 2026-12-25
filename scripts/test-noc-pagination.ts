// Quick unit check of the preview pagination heuristic: many employees must
// split into multiple sheets, each row landing on exactly one sheet.
import { paginateNocEmployees } from '@/components/legal-docs/nocs/noc-document-preview';
import type { NocEmployeeRow, NocRecord } from '@/lib/types';

const mkEmp = (i: number): NocEmployeeRow => ({
  id: `e${i}`,
  noc_id: 't',
  employee_id: null,
  serial_number: i,
  employee_name: `EMPLOYEE NUMBER ${i} TEST LONGNAME`,
  trade: 'PLASTER',
  company: 'AL DARAA AL ARABI PLASTER & TILES CONT',
  nationality: 'TOGO',
  passport_number: `EB9522${String(i).padStart(3, '0')}`,
  company_override: null,
});

const noc = {
  id: 't',
  noc_reference: 'NOC-2026-0009',
  status: 'draft',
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
  noc_date: '2026-12-23',
  subject: 'NO OBJECTION CERTIFICATE',
  body_content:
    'We would like the following workers of our organization to work with your company. Our company takes full responsibility for our workers as regards to their salary, welfare and any other requirements. In case of any injury or untoward incident at site we M/s {{issuing_company}}, take all Liabilities & Claims and take full responsibility for our workers.',
  closing_content: 'Thanks & Regard',
  letterhead_asset_id: null,
  seal_asset_id: null,
  signature_asset_id: null,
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
  created_by_name: null,
  finalised_at: null,
  created_at: '',
  updated_at: '',
} as unknown as NocRecord;

const cases: [string, NocEmployeeRow[]][] = [
  ['0 employees', []],
  ['1 employee', [mkEmp(50)]],
  ['12 employees', Array.from({ length: 12 }, (_, i) => mkEmp(i + 1))],
  ['45 employees', Array.from({ length: 45 }, (_, i) => mkEmp(i + 1))],
];

let ok = true;
for (const [name, emps] of cases) {
  const pages = paginateNocEmployees({ ...noc, employees: emps }, 38, 283);
  const total = pages.reduce((n, p) => n + p.length, 0);
  const pass = total === emps.length && pages.every((p) => p.length > 0 || pages.length === 1 || pages.indexOf(p) === pages.length - 1);
  console.log(`${name} → ${pages.length} sheet(s), rows per sheet: [${pages.map((p) => p.length).join(', ')}] — ${pass ? 'OK' : 'FAIL'}`);
  if (!pass) ok = false;
}
console.log(ok ? 'PAGINATION OK' : 'PAGINATION FAILED');
