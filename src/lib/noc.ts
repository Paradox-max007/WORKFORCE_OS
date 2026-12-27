// ============================================================================
// PULSE Workforce OS — NOC helpers (Automated NOC Preparation System PRD)
// ----------------------------------------------------------------------------
// Pure functions shared by the NOC creation screen, the live preview, the
// PDF engine and both data engines (demo + prod):
//   • placeholder registry + resolution ({{token}} → value),
//   • NOC-YYYY-NNNN reference numbering,
//   • draft / finalisation validation,
//   • NOC date formatting (DD-MM-YYYY, the reference documents' style).
// ============================================================================

import type { NocEmployeeRow, NocRecord } from '@/lib/types';

// ---------------------------------------------------------------------------
// Placeholder registry (PRD §6.3)
// ---------------------------------------------------------------------------

export interface NocPlaceholder {
  token: string;
  label: string;
  description: string;
}

export const NOC_PLACEHOLDERS: readonly NocPlaceholder[] = [
  { token: '{{date}}', label: 'NOC date', description: 'The date printed on the certificate (DD-MM-YYYY)' },
  { token: '{{recipient_company}}', label: 'Recipient company', description: 'The client the NOC is addressed to' },
  { token: '{{recipient_po_box}}', label: 'Recipient P.O. Box', description: "Recipient's P.O. Box" },
  { token: '{{recipient_location}}', label: 'Recipient location', description: 'City / country of the recipient' },
  { token: '{{project_name}}', label: 'Project name', description: 'The project / site the workers deploy to' },
  { token: '{{issuing_company}}', label: 'Issuing company', description: 'The company issuing the NOC' },
  { token: '{{signatory_name}}', label: 'Signatory name', description: 'Authorised signatory' },
  { token: '{{signatory_phone}}', label: 'Contact number', description: "Signatory's phone number" },
  { token: '{{signatory_email}}', label: 'Email', description: "Signatory's email address" },
  { token: '{{employee_count}}', label: 'Employee count', description: 'Number of selected employees' },
] as const;

/** The {{token}} strings, handy for template-editor insertion buttons. */
export const NOC_PLACEHOLDER_TOKENS: readonly string[] = NOC_PLACEHOLDERS.map((p) => p.token);

/** Values available to the placeholder resolver. All plain strings; missing
 *  values fall back to an em dash so a half-filled draft still previews. */
export interface NocPlaceholderContext {
  date: string;
  recipient_company: string;
  recipient_po_box: string;
  recipient_location: string;
  project_name: string;
  issuing_company: string;
  signatory_name: string;
  signatory_phone: string;
  signatory_email: string;
  employee_count: string;
}

/** Build the placeholder context from a NOC record (draft or finalised). */
export function nocPlaceholderContext(noc: {
  noc_date: string;
  recipient_company: string;
  recipient_po_box?: string | null;
  recipient_location?: string | null;
  project_name: string;
  issuing_company_name: string;
  signature_name?: string | null;
  signature_phone?: string | null;
  signature_email?: string | null;
  employees?: NocEmployeeRow[];
}): NocPlaceholderContext {
  return {
    date: formatNocDate(noc.noc_date) || '—',
    recipient_company: noc.recipient_company || '—',
    recipient_po_box: noc.recipient_po_box || '—',
    recipient_location: noc.recipient_location || '—',
    project_name: noc.project_name || '—',
    issuing_company: noc.issuing_company_name || '—',
    signatory_name: noc.signature_name || '—',
    signatory_phone: noc.signature_phone || '—',
    signatory_email: noc.signature_email || '—',
    employee_count: String(noc.employees?.length ?? 0),
  };
}

/** Replace every {{token}} with its context value (unknown tokens are left
 *  untouched so custom text like "{{note}}" survives editing). */
export function renderNocText(text: string, ctx: NocPlaceholderContext): string {
  if (!text) return '';
  return text.replace(/\{\{\s*([a-z_]+)\s*\}\}/gi, (match, key: string) => {
    const value = ctx[key.toLowerCase() as keyof NocPlaceholderContext];
    return value == null || value === '' ? match : value;
  });
}

/** One run of a rendered paragraph — `bold` marks the issuer-name emphasis
 *  the reference letter carries mid-declaration. */
export interface NocTextSegment {
  text: string;
  bold: boolean;
}

/** Split a rendered text into normal / bold runs around every occurrence of
 *  `boldNeedle` (the issuing company name) so the PDF engine and the live
 *  preview can both print "we M/s ASM CONTRACTING LLC, take all…" with the
 *  company name in bold, exactly like the reference letter. */
export function splitBoldSegments(text: string, boldNeedle: string | null | undefined): NocTextSegment[] {
  if (!text) return [];
  const needle = (boldNeedle ?? '').trim();
  if (!needle || needle === '—' || !text.includes(needle)) {
    return [{ text, bold: false }];
  }
  const segments: NocTextSegment[] = [];
  let rest = text;
  while (rest.length) {
    const idx = rest.indexOf(needle);
    if (idx === -1) {
      segments.push({ text: rest, bold: false });
      break;
    }
    if (idx > 0) segments.push({ text: rest.slice(0, idx), bold: false });
    segments.push({ text: needle, bold: true });
    rest = rest.slice(idx + needle.length);
  }
  return segments;
}

// ---------------------------------------------------------------------------
// Reference numbering — NOC-YYYY-NNNN (PRD §20-A)
// ---------------------------------------------------------------------------

/** Next free reference for the given year given the existing references
 *  (e.g. ['NOC-2026-0003', 'NOC-2026-0007'] → 'NOC-2026-0008'). */
export function nextNocReference(existingReferences: readonly string[], year: number): string {
  const prefix = `NOC-${year}-`;
  let max = 0;
  existingReferences.forEach((ref) => {
    if (ref && ref.startsWith(prefix)) {
      const n = Number.parseInt(ref.slice(prefix.length), 10);
      if (Number.isFinite(n) && n > max) max = n;
    }
  });
  return `${prefix}${String(max + 1).padStart(4, '0')}`;
}

// ---------------------------------------------------------------------------
// Date formatting — the reference documents print DD-MM-YYYY
// ---------------------------------------------------------------------------

/** YYYY-MM-DD → DD-MM-YYYY (invalid / empty input → ''). */
export function formatNocDate(ymd: string | null | undefined): string {
  if (!ymd) return '';
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd.trim());
  if (!m) return ymd;
  return `${m[3]}-${m[2]}-${m[1]}`;
}

/** Local-time today as YYYY-MM-DD — the default NOC date (PRD §5 step 3). */
export function nocTodayYMD(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// ---------------------------------------------------------------------------
// Validation (PRD §10 finalisation rules)
// ---------------------------------------------------------------------------

export interface NocValidationIssue {
  field: string;
  message: string;
}

/** Validate a NOC before saving a draft (only the hard requirements — a
 *  draft may stay half-filled) or before finalising (everything). */
export function validateNoc(input: {
  issuing_company_id?: string | null;
  recipient_company?: string | null;
  project_name?: string | null;
  branch_id?: string | null;
  noc_date?: string | null;
  subject?: string | null;
  body_content?: string | null;
  employees?: { employee_id: string }[];
}, mode: 'draft' | 'finalise'): NocValidationIssue[] {
  const issues: NocValidationIssue[] = [];
  const need = (ok: boolean, field: string, message: string) => {
    if (!ok) issues.push({ field, message });
  };
  need(!!(input.issuing_company_id ?? '').trim(), 'issuing_company_id', 'Select the issuing company');
  need(!!(input.recipient_company ?? '').trim(), 'recipient_company', 'Recipient company is required');
  need(!!(input.project_name ?? '').trim(), 'project_name', 'Project name is required');
  need(/^\d{4}-\d{2}-\d{2}$/.test((input.noc_date ?? '').trim()), 'noc_date', 'A valid NOC date is required');
  need((input.employees ?? []).length > 0, 'employees', 'Select at least one employee');
  if (mode === 'finalise') {
    // the project auto-registers as a site under this branch — it must be known
    need(!!(input.branch_id ?? '').trim(), 'branch_id', 'Select the branch this NOC is prepared for');
    need(!!(input.subject ?? '').trim(), 'subject', 'Subject is required');
    need(!!(input.body_content ?? '').trim(), 'body_content', 'The declaration paragraph is required');
  }
  return issues;
}

// ---------------------------------------------------------------------------
// Standard declaration (seeded into the default template — editable, never
// hardcoded into the renderer; PRD §6.2). Wording follows the reference NOC
// letter: the issuing company renders BOLD mid-paragraph in both the PDF and
// the live preview.
// ---------------------------------------------------------------------------

export const NOC_DEFAULT_BODY = `We would like the following workers of our organization to work with your company. Our company takes full responsibility for our workers as regards to their salary, welfare and any other requirements. In case of any injury or untoward incident at site we M/s {{issuing_company}}, take all Liabilities & Claims and take full responsibility for our workers.`;

export const NOC_DEFAULT_CLOSING = 'Thanks & Regard';

// ---------------------------------------------------------------------------
// Misc display helpers
// ---------------------------------------------------------------------------

/** One-line summary of an employee row for tables / toasts. */
export function nocEmployeeLabel(row: NocEmployeeRow): string {
  return `${row.serial_number}. ${row.employee_name}`;
}

/** File name for a downloaded PDF (NOC ref + mode). */
export function nocPdfFileName(noc: Pick<NocRecord, 'noc_reference' | 'noc_date' | 'recipient_company'>, mode: 'with_letterhead' | 'without_letterhead'): string {
  const ref = noc.noc_reference ?? 'DRAFT';
  const suffix = mode === 'with_letterhead' ? 'with-letterhead' : 'without-letterhead';
  const recipient = (noc.recipient_company || 'noc')
    .replace(/[^a-z0-9]+/gi, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return `${ref}-${recipient}-${suffix}.pdf`.toUpperCase();
}
