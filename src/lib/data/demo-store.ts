// ============================================================================
// PULSE Workforce OS — Demo mode in-memory database store
// ----------------------------------------------------------------------------
// When no Supabase credentials are configured the app runs in demo mode:
// a fully functional in-memory database persisted to localStorage and synced
// across browser tabs (BroadcastChannel) — including "realtime" events.
// In production (Supabase env vars set) none of this code path is used.
// ============================================================================

import {
  type Attendance,
  type Branch,
  type CancellationRequest,
  type Camp,
  type CardType,
  type Company,
  type DeductionSettings,
  type Employee,
  type ExperienceTier,
  type Fine,
  type IcpTrackingStatus,
  type LeaveRequest,
  type LegalDocStatus,
  type MedicineLineItem,
  type MenuKey,
  type NocCompanyAsset,
  type NocDocumentMeta,
  type NocRecord,
  type NocTemplate,
  type NocTemplateVersion,
  type Notification,
  type PermissionKey,
  type Profile,
  type SalaryRole,
  type SharedSheetSnapshot,
  type Site,
  type SiteSettings,
  type SiteTransfer,
  type TerminationLetter,
  type Trade,
  type UniformEntry,
  type Warning,
} from '@/lib/types';
import { ABSENT_DEDUCTION_FREE_DAYS, ABSENT_DEDUCTION_RATE, DEFAULT_NOC_LAYOUT, DEFAULT_SITE_SETTINGS } from '@/lib/types';
import { calcIcpAlertDate, cleanIcpNationality, icpTotal } from '@/lib/icp';
import { NOC_DEFAULT_BODY, NOC_DEFAULT_CLOSING, nextNocReference } from '@/lib/noc';
import { refreshPayrollPeriod } from './demo-salary';

export interface DemoProfile extends Profile {
  password: string;
}

// ---- trade & salary demo rows (mirror the Postgres tables) --------------------

export interface DemoTradeRate {
  id: string;
  trade_id: string;
  salary_role: SalaryRole;
  experience_tier: ExperienceTier;
  hourly_rate: number;
  effective_from: string; // YYYY-MM-DD
  effective_to: string | null;
  created_by: string | null;
  created_at: string;
}

export interface DemoSalaryAssignment {
  id: string;
  employee_id: string;
  trade_id: string;
  salary_role: SalaryRole;
  effective_from: string;
  effective_to: string | null;
  created_by: string | null;
  created_at: string;
}

/** CUSTOM rate row (mirrors the employee_trade_rate Postgres table,
 *  20270104) — a per-employee × trade flat hourly override. */
export interface DemoEmployeeTradeRate {
  id: string;
  employee_id: string;
  trade_id: string;
  hourly_rate: number;
  effective_from: string;
  effective_to: string | null;
  created_by: string | null;
  created_at: string;
}

export interface DemoPayrollPeriod {
  id: string;
  year: number;
  month: number;
  status: 'draft' | 'finalized';
  created_by: string | null;
  finalized_by: string | null;
  finalized_at: string | null;
  created_at: string;
}

export interface DemoPayrollEmployee {
  id: string;
  payroll_period_id: string;
  employee_id: string;
  opening_lifetime_hours: number;
  closing_lifetime_hours: number;
  total_hours: number;
  unrated_hours: number;
  unassigned_hours: number;
  gross_salary: number;
  advance: number;
  /** how much of the advance came from the Advance Book (due records
   *  scheduled for this period — folded in by syncAdvanceBookPeriod) */
  advance_book_applied: number;
  deduction: number;
  /** how much of the deduction came from UNPAID medicine records scheduled
   *  for this period — folded in by syncMedicinePeriod (mirrors the
   *  payroll_employee.medicine_deduction_applied column) */
  medicine_deduction_applied: number;
  /** automatic absent deduction (absences beyond the configured free days
   *  × the configured amount — db.deductionSettings); when EDITED on the
   *  Payroll page this holds the ACTUAL amount and the flag below is true */
  absent_deduction: number;
  /** true → absent_deduction was hand-edited on the Payroll page — the
   *  stored amount has priority and survives every recalculation */
  absent_deduction_edited: boolean;
  net_salary: number;
  payment_status: 'unpaid' | 'paid';
  paid_at: string | null;
  paid_by: string | null;
  notes: string | null;
  trade_id_snapshot: string | null;
  salary_role_snapshot: SalaryRole;
  /** true → hand-edited in the Salary Sheet; recalculation never touches it */
  manually_edited: boolean;
}

export interface DemoPayrollSite {
  id: string;
  payroll_employee_id: string;
  site_id: string | null;
  site_name_snapshot: string;
  total_hours: number;
  below_threshold_hours: number;
  qualified_hours: number;
  standard_hours: number;
  team_leader_hours: number;
  supervisor_hours: number;
  gross_salary: number;
  has_missing_rate: boolean;
  manually_edited: boolean;
}

export interface DemoPayrollLine {
  id: string;
  payroll_employee_id: string;
  site_id: string | null;
  site_name_snapshot: string;
  attendance_date: string;
  trade_id: string | null;
  trade_name_snapshot: string;
  salary_role_snapshot: SalaryRole;
  experience_tier: ExperienceTier;
  hours: number;
  hourly_rate: number;
  gross_amount: number;
  /** true → priced by a CUSTOM per-employee rate (20270104; teal in the UI) */
  is_custom_rate?: boolean;
}

export interface DemoAuditEntry {
  id: string;
  period_id: string | null;
  trade_id: string | null;
  action: string;
  actor_id: string | null;
  actor_name: string | null;
  details: string | null;
  created_at: string;
}

/** Approved time card hours for one (period, site, employee) — entered per
 *  site on the Salary Sheet. Lives OUTSIDE the regenerated calculation
 *  rows so drafts never wipe it (mirrors the payroll_time_card table).
 *  carryover_applied tracks how much of this period's NEGATIVE difference
 *  currently sits in the NEXT month's advance (idempotency). */
export interface DemoPayrollTimeCard {
  id: string;
  payroll_period_id: string;
  site_id: string;
  employee_id: string;
  time_card_hours: number;
  /** how much of this entry's negative difference is currently applied to
   *   the next month's advance (only the employee-level SUM is meaningful —
   *   rebalanced onto the first entry on every save) */
  carryover_applied: number;
  updated_at: string;
  updated_by: string | null;
}

/** One advance ledger row (mirrors the advance_record table). Status is
 *  DERIVED at read time: cleared = the cut month's payroll row is PAID and
 *  the record was folded into it (applied_amount > 0). source_period_id
 *  links a record to the payroll period whose TIME CARD produced it (a
 *  carryover advance; null → a normal, manually added record). */
export interface DemoAdvanceRecord {
  id: string;
  employee_id: string;
  amount: number;
  given_date: string;
  cut_year: number;
  cut_month: number;
  /** how much of this record is currently inside the cut month's advance */
  applied_amount: number;
  note: string | null;
  /** set → born from a time-card carryover (one record per source period) */
  source_period_id: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

/** One basic medicine of the dispensary stock (mirrors the medicine table). */
export interface DemoMedicine {
  id: string;
  name: string;
  rate_per_tablet: number;
  quantity_available: number;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

/** One medicine dispense record (mirrors the medicine_record table): what an
 *  employee took (item SNAPSHOTS), when (date + time), and whether they paid.
 *  UNPAID records deduct from the coming salary — syncMedicinePeriod folds
 *  the amount into that month's Deduction column (applied_amount tracks the
 *  folded part; paid records keep cut_year/cut_month null and never touch
 *  payroll). */
export interface DemoMedicineRecord {
  id: string;
  employee_id: string;
  /** date AND time the employee took the medicines */
  dispensed_at: string;
  items: MedicineLineItem[];
  total_amount: number;
  paid: boolean;
  paid_at: string | null;
  /** salary month an UNPAID record deducts from (null when paid) */
  cut_year: number | null;
  cut_month: number | null;
  /** how much currently sits inside the cut month's Deduction column */
  applied_amount: number;
  created_by: string | null;
  created_at: string;
}

/** Default dispensary stock — the basic medicines every demo starts with
 *  (also used to HEAL older localStorage databases that predate the
 *  Medicine Registry, so existing demo users see stock immediately). */
export const defaultMedicines = (): DemoMedicine[] => {
  const t = nowISO();
  const mk = (name: string, rate: number, qty: number): DemoMedicine => ({
    id: uid(), name, rate_per_tablet: rate, quantity_available: qty,
    is_active: true, created_at: t, updated_at: t,
  });
  return [
    mk('Paracetamol 500mg', 0.5, 500),
    mk('Ibuprofen 400mg', 0.75, 300),
    mk('Amoxicillin 500mg', 1.25, 200),
    mk('Cetirizine 10mg', 0.4, 400),
    mk('ORS Sachet', 1, 150),
    mk('Bandage Roll', 2, 80),
  ];
};

/** Default materials stock — what every demo starts with (also used to HEAL
 * older localStorage databases that predate the material catalog, so
 * existing demo users can issue from stock immediately). Uniforms and shoes
 * need a size at issue time. */
export const defaultUniformMaterials = (): DemoUniformMaterial[] => {
  const t = nowISO();
  const mk = (name: string, needsSize: boolean, qty: number): DemoUniformMaterial => ({
    id: uid(), name, needs_size: needsSize, quantity_available: qty,
    is_active: true, created_at: t, updated_at: t,
  });
  return [
    mk('Uniform', true, 50),
    mk('Shoes', true, 50),
    mk('Helmet', false, 50),
    mk('Bottle', false, 50),
    mk('Safety Jacket', false, 50),
    mk('Mattress', false, 50),
    mk('Pillow', false, 50),
  ];
};

/** One material of the uniform store (mirrors the uniform_material table). */
export interface DemoUniformMaterial {
  id: string;
  name: string;
  /** true → issuing this material records a SIZE (shoes / uniforms) */
  needs_size: boolean;
  quantity_available: number;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

// ---------------------------------------------------------------------------
// NOC demo seeds — templates (company-independent, also used to HEAL older
// localStorage databases) + canvas-generated branding assets
// ---------------------------------------------------------------------------

/** Default NOC templates every demo starts with (PRD §5 step 2 examples).
 *  Company-independent (company_id null) so they heal into ANY database. */

/** The pre-restyle default declaration — matched by the localStorage heal to
 *  refresh master templates that still carry it (frozen NOC snapshots keep
 *  whatever they were issued with). */
const LEGACY_NOC_DEFAULT_BODY = `We want the following workers of our organization to work with your company. Our company takes full responsibility for workers' salaries, welfare, and other requirements. In case of any injury or untoward incident at the site, we {{issuing_company}} take all liabilities and claims and take full responsibility for our workers.`;

export function defaultNocTemplates(): NocTemplate[] {
  const t = nowISO();
  const mk = (
    name: string, description: string, body: string, isActive = true,
  ): NocTemplate => ({
    id: uid(), name, description, company_id: null, company_name: null,
    subject: 'NO OBJECTION CERTIFICATE',
    body_content: body,
    closing_content: NOC_DEFAULT_CLOSING,
    layout_config: { ...DEFAULT_NOC_LAYOUT },
    is_active: isActive,
    version: 1,
    created_by_name: 'Amira Sultan',
    created_at: t,
    updated_at: t,
  });
  return [
    mk(
      'Standard NOC',
      'Standard employee deployment — the reference NOC declaration',
      NOC_DEFAULT_BODY,
    ),
    mk(
      'Site Deployment NOC',
      'Workers assigned to a specific project / client site',
      `We hereby certify that we have no objection to the below-mentioned workers of {{issuing_company}} being deployed to work at {{project_name}} for {{recipient_company}}. Our company remains their sole employer and takes full responsibility for their salaries, welfare, accommodation and all other requirements throughout the assignment.`,
    ),
    mk(
      'Client-Specific NOC',
      'Custom client requirements — duplicate and adapt per client',
      `This is to certify that {{issuing_company}} has no objection to the following workers performing their duties under the supervision of {{recipient_company}} at {{project_name}}. All contractual obligations, salaries and welfare requirements remain the responsibility of {{issuing_company}}.`,
    ),
  ];
}

/** Draw a full-A4 letterhead PNG (header band + footer band, transparent-free
 *  white middle) with the canvas API — the demo letterhead asset. Returns
 *  null outside the browser (SSR). */
export function buildDemoLetterhead(companyName: string, accent = '#7c3aed'): string | null {
  if (typeof document === 'undefined') return null;
  const W = 1240, H = 1754; // A4 @ ~150dpi
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  const g = canvas.getContext('2d');
  if (!g) return null;
  g.fillStyle = '#ffffff';
  g.fillRect(0, 0, W, H);
  // header — company name + tagline
  g.fillStyle = '#1e293b';
  g.font = 'bold 46px Georgia, "Times New Roman", serif';
  g.textAlign = 'left';
  g.fillText(companyName, 70, 96);
  g.fillStyle = accent;
  g.font = '17px Georgia, serif';
  g.fillText('MANPOWER SUPPLY & FACILITY SERVICES', 73, 128);
  // header — address block (right)
  g.fillStyle = '#64748b';
  g.font = '15px Georgia, serif';
  g.textAlign = 'right';
  g.fillText('P.O. Box 283246, Dubai, United Arab Emirates', W - 70, 86);
  g.fillText('Tel: +971 4 123 4567   ·   noc@pulse.example', W - 70, 110);
  // rules
  g.strokeStyle = accent;
  g.lineWidth = 5;
  g.beginPath(); g.moveTo(70, 152); g.lineTo(W - 70, 152); g.stroke();
  g.strokeStyle = '#cbd5e1';
  g.lineWidth = 1.5;
  g.beginPath(); g.moveTo(70, 164); g.lineTo(W - 70, 164); g.stroke();
  // footer band
  g.beginPath(); g.moveTo(70, H - 104); g.lineTo(W - 70, H - 104); g.stroke();
  g.fillStyle = '#64748b';
  g.font = '16px Georgia, serif';
  g.textAlign = 'center';
  g.fillText(`${companyName}   ·   Tel: +971 4 123 4567   ·   Email: noc@pulse.example   ·   Dubai, U.A.E.`, W / 2, H - 74);
  return canvas.toDataURL('image/png');
}

/** Draw a round company seal (double ring + initials) as a transparent PNG. */
export function buildDemoSeal(companyName: string): string | null {
  if (typeof document === 'undefined') return null;
  const S = 380;
  const canvas = document.createElement('canvas');
  canvas.width = S; canvas.height = S;
  drawSealInto(canvas.getContext('2d'), companyName, S);
  return canvas.toDataURL('image/png');
}

/** The seal's vector art — shared by the standalone (legacy) seal and the
 *  combined sign & seal stamp. */
function drawSealInto(g: CanvasRenderingContext2D | null, companyName: string, S: number): void {
  if (!g) return;
  const c = S / 2;
  g.strokeStyle = '#1e3a8a';
  g.lineWidth = S * 0.026;
  g.beginPath(); g.arc(c, c, c - 12, 0, Math.PI * 2); g.stroke();
  g.lineWidth = 3;
  g.beginPath(); g.arc(c, c, c - 34, 0, Math.PI * 2); g.stroke();
  // registration triangles (top / bottom)
  const tri = (y: number, dir: 1 | -1) => {
    g.beginPath();
    g.moveTo(c - 11, y); g.lineTo(c + 11, y); g.lineTo(c, y + dir * 16); g.closePath();
    g.fillStyle = '#1e3a8a'; g.fill();
  };
  tri(52, 1); tri(S - 52, -1);
  // initials — the company's brand word when it is short ("ASM Contracting
  // LLC" → "ASM", matching the built-in letterhead), else classic initials
  const sealWords = companyName.trim().split(/\s+/).filter((w) => /[a-z0-9]/i.test(w[0] ?? ''));
  const firstWord = (sealWords[0] ?? 'NOC').replace(/[^a-z0-9]/gi, '');
  const initials = (firstWord.length >= 2 && firstWord.length <= 3
    ? firstWord.toUpperCase()
    : sealWords.map((w) => w[0]!.toUpperCase()).slice(0, 3).join('')) || 'NOC';
  g.fillStyle = '#1e3a8a';
  g.font = `bold ${initials.length > 2 ? S * 0.23 : S * 0.27}px Georgia, serif`;
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillText(initials, c, c - 14);
  g.font = '15px Georgia, serif';
  g.fillText(companyName.toUpperCase().slice(0, 34), c, c + 48);
  g.font = '13px Georgia, serif';
  g.fillText('DUBAI · U.A.E.', c, c + 72);
}

/** The signature's vector strokes — shared by the standalone (legacy)
 *  signature and the combined sign & seal stamp. Drawn around (x0, yMid)
 *  scaled by `k`. */
function drawSignatureInto(g: CanvasRenderingContext2D | null, x0: number, yMid: number, k: number): void {
  if (!g) return;
  g.strokeStyle = '#1e3a8a';
  g.lineWidth = 4.5 * k;
  g.lineCap = 'round';
  g.lineJoin = 'round';
  g.beginPath();
  g.moveTo(x0 + 64 * k, yMid - 20 * k);
  g.bezierCurveTo(x0 + 92 * k, yMid - 110 * k, x0 + 136 * k, yMid - 110 * k, x0 + 124 * k, yMid - 38 * k);
  g.bezierCurveTo(x0 + 118 * k, yMid + 2 * k, x0 + 164 * k, yMid + 4 * k, x0 + 196 * k, yMid - 48 * k);
  g.bezierCurveTo(x0 + 222 * k, yMid - 88 * k, x0 + 254 * k, yMid - 78 * k, x0 + 258 * k, yMid - 44 * k);
  g.bezierCurveTo(x0 + 263 * k, yMid - 12 * k, x0 + 308 * k, yMid - 18 * k, x0 + 340 * k, yMid - 54 * k);
  g.bezierCurveTo(x0 + 362 * k, yMid - 82 * k, x0 + 398 * k, yMid - 72 * k, x0 + 402 * k, yMid - 44 * k);
  g.bezierCurveTo(x0 + 406 * k, yMid - 22 * k, x0 + 438 * k, yMid - 26 * k, x0 + 456 * k, yMid - 46 * k);
  g.stroke();
  // flourish underline
  g.lineWidth = 2.2 * k;
  g.beginPath();
  g.moveTo(x0 + 64 * k, yMid + 10 * k);
  g.quadraticCurveTo(x0 + 260 * k, yMid, x0 + 456 * k, yMid + 8 * k);
  g.stroke();
  g.beginPath();
  g.arc(x0 + 468 * k, yMid + 6 * k, 3 * k, 0, Math.PI * 2);
  g.fillStyle = '#1e3a8a'; g.fill();
}

/** Draw a cursive-style signature (bezier strokes + underline) as a transparent PNG. */
export function buildDemoSignature(_signatory: string): string | null {
  if (typeof document === 'undefined') return null;
  const W = 520, H = 170;
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  drawSignatureInto(canvas.getContext('2d'), 0, 88, 1);
  return canvas.toDataURL('image/png');
}

/** Draw the COMBINED sign & seal stamp as one transparent PNG — the round
 *  company seal with the cursive signature sweeping over it, exactly the
 *  single-image stamp the NOC closing block prints. */
export function buildDemoSignAndSeal(companyName: string): string | null {
  if (typeof document === 'undefined') return null;
  const W = 560, H = 300;
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  const g = canvas.getContext('2d');
  if (!g) return null;
  // the seal, scaled to ~240px, seated bottom-right (drawn through an
  // offscreen canvas so the translation is exact)
  const off = document.createElement('canvas');
  off.width = 240; off.height = 240;
  drawSealInto(off.getContext('2d'), companyName, 240);
  g.drawImage(off, W - 250, H - 246);
  // the signature sweeping over the seal's upper-left
  drawSignatureInto(g, 10, 150, 1.05);
  return canvas.toDataURL('image/png');
}

/** Draw a wide footer band strip — the bottom-of-page twin of the
 *  letterhead: company name + a tagline between two rules. */
export function buildDemoFooter(companyName: string): string | null {
  if (typeof document === 'undefined') return null;
  const W = 1680, H = 230;
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  const g = canvas.getContext('2d');
  if (!g) return null;
  g.fillStyle = '#ffffff';
  g.fillRect(0, 0, W, H);
  g.strokeStyle = '#111111';
  g.lineWidth = 4;
  g.beginPath(); g.moveTo(10, 8); g.lineTo(W - 10, 8); g.stroke();
  g.lineWidth = 2;
  g.beginPath(); g.moveTo(10, H - 8); g.lineTo(W - 10, H - 8); g.stroke();
  g.fillStyle = '#111111';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.font = 'bold 54px Helvetica, Arial, sans-serif';
  g.fillText(companyName.toUpperCase(), W / 2, 78);
  g.font = 'italic 34px Helvetica, Arial, sans-serif';
  g.fillStyle = '#374151';
  g.fillText('Combination of Skills, Strength, Life & Ethics', W / 2, 152);
  return canvas.toDataURL('image/png');
}

/** Default per-company branding assets for the demo. ASM Contracting LLC
 *  (the reference-letter restyle showcase) stores NO letterhead — its soft
 *  copy carries the BUILT-IN vector letterhead from lib/noc-letterhead.ts. */
export function defaultNocAssetsForCompany(
  company: Company,
  opts?: { withoutLetterhead?: boolean; withoutFooter?: boolean },
): NocCompanyAsset[] {
  const t = nowISO();
  const mk = (
    asset_type: NocCompanyAsset['asset_type'], asset_name: string,
    dataUrl: string | null, isDefault: boolean,
  ): NocCompanyAsset => ({
    id: uid(), company_id: company.id, company_name: company.name,
    asset_type, asset_name,
    storage_path: `demo://${company.id}/${asset_type}/${uid()}`,
    data_url: dataUrl,
    mime_type: 'image/png',
    is_default: isDefault,
    is_active: true,
    created_at: t,
  });
  return [
    ...(opts?.withoutLetterhead ? [] : [
      mk('letterhead', `${company.name} — Letterhead`, buildDemoLetterhead(company.name), true),
    ]),
    ...(opts?.withoutFooter ? [] : [
      mk('footer', `${company.name} — Footer`, buildDemoFooter(company.name), true),
    ]),
    mk('sign_and_seal', `${company.name} — Sign & Seal`, buildDemoSignAndSeal(company.name), true),
  ];
}

/** The demo NOC cloned from the reference letter (ASM Contracting LLC →
 *  LEADERS-FORT CONTRACTING LLC, project SIDRA) — showcases the built-in
 *  letterhead + the restyled format. Shared by the fresh seed AND the
 *  localStorage heal so existing demo databases receive it too. */
export function buildAsmDemoNoc(
  asm: Company,
  template: Pick<NocTemplate, 'id' | 'name' | 'version' | 'subject' | 'body_content' | 'closing_content'> | null,
  templateVersionId: string | null,
  createdBy: string,
  nocReference: string,
  nocDate: string,
  finalisedAt: string,
  branding?: { signAndSealAssetId?: string | null },
): NocRecord {
  const id = uid();
  return {
    id,
    noc_reference: nocReference,
    status: 'generated',
    issuing_company_id: asm.id,
    issuing_company_name: asm.name,
    template_id: template?.id ?? null,
    template_version_id: templateVersionId,
    template_name: template?.name ?? 'Standard NOC',
    template_version: template?.version ?? 1,
    recipient_company: 'LEADERS-FORT CONTRACTING LLC',
    recipient_po_box: '122505',
    recipient_location: 'Dubai, UAE',
    project_name: 'SIDRA',
    branch_id: null, // pre-feature seed record — branchless, like an old import
    branch_name: null,
    created_site_id: null,
    created_site_name: null,
    noc_date: nocDate,
    subject: template?.subject ?? 'NO OBJECTION CERTIFICATE',
    body_content: template?.body_content ?? NOC_DEFAULT_BODY,
    closing_content: template?.closing_content ?? NOC_DEFAULT_CLOSING,
    closing_company_name: null, // → the full issuing company name
    letterhead_asset_id: null, // → the built-in letterhead in soft copy
    footer_asset_id: null,     // → the built-in footer bar in soft copy
    sign_and_seal_asset_id: branding?.signAndSealAssetId ?? null,
    signature_name: 'Ms. Mafeeda',
    signature_phone: '050 797 4153',
    signature_email: 'noc@asmcontracting.ae',
    layout_config: {
      ...DEFAULT_NOC_LAYOUT,
      issuer_address: 'P.O. Box 97480, Sharjah, UAE',
      issuer_website: 'www.asmcontracting.ae',
    },
    employees: [{
      id: uid(),
      noc_id: id,
      employee_id: null, // snapshot-only row, exactly like the reference letter
      serial_number: 50,
      employee_name: 'MALIKI AMOUSSOU HILTI',
      trade: 'HILTI',
      company: 'AL DARAA AL ARABI PLASTER & TILES CONT',
      nationality: 'TOGO',
      passport_number: 'EB952227',
      company_override: 'AL DARAA AL ARABI PLASTER & TILES CONT',
    }],
    created_by_name: createdBy,
    finalised_at: finalisedAt,
    created_at: finalisedAt,
    updated_at: finalisedAt,
  };
}

/** One row of a company's legal / documentation sheet (mirrors the
 *  legal_document table): the visa & legal details of an employee (or an
 *  incoming new joiner not yet on the employee directory). company_name is
 *  the SHEET snapshot; the live name is joined at read time. */
export interface DemoLegalDocument {
  id: string;
  company_id: string;
  /** sheet snapshot (kept even if the company row ever disappears) */
  company_name: string;
  /** optional link to the employee directory row (new joiners may not have one) */
  employee_id: string | null;
  employee_name: string;
  employee_code: string | null;
  nationality: string | null;
  passport_number: string | null;
  passport_issue_date: string | null;
  passport_expiry_date: string | null;
  profession: string | null;
  visa_type: string | null;
  entry_date: string | null;
  icp_file_number: string | null;
  medical_fitness_date: string | null;
  emirates_id_number: string | null;
  emirates_id_expiry: string | null;
  visa_stamping_date: string | null;
  visa_valid_until: string | null;
  work_permit_number: string | null;
  work_permit_issue_date: string | null;
  work_permit_expiry: string | null;
  labour_card_number: string | null;
  status: LegalDocStatus;
  remarks: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

// ICP Expiry Tracking rows (mirrors the icp_tracking_record table,
// 20261218 PRD) — the editable spreadsheet behind the Legal / Documentation
// page's ICP Expiry tab. calculated_expiry_date is maintained by the demo
// data layer (actual − 5 calendar days), mirroring the SQL generated column.
export interface DemoIcpRecord {
  id: string;
  company_id: string;
  company_name: string;
  employee_id: string | null;
  employee_name: string;
  arabic_name: string | null;
  unified_number: string;
  profession: string | null;
  nationality: string | null;
  actual_icp_expiry_date: string | null;
  calculated_expiry_date: string | null;
  icp_status: string | null;
  branch_id: string | null;
  branch_name: string | null;
  class: string | null;
  tracking_status: IcpTrackingStatus;
  appointment_date: string | null;
  appointment_booked_by: string | null;
  appointment_booked_at: string | null;
  iloe: number | null;
  whi: number | null;
  icp_fee: number | null;
  fines: number | null;
  icp_id: string | null;
  /** always ILOE + WHI + ICP fee + FINES — recomputed on every save and
   *  when older rows are healed from localStorage */
  total_expenses: number | null;
  completed_at: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

/** mirrors icp_import_batch — the audit row of every bulk import */
export interface DemoIcpImportBatch {
  id: string;
  company_id: string;
  company_name: string;
  source: 'icp_paste' | 'excel';
  imported_by: string | null;
  imported_at: string;
  total_detected: number;
  successful: number;
  updated: number;
  skipped: number;
  failed: number;
  source_text: string;
  results_json: string;
}

/** mirrors icp_appointment — append-only appointment history */
export interface DemoIcpAppointment {
  id: string;
  record_id: string;
  appointment_date: string;
  booked_at: string;
  booked_by: string | null;
  previous_appointment_date: string | null;
  status: 'booked' | 'rescheduled' | 'cancelled' | 'completed';
  cancellation_reason: string | null;
  notes: string | null;
}

/** mirrors icp_history — append-only record change audit */
export interface DemoIcpHistoryEntry {
  id: string;
  record_id: string;
  employee_name: string;
  summary: string;
  changed_by: string | null;
  changed_at: string;
}

/** mirrors icp_notification_log — hourly-cycle idempotency keys */
export interface DemoIcpNotificationLog {
  id: string;
  record_id: string;
  profile_id: string;
  cycle_key: string;
  created_at: string;
  delivered_at: string | null;
}

// NOC — No Objection Certificates (Automated NOC Preparation System PRD).
// The demo store persists the PUBLIC shapes directly: NocRecord keeps its
// employee snapshot rows nested (the SQL side stores them in noc_employee and
// the RPC re-nests them — the API contract is identical). Demo branding
// assets carry inline PNG data URLs in data_url (canvas-generated seeds or
// user uploads); storage_path is decorative in demo mode.
//
// nocTemplates / nocTemplateVersions / nocAssets / nocRecords / nocDocuments

export interface DemoDB {
  version: number;
  profiles: DemoProfile[];
  sites: Site[];
  camps: Camp[];
  employees: Employee[];
  attendance: Attendance[];
  notifications: Notification[];
  warnings: Warning[];
  fines: Fine[];
  terminationLetters: TerminationLetter[];
  leaveRequests: LeaveRequest[];
  cancellationRequests: CancellationRequest[];
  uniforms: UniformEntry[];
  menuPermissions: { profile_id: string; menu_key: PermissionKey; allowed: boolean }[];
  siteAssignments: { profile_id: string; site_id: string }[];
  /** branches (regional site groups) + which branches each admin may access */
  branches: Branch[];
  branchAssignments: { profile_id: string; branch_id: string }[];
  siteTransfers: SiteTransfer[];
  counters: { uniform_id: number; token_number: number };
  // trade & salary system
  trades: Trade[];
  tradeRates: DemoTradeRate[];
  salaryAssignments: DemoSalaryAssignment[];
  employeeTradeRates: DemoEmployeeTradeRate[];
  payrollPeriods: DemoPayrollPeriod[];
  payrollEmployees: DemoPayrollEmployee[];
  payrollSites: DemoPayrollSite[];
  payrollLines: DemoPayrollLine[];
  payrollTimeCards: DemoPayrollTimeCard[];
  payrollAudit: DemoAuditEntry[];
  tradeRateAudit: DemoAuditEntry[];
  // advance ledger (Advance Book page — mirrors the advance_record table)
  advanceRecords: DemoAdvanceRecord[];
  // medicine registry (mirrors the medicine / medicine_record tables):
  // the dispensary stock + every dispense record
  medicines: DemoMedicine[];
  medicineRecords: DemoMedicineRecord[];
  // legal / documentation sheets (mirrors the legal_document table): one
  // row per employee visa file, grouped into per-company "sheets"
  legalDocuments: DemoLegalDocument[];
  // ICP Expiry Tracking (mirrors the 20261218 icp_* tables): the editable
  // spreadsheet + import audit + appointment/change history + the hourly
  // notification idempotency log
  icpRecords: DemoIcpRecord[];
  icpImportBatches: DemoIcpImportBatch[];
  icpAppointments: DemoIcpAppointment[];
  icpHistory: DemoIcpHistoryEntry[];
  icpNotificationLogs: DemoIcpNotificationLog[];
  // NOC — No Objection Certificates (mirrors the noc_* tables): master
  // templates + frozen versions + per-company branding assets + the NOC
  // records (employee snapshots nested) + generated-document metadata
  nocTemplates: NocTemplate[];
  nocTemplateVersions: NocTemplateVersion[];
  nocAssets: NocCompanyAsset[];
  nocRecords: NocRecord[];
  nocDocuments: NocDocumentMeta[];
  // uniform materials — the stock catalog the Uniform Registry issues from
  // (mirrors the uniform_material table, 20261127b)
  uniformMaterials: DemoUniformMaterial[];
  // manpower companies (own table — the Add Employee company dropdown)
  companies: Company[];
  // payroll card types (own table — Lulu Card, C3 Card, …)
  cardTypes: CardType[];
  // employee sticky notes (Payroll page — quick reference comments)
  employeeNotes: DemoEmployeeNote[];
  // one-time shareable digital attendance sheets (per-site links)
  shareLinks: DemoAttendanceShareLink[];
  // effective absent-deduction rule (Trade Management → Deductions tab —
  // mirrors the deduction_settings Postgres singleton, see 20261111c)
  deductionSettings: DeductionSettings;
  // org-wide site settings (Site Settings page — mirrors the site_settings
  // Postgres singleton, see 20261114). Unlike the public SiteSettings shape
  // this keeps the RAW ai_api_key (demo data never leaves the browser).
  siteSettings: DemoSiteSettings;
}

/** Demo-only site settings row — the public masked-key field is replaced by
 *  the RAW ai_api_key (demo data never leaves the browser). */
export interface DemoSiteSettings extends Omit<SiteSettings, 'ai_api_key_masked'> {
  ai_api_key: string;
}

/** Raw employee-note row (author name resolved at read time from profiles) */
export interface DemoEmployeeNote {
  id: string;
  employee_id: string;
  note: string;
  created_by: string | null;
  created_at: string;
}

/** One-time shareable digital attendance sheet (mirrors the
 *  attendance_share_link Postgres table — see the 20261108 migration). */
export interface DemoAttendanceShareLink {
  id: string;
  token: string;
  site_id: string | null;
  site_name: string;
  month_key: string; // YYYY-MM
  created_by: string | null;
  created_at: string;
  status: 'active' | 'submitted';
  submitted_at: string | null;
  submitted_by: string | null;
  submit_count: number;
  edit_granted_at: string | null;
  edit_granted_by: string | null;
  sheet_data: SharedSheetSnapshot | null;
}

// ---------------------------------------------------------------------------
// Date helpers (local-time, YYYY-MM-DD strings)
// ---------------------------------------------------------------------------

export const uid = (): string =>
  (globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`);

export const toYMD = (d: Date): string => {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
};

export const fromYMD = (s: string): Date => {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(y, m - 1, d);
};

/** yyyy-mm-dd exactly `n` days from TODAY (camp rent seed dates). */
export const ymdPlusDays = (n: number): string => {
  const d = new Date();
  d.setDate(d.getDate() + n);
  return toYMD(d);
};

export const addDaysStr = (s: string, n: number): string => {
  const d = fromYMD(s);
  d.setDate(d.getDate() + n);
  return toYMD(d);
};

export const isFridayStr = (s: string): boolean => fromYMD(s).getDay() === 5;

export const daysInMonth = (year: number, month1: number): number => new Date(year, month1, 0).getDate();

export const nowISO = (): string => new Date().toISOString();

// Deterministic pseudo-random for stable seeding
const seededRand = (a: number, b: number): number => {
  let h = (a * 374761393 + b * 668265263) | 0;
  h = (h ^ (h >>> 13)) * 1274126177;
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
};

// ---------------------------------------------------------------------------
// Seed data
// ---------------------------------------------------------------------------

function seedDB(): DemoDB {
  const db: DemoDB = {
    version: 17,
    profiles: [],
    sites: [],
    camps: [],
    employees: [],
    attendance: [],
    notifications: [],
    warnings: [],
    fines: [],
    terminationLetters: [],
    leaveRequests: [],
    cancellationRequests: [],
    uniforms: [],
    menuPermissions: [],
    siteAssignments: [],
    branches: [],
    branchAssignments: [],
    siteTransfers: [],
    counters: { uniform_id: 0, token_number: 0 },
    trades: [],
    tradeRates: [],
    salaryAssignments: [],
    employeeTradeRates: [],
    payrollPeriods: [],
    payrollEmployees: [],
    payrollSites: [],
    payrollLines: [],
    payrollTimeCards: [],
    payrollAudit: [],
    tradeRateAudit: [],
    advanceRecords: [],
    medicines: defaultMedicines(),
    medicineRecords: [],
    legalDocuments: [],
    icpRecords: [],
    icpImportBatches: [],
    icpAppointments: [],
    icpHistory: [],
    icpNotificationLogs: [],
    nocTemplates: [],
    nocTemplateVersions: [],
    nocAssets: [],
    nocRecords: [],
    nocDocuments: [],
    uniformMaterials: defaultUniformMaterials(),
    companies: [],
    cardTypes: [],
    employeeNotes: [],
    shareLinks: [],
    deductionSettings: {
      absent_free_days: ABSENT_DEDUCTION_FREE_DAYS,
      absent_deduction_amount: ABSENT_DEDUCTION_RATE,
      updated_at: null,
      updated_by_name: null,
    },
    siteSettings: {
      project_name: DEFAULT_SITE_SETTINGS.project_name,
      company_name: DEFAULT_SITE_SETTINGS.company_name,
      logo_url: null,
      theme: DEFAULT_SITE_SETTINGS.theme,
      accent: DEFAULT_SITE_SETTINGS.accent,
      ai_enabled: false,
      ai_base_url: DEFAULT_SITE_SETTINGS.ai_base_url,
      ai_model: DEFAULT_SITE_SETTINGS.ai_model,
      ai_api_key: '',
      uniform_renewal_months: DEFAULT_SITE_SETTINGS.uniform_renewal_months,
      notif_icp_expiry_enabled: true,
      notif_camp_rent_enabled: true,
      salary_qualification_hours: DEFAULT_SITE_SETTINGS.salary_qualification_hours,
      salary_qualification_months: DEFAULT_SITE_SETTINGS.salary_qualification_months,
      updated_at: null,
      updated_by_name: null,
    },
  };

  // ---- profiles -----------------------------------------------------------
  db.profiles = [
    { id: uid(), email: 'super@pulse.app', name: 'Amira Sultan', password: 'demo1234', role: 'super_admin', theme: 'dark', accent: 'violet', created_at: nowISO() },
    { id: uid(), email: 'admin@pulse.app', name: 'Ravi Kumar', password: 'demo1234', role: 'admin', theme: 'dark', accent: 'emerald', created_at: nowISO() },
    { id: uid(), email: 'sara@pulse.app', name: 'Sara Menon', password: 'demo1234', role: 'admin', theme: 'light', accent: 'amber', created_at: nowISO() },
  ];
  const [superP, raviP] = db.profiles;
  const saraP = db.profiles[2];
  db.menuPermissions = [
    { profile_id: raviP.id, menu_key: 'employees' as MenuKey, allowed: true },
    { profile_id: raviP.id, menu_key: 'attendance' as MenuKey, allowed: true },
    // Working Hours used to piggyback on the Employees grant — keep that
    // access in the demo seed now that it is its own toggleable menu.
    { profile_id: raviP.id, menu_key: 'working_hours' as MenuKey, allowed: true },
    // Branches + Sites so the demo shows branch-scoped site access for a
    // normal admin (Ravi → Northern Emirates Branch only)
    { profile_id: raviP.id, menu_key: 'branches' as MenuKey, allowed: true },
    { profile_id: raviP.id, menu_key: 'sites' as MenuKey, allowed: true },
  ];

  // ---- branches (regional site groups) --------------------------------------
  const mkBranch = (name: string, location: string, notes: string | null = null, active = true): Branch =>
    ({ id: uid(), name, location, notes, is_active: active, created_at: nowISO() });
  const northEmirates = mkBranch('Northern Emirates Branch', 'Umm Al Quwain · Ras Al Khaimah · Fujairah', 'Covers the northern emirates projects');
  const dubaiCentral = mkBranch('Dubai Central Branch', 'Dubai · Jebel Ali', null);
  const sharjahBranch = mkBranch('Sharjah Branch', 'Sharjah Industrial Area', null, false);
  db.branches = [northEmirates, dubaiCentral, sharjahBranch];

  // ---- sites ---------------------------------------------------------------
  const mkSite = (
    name: string, client: string, project: string, supervisor: string | null = null,
    active = true, branchId: string | null = null,
    startedMonthsAgo = 0,
  ): Site =>
    ({
      id: uid(), name, client_name: client, project_name: project, supervisor,
      branch_id: branchId, is_active: active,
      // sites started in the past → the Timesheets page shows a real month
      // history from the very first month of the site
      created_at: startedMonthsAgo > 0
        ? new Date(Date.now() - startedMonthsAgo * 31 * 24 * 3600 * 1000).toISOString()
        : nowISO(),
    });
  const npc = mkSite('NPC – Umm Al Quwain', 'NPC', 'Warehouse Expansion', 'Ibrahim Khalil', true, northEmirates.id, 10);
  const redCoast = mkSite('Red Coast Compound', 'Red Coast Dev.', 'Villa Cluster B', 'Deepak Nair', true, dubaiCentral.id, 5);
  const marina = mkSite('Marina Heights Tower', 'Marina Holdings', 'Facade Works', 'Carlos Reyes', true, dubaiCentral.id, 3);
  const depot = mkSite('Old Depot Project', 'NPC', 'Depot Refit', 'Deepak Nair', false, northEmirates.id);
  const oasis = mkSite('Oasis Mall Fitout', 'Oasis Group', 'Interior Fitout', null, true, null);
  db.sites = [npc, redCoast, marina, depot, oasis];

  // manpower companies (own table — feeds the Add Employee company dropdown;
  // each company also owns one Legal / Documentation "sheet"). ASM Contracting
  // LLC leads: it issues the reference-letter NOC with the built-in letterhead.
  const asm: Company = { id: uid(), name: 'ASM Contracting LLC', created_at: nowISO() };
  const arabianShield: Company = { id: uid(), name: 'Arabian Shield Manpower', created_at: nowISO() };
  const gulfContracting: Company = { id: uid(), name: 'Gulf Contracting LLC', created_at: nowISO() };
  const emiratesFacilities: Company = { id: uid(), name: 'Emirates Facilities Services', created_at: nowISO() };
  db.companies = [asm, arabianShield, gulfContracting, emiratesFacilities];

  // payroll card types (own table — feeds the Document Details card type
  // dropdown + the Payroll / Employees payment-method filters)
  const luluCard: CardType = { id: uid(), name: 'Lulu Card', created_at: nowISO() };
  const c3Card: CardType = { id: uid(), name: 'C3 Card', created_at: nowISO() };
  db.cardTypes = [luluCard, c3Card];

  // site assignments — the two normal admins can only mark their assigned sites
  db.siteAssignments = [
    { profile_id: raviP.id, site_id: npc.id },
    { profile_id: raviP.id, site_id: redCoast.id },
    { profile_id: saraP.id, site_id: marina.id },
  ];

  // branch access — Ravi manages the Northern Emirates branch only; Sara
  // manages Dubai Central (super admins always see every branch)
  db.branchAssignments = [
    { profile_id: raviP.id, branch_id: northEmirates.id },
    { profile_id: saraP.id, branch_id: dubaiCentral.id },
  ];

  // ---- camps (accommodation) ----------------------------------------------
  // rent_due_date seeds: ymdPlusDays(n) — Al Nahda is 2 days out (RED chip +
  // popup), Sonapur 6 days out (ORANGE chip + popup), Muweilah comfortably
  // green, the closed camp has none. The rent popup demo's both colours at
  // once and "Mark rent paid" rolls a date exactly one month on.
  const mkCamp = (
    name: string, location: string, capacity: number,
    notes: string | null = null, active = true, rentDueDate: string | null = null,
  ): Camp => ({
    id: uid(), name, location, capacity, notes,
    rent_due_date: rentDueDate, is_active: active, created_at: nowISO(),
  });
  const alNahda = mkCamp('Al Nahda Camp', 'Al Nahda 2, Dubai', 60, null, true, ymdPlusDays(2));
  const sonapur = mkCamp('Sonapur Labour Camp', 'Sonapur, Umm Al Quwain', 120, 'Central kitchen + clinic on site', true, ymdPlusDays(6));
  const muweilah = mkCamp('Muweilah Workers Village', 'Muweilah, Sharjah', 45, null, true, ymdPlusDays(24));
  const closed = mkCamp('Old Jebel Ali Camp', 'Jebel Ali, Dubai', 30, 'Closed for renovation', false);
  db.camps = [alNahda, sonapur, muweilah, closed];

  // ---- trades & salary rates ----------------------------------------------
  // One trade per demo position. Rates are effective-dated from 2026-01-01 so
  // the whole seeded attendance history is rated; the 3×2 grid per trade is
  // salary role (standard / team_leader / supervisor) × experience tier
  // (below_threshold / qualified).
  const TRADE_BASE: Record<string, [number, number]> = {
    // position → [below-threshold standard rate, qualified standard rate]
    Electrician: [8, 10],
    Plumber: [7.5, 9.5],
    'AC Technician': [8, 10],
    Welder: [9, 11],
    Foreman: [10, 12],
    Mason: [7, 9],
    Painter: [6.5, 8],
    'Site Supervisor': [11, 13],
    Carpenter: [7.5, 9.5],
    'Steel Fixer': [8, 10],
    'Security Guard': [5, 6.5],
    Helper: [5, 6.5],
    Cleaner: [4.5, 6],
    'General Helper': [5, 6.5],
    'Store Keeper': [6, 8],
  };
  const mkTrade = (name: string, description: string): Trade => ({
    id: uid(), name, branch_id: null, description, is_active: true,
    created_at: nowISO(), updated_at: nowISO(),
  });
  const ROLES: SalaryRole[] = ['standard', 'team_leader', 'supervisor'];
  const TIERS: ExperienceTier[] = ['below_threshold', 'qualified'];
  Object.entries(TRADE_BASE).forEach(([name, [below, qualified]]) => {
    const t = mkTrade(name, `${name} trade`);
    db.trades.push(t);
    ROLES.forEach((role, ri) => {
      TIERS.forEach((tier) => {
        const base = tier === 'below_threshold' ? below : qualified;
        db.tradeRates.push({
          id: uid(), trade_id: t.id, salary_role: role, experience_tier: tier,
          hourly_rate: Math.round((base + ri) * 100) / 100,
          effective_from: '2026-01-01', effective_to: null,
          created_by: superP.id, created_at: nowISO(),
        });
      });
    });
  });

  // ---- employees -------------------------------------------------------------
  const year = new Date().getFullYear();
  // Home-country addresses as per passport / official documents
  const HOME_ADDRESS: Record<string, string> = {
    India: 'House 14, Gandhi Nagar, Kochi, Kerala, India',
    Pakistan: 'St. 7, Block C, Gulshan-e-Iqbal, Karachi, Pakistan',
    Bangladesh: 'Village Badda, Post Badda, Dhaka, Bangladesh',
    Nepal: 'Ward 5, Mahendranagar, Kanchanpur, Nepal',
    Philippines: 'Blk 12 Lot 4, Quezon City, Metro Manila, Philippines',
    Egypt: '12 El-Tahrir St., Nasr City, Cairo, Egypt',
    'Sri Lanka': 'No. 24, Kandy Road, Katugastota, Sri Lanka',
    Kenya: 'Plot 89, Eastleigh, Nairobi, Kenya',
    Sudan: 'House 22, Al-Amaraat, Khartoum, Sudan',
  };
  const mkEmp = (
    n: number, fullName: string, nationality: string, position: string,
    site: Site | null, leaderSite: Site | null, extra: Partial<Employee> = {},
  ): Employee => ({
    id: uid(),
    full_name: fullName,
    employee_code: `PUL-${year}-${String(n).padStart(3, '0')}`,
    nationality,
    date_of_birth: `199${(n % 9) + 1}-0${(n % 8) + 1}-1${n % 9}`,
    phone: `+966 5${n}${n} ${n}0 ${n}0${n}`,
    email: null,
    address: HOME_ADDRESS[nationality] ?? 'Home address as per passport',
    emergency_contact: `+966 5${(n % 5) + 5}1 23${n} 45${n % 7}`,
    position,
    join_date: `${year - 1}-0${(n % 9) + 1}-15`,
    company_name: 'Arabian Shield Manpower',
    passport_number: `P${n}54321${n}`,
    passport_status: n === 3 ? 'Expired' : 'Valid',
    id_number: `UAE-IQ-${year}${String(n).padStart(4, '0')}`,
    id_status: n === 7 ? 'Expired' : 'Valid',
    current_site_id: site?.id ?? null,
    camp_id: null,
    camp_block: null,
    camp_room: null,
    rating: [5, 4.8, 4.5, 4.2, 5, 4.7, 4.1, 3.5, 4.9, 4.6, 4.4, 4.8, 4.5, 4.7, 4.2][n - 1] ?? 4.5,
    status: 'active',
    photo: null,
    payment_type: null,
    card_type_id: null,
    is_team_leader: leaderSite !== null,
    team_leader_site_id: leaderSite?.id ?? null,
    is_site_supervisor: false,
    supervisor_site_id: null,
    // historical hours from before PULSE tracking (Working Hours module)
    opening_hours: 0,
    trade_id: null,
    salary_role: 'standard',
    created_at: nowISO(),
    updated_at: nowISO(),
    ...extra,
  });

  db.employees = [
    mkEmp(1, 'Rajesh Kumar', 'India', 'Electrician', npc, npc, { opening_hours: 2400 }),
    mkEmp(2, 'Muhammad Iqbal', 'Pakistan', 'Plumber', npc, null, { opening_hours: 1860.5 }),
    mkEmp(3, 'Arun Nair', 'India', 'AC Technician', npc, null, { opening_hours: 920 }),
    mkEmp(4, 'Kamal Hussain', 'Bangladesh', 'Welder', npc, null),
    mkEmp(5, 'Suresh Patel', 'India', 'Foreman', redCoast, redCoast, { opening_hours: 3120 }),
    mkEmp(6, 'Dilip Shrestha', 'Nepal', 'Mason', redCoast, null),
    mkEmp(7, 'Joseph Santos', 'Philippines', 'Painter', redCoast, null),
    mkEmp(8, 'Ahmed Hassan', 'Egypt', 'Site Supervisor', redCoast, null, { opening_hours: 450, is_site_supervisor: true, supervisor_site_id: redCoast.id }),
    mkEmp(9, 'Rahim Uddin', 'Bangladesh', 'Carpenter', marina, marina),
    mkEmp(10, 'Sandeep Singh', 'India', 'Steel Fixer', marina, null),
    mkEmp(11, 'John Mwangi', 'Kenya', 'Security Guard', marina, marina),
    mkEmp(12, 'Tharindu Perera', 'Sri Lanka', 'Helper', marina, null),
    mkEmp(13, 'Ibrahim Toure', 'Sudan', 'Cleaner', null, null),
    mkEmp(14, 'Ramesh Yadav', 'India', 'General Helper', null, null),
    mkEmp(15, 'Omar Farooq', 'Pakistan', 'Store Keeper', marina, null, { status: 'pending_deletion' as Employee['status'] }),
  ];
  // assign camps (one employee → exactly one camp; two workers left unassigned)
  // with a block & room number where they stay
  const inCamp = (camp: Camp, names: string[], block: string, rooms: string[]): void => {
    names.forEach((nm, i) => {
      const e = db.employees.find((x) => x.full_name === nm);
      if (e) {
        e.camp_id = camp.id;
        e.camp_block = block;
        e.camp_room = rooms[i % rooms.length];
      }
    });
  };

  // map every employee to their trade + salary role and record the FIRST
  // salary assignment from the join date (mirrors create_employee RPC)
  db.employees.forEach((e) => {
    const trade = db.trades.find((t) => t.name === e.position);
    if (!trade) return;
    e.trade_id = trade.id;
    e.salary_role = e.position === 'Site Supervisor'
      ? 'supervisor'
      : e.is_team_leader ? 'team_leader' : 'standard';
    db.salaryAssignments.push({
      id: uid(),
      employee_id: e.id,
      trade_id: trade.id,
      salary_role: e.salary_role,
      effective_from: e.join_date ?? toYMD(new Date()),
      effective_to: null,
      created_by: superP.id,
      created_at: nowISO(),
    });
  });

  // ---- CUSTOM RATES (20270104) -------------------------------------------
  // Two seeded overrides so the Custom Rates tab and the teal Salary Sheet
  // markers are immediately visible in demo mode. Rajesh (Electrician,
  // opening 2,400 h → qualified tier, team-leader grid rate 11 AED) gets a
  // negotiated 13 AED; Kamal (Welder, below threshold, 9 AED grid) gets 10.5.
  const customSeed: [string, string, number][] = [
    ['Rajesh Kumar', 'Electrician', 13],
    ['Kamal Hussain', 'Welder', 10.5],
  ];
  customSeed.forEach(([empName, tradeName, rate]) => {
    const emp = db.employees.find((x) => x.full_name === empName);
    const trade = db.trades.find((t) => t.name === tradeName);
    if (!emp || !trade) return;
    db.employeeTradeRates.push({
      id: uid(),
      employee_id: emp.id,
      trade_id: trade.id,
      hourly_rate: rate,
      effective_from: `${new Date().getFullYear()}-01-01`,
      effective_to: null,
      created_by: superP.id,
      created_at: nowISO(),
    });
  });
  inCamp(sonapur, ['Muhammad Iqbal', 'Kamal Hussain', 'Rahim Uddin', 'Sandeep Singh', 'Tharindu Perera', 'Ibrahim Toure'], 'B', ['204', '205', '206', '207', '208', '209']);
  inCamp(alNahda, ['Arun Nair', 'Joseph Santos', 'Ahmed Hassan', 'John Mwangi'], 'A', ['101', '102', '103', '104']);
  inCamp(muweilah, ['Suresh Patel', 'Dilip Shrestha', 'Ramesh Yadav', 'Omar Farooq'], 'C', ['12', '14', '16', '18']);
  const emp = (name: string): Employee => db.employees.find((e) => e.full_name === name)!;

  // ---- payment methods (cash / card mix for the Payroll column & filter) ---
  const setPay = (name: string, type: 'cash' | 'card', card: CardType | null = null): void => {
    const e = emp(name);
    if (e) { e.payment_type = type; e.card_type_id = type === 'card' ? card?.id ?? null : null; }
  };
  setPay('Rajesh Kumar', 'card', luluCard);
  setPay('Muhammad Iqbal', 'card', c3Card);
  setPay('Arun Nair', 'cash');
  setPay('Kamal Hussain', 'card', luluCard);
  setPay('Suresh Patel', 'cash');
  setPay('Dilip Shrestha', 'card', c3Card);
  setPay('Joseph Santos', 'cash');
  setPay('Ahmed Hassan', 'card', luluCard);
  setPay('Rahim Uddin', 'cash');
  setPay('Sandeep Singh', 'card', luluCard);
  setPay('John Mwangi', 'cash');
  // Tharindu Perera + Ramesh Yadav stay unset (Not set filter demo)
  setPay('Ibrahim Toure', 'cash');
  setPay('Omar Farooq', 'card', c3Card);

  // ---- employee sticky notes (Payroll page quick-reference demo) ----------
  const mkNote = (name: string, note: string, hoursAgo: number): DemoEmployeeNote => ({
    id: uid(),
    employee_id: emp(name).id,
    note,
    created_by: superP.id,
    created_at: new Date(Date.now() - hoursAgo * 3600000).toISOString(),
  });
  db.employeeNotes = [
    mkNote('Rajesh Kumar', 'Prefers his salary advance on the 20th — coordinate with the site supervisor first.', 30),
    mkNote('Rajesh Kumar', 'Lulu Card renewed until Dec 2026.', 6),
    mkNote('Muhammad Iqbal', 'Send salary screenshots to his brother on WhatsApp after every payout.', 54),
    mkNote('Sandeep Singh', 'Strong candidate for team leader once a slot opens at Marina Heights.', 100),
  ];

  // ---- site transfer (historical attribution demo) ---------------------------
  // Kamal Hussain (Welder) moved NPC Tower → Marina Bay 12 days ago: his
  // Salary Sheet shows him at BOTH sites — hours before the move at NPC Tower,
  // hours after it at Marina Bay (moved-out employees stay on the site list
  // with the hours worked there).
  const kamal = emp('Kamal Hussain');
  kamal.current_site_id = marina.id;
  db.siteTransfers.push({
    id: uid(),
    employee_id: kamal.id,
    from_site_id: npc.id,
    to_site_id: marina.id,
    effective_date: addDaysStr(toYMD(new Date()), -12),
    created_at: nowISO(),
  });

  // ---- attendance (last 6 months incl. current, up to today) ----------------
  // Excel-style: each worked day carries custom hours; 'A' marks an absence.
  const today = new Date();
  const absent3 = [addDaysStr(toYMD(today), -3), addDaysStr(toYMD(today), -2), addDaysStr(toYMD(today), -1)];
  for (let back = 5; back >= 0; back--) {
    const d = new Date(today.getFullYear(), today.getMonth() - back, 1);
    const y = d.getFullYear();
    const m = d.getMonth();
    const last = back === 0 ? today.getDate() : daysInMonth(y, m + 1);
    for (let day = 1; day <= last; day++) {
      const dateStr = toYMD(new Date(y, m, day));
      for (let i = 0; i < db.employees.length; i++) {
        const e = db.employees[i];
        let status: Attendance['status'];
        let hours: number | null = null;
        if (!e.current_site_id) status = 'not_marked';
        else if (e.full_name === 'Kamal Hussain' && back === 0 && absent3.includes(dateStr)) status = 'absent';
        else {
          const r = seededRand(i, day + m * 31 + back * 377);
          if (r < 0.05) status = 'absent';
          else {
            status = 'present';
            // custom hours per day: mostly 8, sometimes shorter days or overtime
            const hr = seededRand(i + 50, day);
            hours = hr < 0.12 ? 4 : hr < 0.5 ? 8 : hr < 0.85 ? 9 : 10 + (hr > 0.93 ? 2 : 0);
          }
        }
        db.attendance.push({
          id: uid(), employee_id: e.id, date: dateStr, status, hours, note: null,
          is_hidden: false, created_at: nowISO(),
        });
      }
    }
  }

  // ---- leave requests ---------------------------------------------------------
  const inDays = (n: number): string => addDaysStr(toYMD(today), n);
  db.leaveRequests = [
    {
      id: uid(), employee_id: emp('Rajesh Kumar').id, leave_type: 'annual', other_type_text: null,
      start_date: inDays(7), end_date: inDays(11), total_days: 5,
      reason: 'Family wedding in Kerala, travel already booked.', status: 'pending',
      created_by: raviP.id, reviewed_by: null, reviewed_at: null, is_hidden: false,
      created_at: new Date(Date.now() - 86400000).toISOString(),
    },
    {
      id: uid(), employee_id: emp('Arun Nair').id, leave_type: 'sick', other_type_text: null,
      start_date: inDays(-8), end_date: inDays(-7), total_days: 2,
      reason: 'High fever, medical certificate attached.', status: 'approved',
      created_by: superP.id, reviewed_by: superP.id, reviewed_at: new Date(Date.now() - 5 * 86400000).toISOString(),
      is_hidden: false, created_at: new Date(Date.now() - 9 * 86400000).toISOString(),
    },
    {
      id: uid(), employee_id: emp('Dilip Shrestha').id, leave_type: 'casual', other_type_text: null,
      start_date: inDays(-3), end_date: inDays(-3), total_days: 1,
      reason: 'Embassy document renewal appointment.', status: 'rejected',
      created_by: raviP.id, reviewed_by: superP.id, reviewed_at: new Date(Date.now() - 2 * 86400000).toISOString(),
      is_hidden: false, created_at: new Date(Date.now() - 4 * 86400000).toISOString(),
    },
  ];

  // ---- cancellation requests ------------------------------------------------------
  db.cancellationRequests = [
    {
      id: uid(), employee_id: emp('Omar Farooq').id, reason: 'Project headcount reduction requested by client.',
      status: 'pending', requested_by: raviP.id, reviewed_by: null, reviewed_at: null,
      is_hidden: false, created_at: new Date(Date.now() - 3 * 86400000).toISOString(),
    },
  ];

  // ---- cancelled employee (archived-workforce showcase) ----------------------------
  // Ahmed Hassan was demobilized at the end of the Red Coast Tower snagging
  // phase: an APPROVED cancellation request (raised by Ravi Kumar, reviewed by
  // Amira Sultan) cancelled him 10 days ago — status 'cancelled', site cleared,
  // a site-transfer log keeps his past hours attributed to Red Coast Tower,
  // and every record (attendance, salary, uniforms…) stays readable in the
  // Cancelled filter. This also gives Pebby a real cancellation date to answer
  // "when was Hassan cancelled?" (reviewed_at of the approved request).
  const hassan = emp('Ahmed Hassan');
  hassan.status = 'cancelled';
  hassan.current_site_id = null;
  db.cancellationRequests.unshift({
    id: uid(), employee_id: hassan.id,
    reason: 'Project demobilization — end of snagging phase, visa cancellation required.',
    status: 'approved',
    requested_by: raviP.id, reviewed_by: superP.id,
    reviewed_at: new Date(Date.now() - 10 * 86400000).toISOString(),
    is_hidden: false,
    created_at: new Date(Date.now() - 12 * 86400000).toISOString(),
  });
  db.siteTransfers.push({
    id: uid(), employee_id: hassan.id,
    from_site_id: redCoast.id, to_site_id: null,
    effective_date: addDaysStr(toYMD(today), -10),
    created_at: new Date(Date.now() - 10 * 86400000).toISOString(),
  });

  // ---- advance ledger (Advance Book showcase) ---------------------------------------
  // A small ledger: one OVERDUE advance (the cut month already passed without
  // the salary being paid), one due next month, and one born from a time-card
  // carryover — gives the Advance Book page and Pebby's advance_book queries
  // real rows to work with.
  const mkAdv = (
    name: string, amount: number, givenDaysAgo: number,
    cut: { y: number; m: number }, note: string | null, fromTimeCard = false,
  ): void => {
    const e = emp(name);
    db.advanceRecords.push({
      id: uid(), employee_id: e.id, amount,
      given_date: addDaysStr(toYMD(today), -givenDaysAgo),
      cut_year: cut.y, cut_month: cut.m,
      applied_amount: 0, note,
      source_period_id: fromTimeCard ? uid() : null,
      created_by: superP.id,
      created_at: new Date(Date.now() - givenDaysAgo * 86400000).toISOString(),
      updated_at: new Date(Date.now() - givenDaysAgo * 86400000).toISOString(),
    });
  };
  const prevM = new Date(today.getFullYear(), today.getMonth() - 1, 1);
  const nextM = new Date(today.getFullYear(), today.getMonth() + 1, 1);
  mkAdv('Rajesh Kumar', 800, 40, { y: prevM.getFullYear(), m: prevM.getMonth() + 1 }, 'Family emergency — flight tickets');
  mkAdv('Suresh Patel', 1500, 25, { y: nextM.getFullYear(), m: nextM.getMonth() + 1 }, 'School fees advance');
  mkAdv('John Mwangi', 640, 12, { y: today.getFullYear(), m: today.getMonth() + 1 }, 'Time-card carryover (Marina Bay weekend work)', true);

  // ---- warnings + fines -----------------------------------------------------------
  db.warnings = [
    {
      id: uid(), employee_id: emp('Kamal Hussain').id,
      reason: `Auto-generated: 3 consecutive absences detected (${absent3.join(', ')})`,
      is_auto_generated: true, absent_dates: absent3, created_by: superP.id, is_hidden: false,
      created_at: new Date().toISOString(),
    },
    {
      id: uid(), employee_id: emp('Joseph Santos').id,
      reason: 'Negligence in safety procedures — worked without harness.',
      is_auto_generated: false, absent_dates: null, created_by: superP.id, is_hidden: false,
      created_at: new Date(Date.now() - 12 * 86400000).toISOString(),
    },
  ];
  db.fines = [
    {
      id: uid(), employee_id: emp('Sandeep Singh').id,
      reason: 'Damage to company equipment (bending machine).',
      amount: 150, created_by: superP.id, is_hidden: false,
      created_at: new Date(Date.now() - 6 * 86400000).toISOString(),
    },
  ];

  // ---- uniform registry --------------------------------------------------------------
  const monthsAgo = (n: number): string => {
    const d = new Date();
    d.setMonth(d.getMonth() - n);
    d.setHours(9, 30, 0, 0);
    return d.toISOString();
  };
  const mkUniform = (
    n: number, e: Employee, docType: 'id' | 'passport', docNum: string,
    items: Record<string, boolean>, createdISO: string,
    extra: Partial<UniformEntry> = {},
  ): UniformEntry => {
    const siteName = e.current_site_id ? db.sites.find((s) => s.id === e.current_site_id)!.name : null;
    const leaderName = e.is_team_leader
      ? e.full_name
      : (db.employees.find((x) => x.is_team_leader && x.team_leader_site_id === e.current_site_id)?.full_name ?? null);
    return {
      id: uid(), uniform_id: n, token_number: n, employee_id: e.id, employee_name: e.full_name,
      document_type: docType, document_number: docNum, items,
      line_items: [],
      site_name: siteName, team_leader_name: leaderName,
      is_renewal: false, previous_token_id: null, is_deleted: false, is_hidden: false,
      created_at: createdISO,
      renewal_date: new Date(new Date(createdISO).getTime() + 182.5 * 86400000).toISOString(),
      ...extra,
    };
  };
  const fullItems = { uniform: true, shoes: true, helmet: true, bottle: true, safetyJacket: true, mattress: false, pillow: false };
  const basicItems = { uniform: true, shoes: true, helmet: true, bottle: false, safetyJacket: true, mattress: true, pillow: true };

  db.uniforms = [
    mkUniform(1, emp('Rajesh Kumar'), 'passport', 'P1543211', fullItems, monthsAgo(7)),
    mkUniform(2, emp('Arun Nair'), 'passport', 'P3543213', basicItems, monthsAgo(13), { is_deleted: true }),
    mkUniform(3, emp('Muhammad Iqbal'), 'id', 'UAE-IQ-20260002', fullItems, monthsAgo(5)),
    mkUniform(4, emp('Suresh Patel'), 'passport', 'P5543215', fullItems, monthsAgo(2)),
    mkUniform(5, emp('Rahim Uddin'), 'id', 'UAE-IQ-20260009', basicItems, monthsAgo(0)),
    mkUniform(6, emp('Joseph Santos'), 'id', 'UAE-IQ-20260007', fullItems, monthsAgo(4)),
    mkUniform(7, emp('Arun Nair'), 'passport', 'P3543213', fullItems, monthsAgo(7), { is_renewal: true, previous_token_id: 2 }),
  ];
  db.counters = { uniform_id: 7, token_number: 7 };

  // ---- notifications (for the super admin) ------------------------------------------
  const notif = (title: string, message: string, type: Notification['type'], hrs: number, read = false): Notification => ({
    id: uid(), profile_id: superP.id, title, message, type, read, is_hidden: false,
    created_at: new Date(Date.now() - hrs * 3600000).toISOString(),
  });
  db.notifications = [
    notif('Auto-Generated Warning', `Kamal Hussain (PUL-${year}-004) was absent 3+ consecutive days`, 'warning', 2),
    notif('New Cancellation Request', `Omar Farooq (PUL-${year}-015) is pending deletion approval — Project headcount reduction`, 'request', 72),
    notif('New Leave Request', `Rajesh Kumar (PUL-${year}-001) requested annual leave for 5 day(s)`, 'request', 26),
    notif('New Fine Issued', `Sandeep Singh (PUL-${year}-010) was fined SAR 150: Damage to company equipment`, 'fine', 144),
    notif('New Warning Issued', `Joseph Santos (PUL-${year}-007) received a warning: Negligence in safety procedures`, 'warning', 288, true),
    {
      ...notif('Leave Request Rejected', 'The leave request (casual, 1 day(s)) has been rejected.', 'request', 48),
      profile_id: raviP.id,
    },
  ];

  // ---- last month's salary sheet (paid vs pending showcase) --------------------
  // Generate the PREVIOUS month's payroll draft — settlement rows computed from
  // the seeded attendance + trade rates, the due advance (Rajesh's AED 800,
  // cut this month) folded into the Advance column — and mark a few employees
  // PAID. This gives the Salary Sheet / Payroll pages and Pebby's "what was
  // paid vs pending last month" answers a real period from the moment the
  // demo boots (Rajesh stays UNPAID so his advance remains the overdue case).
  const prevPeriod = refreshPayrollPeriod(
    db, prevM.getFullYear(), prevM.getMonth() + 1, superP.id, uid,
  );
  ['Muhammad Iqbal', 'Arun Nair', 'Joseph Santos'].forEach((nm) => {
    const e = emp(nm);
    const pe = db.payrollEmployees.find(
      (x) => x.payroll_period_id === prevPeriod.id && x.employee_id === e?.id,
    );
    if (pe && pe.payment_status === 'unpaid') {
      pe.payment_status = 'paid';
      pe.paid_at = new Date(Date.now() - 2 * 86400000).toISOString();
      pe.paid_by = superP.id;
    }
  });

  // ---- legal / documentation sheets (per-company visa showcase) -------------
  // ONE SHEET PER COMPANY (like the tabs of an Excel workbook): Arabian Shield
  // Manpower carries the files of two directory employees, Gulf Contracting
  // LLC shows an in-process and a rejected NEW JOINER (not on the directory
  // yet — free text), and Emirates Facilities Services has a completed file
  // whose Emirates ID expires within a month (amber "expiring soon" stat).
  const dOff = (n: number): string => addDaysStr(toYMD(today), n);
  const mkLegal = (
    company: Company, name: string, extra: Partial<DemoLegalDocument> = {},
  ): DemoLegalDocument => ({
    id: uid(),
    company_id: company.id,
    company_name: company.name,
    employee_id: null,
    employee_name: name,
    employee_code: null,
    nationality: null,
    passport_number: null,
    passport_issue_date: null,
    passport_expiry_date: null,
    profession: null,
    visa_type: null,
    entry_date: null,
    icp_file_number: null,
    medical_fitness_date: null,
    emirates_id_number: null,
    emirates_id_expiry: null,
    visa_stamping_date: null,
    visa_valid_until: null,
    work_permit_number: null,
    work_permit_issue_date: null,
    work_permit_expiry: null,
    labour_card_number: null,
    status: 'in_process',
    remarks: null,
    created_by: superP.id,
    created_at: new Date(Date.now() - 16 * 86400000).toISOString(),
    updated_at: new Date(Date.now() - 2 * 86400000).toISOString(),
    ...extra,
  });
  const rajeshE = emp('Rajesh Kumar');
  const sureshE = emp('Suresh Patel');
  db.legalDocuments = [
    // Arabian Shield Manpower — a completed file and one mid-process
    mkLegal(arabianShield, rajeshE.full_name, {
      employee_id: rajeshE.id, employee_code: rajeshE.employee_code, nationality: 'India',
      passport_number: 'P1543211', passport_issue_date: `${year - 3}-05-12`, passport_expiry_date: `${year + 2}-05-11`,
      profession: 'Electrician', visa_type: 'Employment', entry_date: `${year - 1}-01-02`,
      icp_file_number: 'ICP-2025-118-774512', medical_fitness_date: `${year - 1}-01-15`,
      emirates_id_number: '784-2025-1234567-1', emirates_id_expiry: `${year + 1}-12-14`,
      visa_stamping_date: `${year - 1}-02-05`, visa_valid_until: `${year + 1}-12-14`,
      work_permit_number: 'WP-2025-44912', work_permit_issue_date: `${year - 1}-01-08`,
      work_permit_expiry: `${year + 1}-12-14`, labour_card_number: 'LC-774512',
      status: 'completed',
    }),
    mkLegal(arabianShield, sureshE.full_name, {
      employee_id: sureshE.id, employee_code: sureshE.employee_code, nationality: 'India',
      passport_number: 'P5543215', passport_issue_date: `${year - 2}-11-03`, passport_expiry_date: `${year + 3}-11-02`,
      profession: 'Foreman', visa_type: 'Employment', entry_date: dOff(-20),
      icp_file_number: 'ICP-2026-204-991208', medical_fitness_date: dOff(-14),
      emirates_id_number: '784-2026-7654321-8', emirates_id_expiry: dOff(30),
      status: 'in_process',
      remarks: 'Status change done — waiting for the visa stamping appointment.',
    }),
    // Gulf Contracting LLC — new joiners not yet on the employee directory
    mkLegal(gulfContracting, 'Bilal Ahmed', {
      nationality: 'Pakistan', passport_number: 'PK8811234',
      passport_issue_date: `${year - 1}-03-19`, passport_expiry_date: `${year + 4}-03-18`,
      profession: 'Steel Fixer', visa_type: 'Employment', entry_date: dOff(-9),
      work_permit_number: 'WP-2026-71003', work_permit_issue_date: dOff(-25),
      status: 'in_process',
      remarks: 'Entry permit issued — medical fitness and Emirates ID next.',
    }),
    mkLegal(gulfContracting, 'Tesfaye Wolde', {
      nationality: 'Ethiopia', passport_number: 'ET3309912',
      passport_issue_date: `${year - 4}-07-22`, passport_expiry_date: `${year + 1}-07-21`,
      profession: 'General Helper', visa_type: 'Employment',
      status: 'rejected',
      remarks: 'MOHRE work permit rejected — wrong profession code, resubmitting.',
    }),
    // Emirates Facilities Services — completed file, Emirates ID expiring soon
    mkLegal(emiratesFacilities, 'Anwar Hossain', {
      nationality: 'Bangladesh', passport_number: 'BD7720415',
      passport_issue_date: `${year - 2}-08-30`, passport_expiry_date: `${year + 3}-08-29`,
      profession: 'Cleaner', visa_type: 'Employment', entry_date: `${year - 2}-09-12`,
      icp_file_number: 'ICP-2024-097-338201', medical_fitness_date: `${year - 2}-09-20`,
      emirates_id_number: '784-2024-3382011-4', emirates_id_expiry: dOff(25),
      visa_stamping_date: `${year - 2}-10-15`, visa_valid_until: dOff(25),
      work_permit_number: 'WP-2024-38117', work_permit_issue_date: `${year - 2}-09-01`,
      work_permit_expiry: dOff(25), labour_card_number: 'LC-338201',
      status: 'completed',
    }),
  ];

  // ---------------------------------------------------------------------------
  // ICP Expiry Tracking seed (20261218 PRD) — one row per scenario so every
  // colour band, the alert window and the workflow states are demoable.
  // ---------------------------------------------------------------------------
  const dOffIcp = (n: number): string => {
    const d = new Date();
    d.setDate(d.getDate() + n);
    return toYMD(d);
  };
  /** actual − 5 calendar days (kept in lockstep with the SQL generated column) */
  const calcAlert = (actual: string): string | null => calcIcpAlertDate(actual);
  const mkIcp = (
    company: Company, name: string, extra: Partial<DemoIcpRecord> = {},
  ): DemoIcpRecord => ({
    id: uid(),
    company_id: company.id,
    company_name: company.name,
    employee_id: null,
    employee_name: name,
    arabic_name: null,
    unified_number: '',
    profession: null,
    nationality: null,
    actual_icp_expiry_date: null,
    calculated_expiry_date: null,
    icp_status: null,
    branch_id: null,
    branch_name: null,
    class: null,
    tracking_status: 'pending',
    appointment_date: null,
    appointment_booked_by: superP.id,
    appointment_booked_at: null,
    iloe: null,
    whi: null,
    icp_fee: null,
    fines: null,
    icp_id: null,
    total_expenses: null,
    completed_at: null,
    created_by: superP.id,
    created_at: new Date(Date.now() - 20 * 86400000).toISOString(),
    updated_at: new Date(Date.now() - 2 * 86400000).toISOString(),
    ...extra,
  });
  // the PRD §4.2 example row — seeded INSIDE the 5-day window so pasting the
  // sample text exercises the duplicate-update flow immediately
  const eddyExpiry = dOffIcp(3);
  db.icpRecords = [
    mkIcp(arabianShield, 'EDDY DUSABERUGIRA', {
      arabic_name: 'ايدى دوسابيروغيرا', unified_number: '89011506',
      profession: 'Visa Holder - Employment', nationality: 'BURUNDI',
      actual_icp_expiry_date: eddyExpiry, calculated_expiry_date: calcAlert(eddyExpiry),
      icp_status: 'USED', branch_id: dubaiCentral.id, branch_name: dubaiCentral.name,
      class: 'B', tracking_status: 'pending', iloe: 120, whi: 45, icp_fee: 150, fines: 15, total_expenses: 330,
    }),
    mkIcp(arabianShield, 'SALAMUDEEN ABUBAKAR', {
      arabic_name: 'سلام الدين ابو بكر', unified_number: '89011507',
      profession: 'Visa Holder - Employment', nationality: 'INDIA',
      actual_icp_expiry_date: dOffIcp(12), icp_status: 'ACTIVE',
      class: 'A', tracking_status: 'pending',
    }),
    mkIcp(arabianShield, 'MOHAMED RAFIQ', {
      unified_number: '89011512', nationality: 'PAKISTAN',
      actual_icp_expiry_date: dOffIcp(22), icp_status: 'ACTIVE',
      tracking_status: 'appointment_taken', appointment_date: dOffIcp(6),
      appointment_booked_at: new Date(Date.now() - 86400000).toISOString(),
    }),
    mkIcp(arabianShield, 'GRACE ACHIENG', {
      unified_number: '89011519', nationality: 'KENYA',
      actual_icp_expiry_date: dOffIcp(-2), icp_status: 'USED',
      tracking_status: 'pending', iloe: 60, icp_fee: 120, total_expenses: 180,
    }),
    mkIcp(gulfContracting, 'TESFAYE GEBRE', {
      arabic_name: 'تسفاى جبرى', unified_number: '89011601',
      nationality: 'ETHIOPIA', actual_icp_expiry_date: dOffIcp(9),
      icp_status: 'ACTIVE', class: 'C', tracking_status: 'pending',
    }),
    mkIcp(gulfContracting, 'RANJIT KUMAR', {
      unified_number: '89011608', nationality: 'NEPAL',
      tracking_status: 'pending', // no expiry → grey, no alerts
    }),
    mkIcp(gulfContracting, 'ABDUL KARIM', {
      unified_number: '89011615', nationality: 'BANGLADESH',
      actual_icp_expiry_date: dOffIcp(45), icp_status: 'ACTIVE',
      tracking_status: 'on_hold',
    }),
    mkIcp(emiratesFacilities, 'ANWAR HOSSAIN', {
      unified_number: '89011702', nationality: 'BANGLADESH',
      actual_icp_expiry_date: dOffIcp(-15), icp_status: 'USED',
      tracking_status: 'emirates_id_received', completed_at: new Date(Date.now() - 10 * 86400000).toISOString(),
    }),
    mkIcp(emiratesFacilities, 'JOEL Mwangi', {
      unified_number: '89011709', nationality: 'UGANDA',
      actual_icp_expiry_date: dOffIcp(18), icp_status: 'ACTIVE',
      // ID printed at ICP, card not collected yet — completed (out of Due /
      // Pending) but not "received": demonstrates the 2027-01-05 workflow step
      tracking_status: 'id_printed', completed_at: new Date(Date.now() - 1 * 86400000).toISOString(),
    }),
  ];
  db.icpImportBatches = [];
  db.icpAppointments = [];
  db.icpHistory = [];
  db.icpNotificationLogs = [];

  // ---------------------------------------------------------------------------
  // NOC seed (Automated NOC Preparation System PRD) — templates + branding
  // assets (canvas-drawn) + two finalised NOCs and one draft so every status,
  // the reference numbering, the version snapshot and both PDF modes demo.
  // ---------------------------------------------------------------------------
  db.nocTemplates = defaultNocTemplates();
  db.nocTemplateVersions = db.nocTemplates.map((t): NocTemplateVersion => ({
    id: uid(), template_id: t.id, template_name: t.name, version_number: 1,
    subject: t.subject, body_content: t.body_content, closing_content: t.closing_content,
    layout_config: { ...t.layout_config },
    created_by_name: t.created_by_name, created_at: t.created_at,
  }));
  // branding assets — ASM Contracting LLC gets its sign & seal only (its
  // soft copy uses the BUILT-IN letterhead + footer bar); every other company
  // gets the defaults; Arabian Shield a second letterhead so "multiple
  // letterheads per company" is demoable
  db.nocAssets = [
    ...defaultNocAssetsForCompany(asm, { withoutLetterhead: true, withoutFooter: true }),
    ...defaultNocAssetsForCompany(arabianShield),
    ...defaultNocAssetsForCompany(gulfContracting),
    ...defaultNocAssetsForCompany(emiratesFacilities),
  ];
  const shieldLetterhead2 = buildDemoLetterhead(arabianShield.name, '#0ea5e9');
  if (shieldLetterhead2) {
    db.nocAssets.push({
      id: uid(), company_id: arabianShield.id, company_name: arabianShield.name,
      asset_type: 'letterhead', asset_name: 'Arabian Shield — Letterhead (Blue)',
      storage_path: `demo://${arabianShield.id}/letterhead/${uid()}`,
      data_url: shieldLetterhead2, mime_type: 'image/png',
      is_default: false, is_active: true, created_at: nowISO(),
    });
  }
  const shieldLetterhead = db.nocAssets.find((a) => a.company_id === arabianShield.id && a.asset_type === 'letterhead' && a.is_default)!;
  const shieldSignSeal = db.nocAssets.find((a) => a.company_id === arabianShield.id && a.asset_type === 'sign_and_seal' && a.is_default)!;
  const gulfLetterhead = db.nocAssets.find((a) => a.company_id === gulfContracting.id && a.asset_type === 'letterhead' && a.is_default)!;
  const gulfSignSeal = db.nocAssets.find((a) => a.company_id === gulfContracting.id && a.asset_type === 'sign_and_seal' && a.is_default)!;

  /** employee directory row → NOC snapshot row (trade falls back to position —
   *  the demo employees have no trade_id, exactly like live deployments) */
  const nocEmpRow = (nocId: string, emp: Employee, serial: number, override: string | null = null) => ({
    id: uid(),
    noc_id: nocId,
    employee_id: emp.id,
    serial_number: serial,
    employee_name: emp.full_name,
    trade: emp.position,
    company: override ?? emp.company_name,
    nationality: emp.nationality,
    passport_number: emp.passport_number,
    company_override: override,
  });
  const standardT = db.nocTemplates[0];
  const siteT = db.nocTemplates[1];

  const mkNoc = (
    ref: string | null, status: 'draft' | 'generated', company: Company,
    template: NocTemplate, recipient: string, poBox: string, location: string,
    project: string, dateOffsetDays: number, emps: Employee[],
    lh: NocCompanyAsset | undefined, signSeal: NocCompanyAsset | undefined,
  ): NocRecord => {
    const id = uid();
    const nocDate = dOffIcp(dateOffsetDays);
    const finalised = status === 'generated'
      ? new Date(Date.now() - Math.max(0, -dateOffsetDays + 1) * 86400000).toISOString()
      : null;
    return {
      id, noc_reference: ref, status,
      issuing_company_id: company.id, issuing_company_name: company.name,
      template_id: template.id,
      template_version_id: db.nocTemplateVersions.find((v) => v.template_id === template.id)?.id ?? null,
      template_name: template.name, template_version: template.version,
      recipient_company: recipient, recipient_po_box: poBox, recipient_location: location,
      project_name: project, noc_date: nocDate,
      branch_id: null, branch_name: null, created_site_id: null, created_site_name: null,
      subject: template.subject,
      body_content: template.body_content,
      closing_content: template.closing_content,
      closing_company_name: null,
      letterhead_asset_id: lh?.id ?? null,
      footer_asset_id: null,
      sign_and_seal_asset_id: signSeal?.id ?? null,
      signature_name: 'Amira Sultan',
      signature_phone: '+971 4 123 4567',
      signature_email: 'noc@pulse.example',
      layout_config: { ...template.layout_config },
      employees: emps.map((e, i) => nocEmpRow(id, e, i + 1)),
      created_by_name: superP.name,
      finalised_at: finalised,
      created_at: new Date(Date.now() - 18 * 86400000).toISOString(),
      updated_at: finalised ?? new Date(Date.now() - 18 * 86400000).toISOString(),
    };
  };

  const [rajesh, iqbal, arun, , , dilip, joseph, , rahim, sandeep] = db.employees;
  const noc1 = mkNoc(
    `NOC-${year}-0001`, 'generated', arabianShield, standardT,
    'PERFECT FINISH COATING L.L.C', '283246', 'Dubai, UAE',
    'DUBAI FESTIVAL CITY', -2,
    [rajesh, iqbal, arun],
    shieldLetterhead, shieldSignSeal,
  );
  const noc2 = mkNoc(
    `NOC-${year}-0002`, 'generated', gulfContracting, siteT,
    'AL SAHEL CONTRACTING COMPANY LLC', '118855', 'Dubai, UAE',
    'J-269 SEA POINT', -5,
    [dilip, joseph],
    gulfLetterhead, gulfSignSeal,
  );
  const noc3 = mkNoc(
    null, 'draft', arabianShield, standardT,
    'MARINA HOLDINGS', '51122', 'Dubai Marina, UAE',
    'MARINA HEIGHTS TOWER — FACADE WORKS', 0,
    [rahim, sandeep],
    shieldLetterhead, shieldSignSeal,
  );
  // the reference-letter showcase — ASM Contracting LLC issues the cloned
  // NOC (LEADERS-FORT / SIDRA / MALIKI AMOUSSOU HILTI) with the built-in
  // letterhead: no letterhead asset, the vector design carries the soft copy
  const asmSignSeal = db.nocAssets.find((a) => a.company_id === asm.id && a.asset_type === 'sign_and_seal' && a.is_default)!;
  const asmNoc = buildAsmDemoNoc(
    asm, standardT,
    db.nocTemplateVersions.find((v) => v.template_id === standardT.id)?.id ?? null,
    superP.name,
    `NOC-${year}-0003`, dOffIcp(-2),
    new Date(Date.now() - 2 * 86400000).toISOString(),
    { signAndSealAssetId: asmSignSeal?.id ?? null },
  );
  db.nocRecords = [asmNoc, noc1, noc2, noc3];
  db.nocDocuments = ([asmNoc, noc1, noc2] as const).flatMap((n): NocDocumentMeta[] => [
    {
      id: uid(), noc_id: n.id, document_type: 'with_letterhead',
      file_name: `${n.noc_reference}-with-letterhead.pdf`,
      file_size: 184320, storage_path: `demo://generated/${n.id}/with-letterhead.pdf`,
      created_at: n.finalised_at ?? nowISO(),
    },
    {
      id: uid(), noc_id: n.id, document_type: 'without_letterhead',
      file_name: `${n.noc_reference}-without-letterhead.pdf`,
      file_size: 96256, storage_path: `demo://generated/${n.id}/without-letterhead.pdf`,
      created_at: n.finalised_at ?? nowISO(),
    },
  ]);

  return db;
}

// ---------------------------------------------------------------------------
// Persistence + cross-tab realtime sync
// ---------------------------------------------------------------------------

const STORAGE_KEY = 'pulse_demo_db_v9';
const SESSION_KEY = 'pulse_demo_session';
const CHANNEL = 'pulse-demo-realtime';

type ChangeListener = (tables: string[]) => void;
const listeners = new Set<ChangeListener>();
let channel: BroadcastChannel | null = null;

if (typeof window !== 'undefined') {
  if ('BroadcastChannel' in window) {
    channel = new BroadcastChannel(CHANNEL);
    channel.onmessage = (ev: MessageEvent) => {
      listeners.forEach((l) => l(ev.data?.tables ?? []));
    };
  }
  window.addEventListener('storage', (ev) => {
    if (ev.key === STORAGE_KEY) {
      db = loadDB();
      listeners.forEach((l) => l(['*']));
    }
  });
}

function loadDB(): DemoDB {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as DemoDB;
      if (parsed.version === 17) {
        // heal fields added after this DB was seeded (no version bump → no
        // reseed, existing demo data stays)
        if (!parsed.deductionSettings) {
          parsed.deductionSettings = {
            absent_free_days: ABSENT_DEDUCTION_FREE_DAYS,
            absent_deduction_amount: ABSENT_DEDUCTION_RATE,
            updated_at: null,
            updated_by_name: null,
          };
        }
        // site settings shipped without a version bump — heal to the defaults
        if (!parsed.siteSettings) {
          parsed.siteSettings = {
            project_name: DEFAULT_SITE_SETTINGS.project_name,
            company_name: DEFAULT_SITE_SETTINGS.company_name,
            logo_url: null,
            theme: DEFAULT_SITE_SETTINGS.theme,
            accent: DEFAULT_SITE_SETTINGS.accent,
            ai_enabled: false,
            ai_base_url: DEFAULT_SITE_SETTINGS.ai_base_url,
            ai_model: DEFAULT_SITE_SETTINGS.ai_model,
            ai_api_key: '',
            uniform_renewal_months: DEFAULT_SITE_SETTINGS.uniform_renewal_months,
            notif_icp_expiry_enabled: true,
            notif_camp_rent_enabled: true,
            salary_qualification_hours: DEFAULT_SITE_SETTINGS.salary_qualification_hours,
            salary_qualification_months: DEFAULT_SITE_SETTINGS.salary_qualification_months,
            updated_at: null,
            updated_by_name: null,
          };
        }
        // logo_url shipped after the settings row existed — heal to the default
        if (parsed.siteSettings && parsed.siteSettings.logo_url === undefined) {
          parsed.siteSettings.logo_url = null;
        }
        // notification switches (20261231) shipped after the settings row
        // existed — heal older shapes to the defaults (both ON)
        if (parsed.siteSettings) {
          if (parsed.siteSettings.notif_icp_expiry_enabled === undefined) {
            parsed.siteSettings.notif_icp_expiry_enabled = true;
          }
          if (parsed.siteSettings.notif_camp_rent_enabled === undefined) {
            parsed.siteSettings.notif_camp_rent_enabled = true;
          }
        }
        // camp rent due dates (20261231) shipped after camps existed — heal
        // older shapes to "no due date set"
        parsed.camps?.forEach((c) => { if (c.rent_due_date === undefined) c.rent_due_date = null; });
        // branches shipped in DB v15 — heal older shapes defensively
        if (!parsed.branches) parsed.branches = [];
        if (!parsed.branchAssignments) parsed.branchAssignments = [];
        parsed.sites?.forEach((s) => { if (s.branch_id === undefined) s.branch_id = null; });
        // employee.branch_id (explicit employee branch) shipped without a
        // version bump — heal older shapes defensively to null
        parsed.employees?.forEach((e) => { if (e.branch_id === undefined) e.branch_id = null; });
        // settlements persisted before the editable-absent-deduction feature
        // were never hand-edited → flag heals to false
        parsed.payrollEmployees?.forEach((pe) => {
          if (pe.absent_deduction_edited == null) pe.absent_deduction_edited = false;
        });
        // payroll time card hours shipped without a version bump — heal to []
        if (!parsed.payrollTimeCards) parsed.payrollTimeCards = [];
        parsed.payrollTimeCards?.forEach((tc) => {
          if (tc.carryover_applied == null) tc.carryover_applied = 0;
        });
        // termination letters shipped without a version bump — heal to []
        if (!parsed.terminationLetters) parsed.terminationLetters = [];
        // advance ledger shipped without a version bump — heal to []
        if (!parsed.advanceRecords) parsed.advanceRecords = [];
        parsed.advanceRecords?.forEach((r) => {
          if (r.source_period_id === undefined) r.source_period_id = null;
        });
        // medicine registry shipped without a version bump — heal the stock
        // to the default basic-medicines list and the records to []
        if (!parsed.medicines) parsed.medicines = defaultMedicines();
        if (!parsed.medicineRecords) parsed.medicineRecords = [];
        // legal / documentation sheets shipped without a version bump — heal []
        if (!parsed.legalDocuments) parsed.legalDocuments = [];
        // ICP Expiry Tracking collections shipped without a version bump —
        // heal each to empty (the demo seeds only run on a fresh DB)
        if (!parsed.icpRecords) parsed.icpRecords = [];
        if (!parsed.icpImportBatches) parsed.icpImportBatches = [];
        if (!parsed.icpAppointments) parsed.icpAppointments = [];
        if (!parsed.icpHistory) parsed.icpHistory = [];
        if (!parsed.icpNotificationLogs) parsed.icpNotificationLogs = [];
        // NOC system shipped without a version bump — heal the master
        // templates + per-company branding assets (both rebuildable) and the
        // remaining collections to empty; demo NOC records only seed fresh
        if (!parsed.nocTemplates) parsed.nocTemplates = defaultNocTemplates();
        if (!parsed.nocTemplateVersions) parsed.nocTemplateVersions = [];
        if (!parsed.nocAssets) parsed.nocAssets = [];
        // sign & seal merge (20261229): the old separate 'seal' + 'signature'
        // assets collapse into ONE combined 'sign_and_seal' kind. Each company
        // keeps exactly ONE default of the merged kind — the ex-seal default
        // wins (the round stamp is the visually critical one).
        // (rows are read through a widened type: persisted databases may still
        // carry the retired 'seal' / 'signature' kinds)
        const healedAssets = parsed.nocAssets as Array<Omit<NocCompanyAsset, 'asset_type'> & { asset_type: string }>;
        const exSealDefaultCompanies = new Set(
          healedAssets.filter((a) => a.asset_type === 'seal' && a.is_default).map((a) => a.company_id),
        );
        const seenSignSealDefault = new Set<string>();
        healedAssets.forEach((a) => {
          if (a.asset_type === 'seal' || a.asset_type === 'signature') {
            a.asset_type = 'sign_and_seal';
            a.asset_name = a.asset_name.replace(/— (Company Seal|Signature)$/, '— Sign & Seal (legacy)');
          }
          if (a.asset_type === 'sign_and_seal' && a.is_default) {
            const isExSeal = /Sign & Seal \(legacy\)$/.test(a.asset_name)
              || a.asset_name.includes('Company Seal');
            const keep = isExSeal || !exSealDefaultCompanies.has(a.company_id)
              ? !seenSignSealDefault.has(a.company_id)
              : false; // an ex-signature default while the company HAS an ex-seal default → demote
            a.is_default = keep;
            if (keep) seenSignSealDefault.add(a.company_id);
          }
        });
        parsed.nocRecords?.forEach((r) => {
          const legacy = r as unknown as Record<string, unknown>;
          const legacySeal = legacy.seal_asset_id as string | null | undefined;
          const legacySig = legacy.signature_asset_id as string | null | undefined;
          if (r.sign_and_seal_asset_id == null) {
            r.sign_and_seal_asset_id = legacySig ?? legacySeal ?? null;
          }
          if (r.footer_asset_id === undefined) r.footer_asset_id = null;
          if (r.closing_company_name === undefined) r.closing_company_name = null;
          delete legacy.seal_asset_id;
          delete legacy.signature_asset_id;
        });
        // NOC reference-letter restyle (also shipped without a version bump) —
        // refresh master templates still carrying the pre-restyle default
        // declaration / closing / layout. Issued NOC snapshots stay frozen.
        parsed.nocTemplates?.forEach((t) => {
          if (t.body_content === LEGACY_NOC_DEFAULT_BODY) {
            t.body_content = NOC_DEFAULT_BODY;
            t.closing_content = NOC_DEFAULT_CLOSING;
            t.layout_config = { ...DEFAULT_NOC_LAYOUT };
            t.updated_at = nowISO();
          }
        });
        // ASM Contracting LLC — the built-in-letterhead showcase — heals in
        // with its seal + signature and the reference-letter NOC (LEADERS-
        // FORT / SIDRA). It deliberately stores NO letterhead artwork.
        const asmName = 'ASM Contracting LLC';
        let asmHeal = parsed.companies?.find((c) => c.name === asmName);
        if (!asmHeal) {
          asmHeal = { id: uid(), name: asmName, created_at: nowISO() };
          parsed.companies = [asmHeal, ...(parsed.companies ?? [])];
        }
        if (!parsed.nocAssets.some((a) => a.company_id === asmHeal.id)) {
          parsed.nocAssets.push(...defaultNocAssetsForCompany(asmHeal, { withoutLetterhead: true, withoutFooter: true }));
        }
        // every company missing its branding set gets the defaults (older
        // databases keep whatever assets they already stored) — ASM keeps its
        // built-in letterhead instead
        parsed.companies?.forEach((c) => {
          const has = (type: string) => parsed.nocAssets!.some((a) => a.company_id === c.id && a.asset_type === type);
          const add: NocCompanyAsset[] = [];
          const defaults = defaultNocAssetsForCompany(c);
          if (c.name !== asmName && !has('letterhead')) add.push(...defaults.filter((a) => a.asset_type === 'letterhead'));
          if (c.name !== asmName && !has('footer')) add.push(...defaults.filter((a) => a.asset_type === 'footer'));
          if (!has('sign_and_seal')) add.push(...defaults.filter((a) => a.asset_type === 'sign_and_seal'));
          parsed.nocAssets!.push(...add);
        });
        if (!parsed.nocRecords) parsed.nocRecords = [];
        if (!parsed.nocDocuments) parsed.nocDocuments = [];
        // NOC branch / auto-registered-site columns (20261227): backfill older
        // persisted records so the shapes stay identical to a fresh seed
        parsed.nocRecords.forEach((r) => {
          if (r.branch_id === undefined) r.branch_id = null;
          if (r.branch_name === undefined) r.branch_name = null;
          if (r.created_site_id === undefined) r.created_site_id = null;
          if (r.created_site_name === undefined) r.created_site_name = null;
        });
        if (!parsed.nocRecords.some((r) => r.issuing_company_name === asmName)) {
          const tplHeal = parsed.nocTemplates.find((t) => t.body_content === NOC_DEFAULT_BODY) ?? parsed.nocTemplates[0] ?? null;
          const verId = tplHeal ? parsed.nocTemplateVersions.find((v) => v.template_id === tplHeal.id)?.id ?? null : null;
          const healYear = new Date().getFullYear();
          const ref = nextNocReference(parsed.nocRecords.map((r) => r.noc_reference ?? ''), healYear);
          const twoDaysAgo = new Date(Date.now() - 2 * 86400000);
          const healDate = `${twoDaysAgo.getFullYear()}-${String(twoDaysAgo.getMonth() + 1).padStart(2, '0')}-${String(twoDaysAgo.getDate()).padStart(2, '0')}`;
          const healFinalised = twoDaysAgo.toISOString();
          const asmRec = buildAsmDemoNoc(
            asmHeal, tplHeal, verId, 'Super Admin', ref, healDate, healFinalised,
            {
              signAndSealAssetId: parsed.nocAssets.find((a) => a.company_id === asmHeal.id && a.asset_type === 'sign_and_seal' && a.is_active)?.id ?? null,
            },
          );
          parsed.nocRecords.unshift(asmRec);
          (['with_letterhead', 'without_letterhead'] as const).forEach((document_type) => {
            parsed.nocDocuments.push({
              id: uid(), noc_id: asmRec.id, document_type,
              file_name: `${ref}-${document_type === 'with_letterhead' ? 'with' : 'without'}-letterhead.pdf`,
              file_size: 184320, storage_path: `demo://generated/${asmRec.id}/${document_type}.pdf`,
              created_at: healFinalised,
            });
          });
        }
        // heal the calculated date in case an older demo row lost it, and
        // migrate rows saved before ICP fee / fines existed: backfill the new
        // columns, strip status wording the nationality parser used to keep
        // ("BURUNDI NEARLY") and recompute the total from the components
        // (ILOE + WHI + ICP fee + FINES — manual totals are no longer kept)
        parsed.icpRecords?.forEach((r) => {
          r.calculated_expiry_date = calcIcpAlertDate(r.actual_icp_expiry_date);
          if (r.icp_fee === undefined) r.icp_fee = null;
          if (r.fines === undefined) r.fines = null;
          r.nationality = cleanIcpNationality(r.nationality);
          r.total_expenses = icpTotal(r);
        });
        // uniform material catalog shipped without a version bump — heal the
        // stock to the default materials; older uniform entries keep their
        // legacy items flags (line_items heals to [])
        if (!parsed.uniformMaterials) parsed.uniformMaterials = defaultUniformMaterials();
        parsed.uniforms?.forEach((u) => {
          if (u.line_items === undefined) u.line_items = [];
        });
        // uniform renewal duration shipped without a version bump — heal to 6
        if (parsed.siteSettings && parsed.siteSettings.uniform_renewal_months === undefined) {
          parsed.siteSettings.uniform_renewal_months = DEFAULT_SITE_SETTINGS.uniform_renewal_months;
        }
        // salary qualification rule (20270102b) shipped without a version bump
        // — heal older shapes to the historical defaults (1,000 h / 6 months)
        if (parsed.siteSettings) {
          if (parsed.siteSettings.salary_qualification_hours === undefined) {
            parsed.siteSettings.salary_qualification_hours = DEFAULT_SITE_SETTINGS.salary_qualification_hours;
          }
          if (parsed.siteSettings.salary_qualification_months === undefined) {
            parsed.siteSettings.salary_qualification_months = DEFAULT_SITE_SETTINGS.salary_qualification_months;
          }
        }
        // site SUPERVISOR designation (20270102c) shipped without a version
        // bump — heal older employee rows to "not a supervisor"
        parsed.employees?.forEach((e) => {
          if (e.is_site_supervisor === undefined) e.is_site_supervisor = false;
          if (e.supervisor_site_id === undefined) e.supervisor_site_id = null;
        });
        // branch-owned trades shipped without a version bump — trades saved
        // before branches owned trades become the org-wide (shared) book
        parsed.trades?.forEach((t) => {
          if (t.branch_id === undefined) t.branch_id = null;
        });
        // custom rates (20270104) shipped without a version bump — heal to empty
        if (!parsed.employeeTradeRates) parsed.employeeTradeRates = [];
        parsed.payrollEmployees?.forEach((pe) => {
          if (pe.advance_book_applied == null) pe.advance_book_applied = 0;
        });
        return parsed;
      }
    }
  } catch {
    // corrupted → reseed
  }
  const fresh = seedDB();
  localStorage.setItem(STORAGE_KEY, JSON.stringify(fresh));
  return fresh;
}

export let db: DemoDB = typeof window !== 'undefined' ? loadDB() : seedDB();

export function saveAndEmit(tables: string[]): void {
  if (typeof window !== 'undefined') {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(db));
  }
  channel?.postMessage({ tables });
  listeners.forEach((l) => l(tables));
}

export function subscribeDemo(onChange: (tables: string[]) => void): () => void {
  listeners.add(onChange);
  return () => {
    listeners.delete(onChange);
  };
}

export function resetDemo(): void {
  if (typeof window !== 'undefined') {
    localStorage.removeItem(STORAGE_KEY);
    localStorage.removeItem(SESSION_KEY);
  }
  db = seedDB();
  saveAndEmit(['*']);
}

// Demo session -------------------------------------------------------------
export function getDemoSessionId(): string | null {
  if (typeof window === 'undefined') return null;
  return localStorage.getItem(SESSION_KEY);
}
export function setDemoSessionId(id: string | null): void {
  if (typeof window === 'undefined') return;
  if (id) localStorage.setItem(SESSION_KEY, id);
  else localStorage.removeItem(SESSION_KEY);
}
