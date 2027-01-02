// ============================================================================
// PULSE Workforce OS — ICP Expiry Tracking domain logic (20261218 PRD)
// ----------------------------------------------------------------------------
// Pure functions shared by the demo + prod data layers and the Legal /
// Documentation page:
//   • parseIcpPasteText — the ICP bulk-paste parser (PRD §4.2)
//   • icpRowToParsed    — flexible Excel-row mapping (PRD §4.1 option 3)
//   • isIcpDuplicate / resolveIcpDuplicate — the smart import dedup: a row is
//     a duplicate only when name AND unified number both match, and only the
//     expiry date is ever refreshed (fill empty / update changed / skip same)
//   • expiry math (actual − 5 calendar days), colour buckets, default sort
//     priority, notification eligibility (PRD §5 / §7.1)
// No React, no dataApi — fully unit-testable.
// ============================================================================

import type { IcpParsedRow, IcpTrackingRecord, IcpTrackingStatus } from '@/lib/types';

/** Notification start = actual expiry − 5 CALENDAR days (PRD §5.1, fixed). */
export const ICP_ALERT_ADVANCE_DAYS = 5;

/** Tracking statuses that STOP hourly reminders (PRD §7.1 — exact list).
 *  id_printed (2027-01-05) joins the stop list: once the card is printed the
 *  renewal is functionally done — only collection is left. */
export const ICP_STATUS_STOPS_NOTIFICATIONS: IcpTrackingStatus[] = [
  'appointment_taken',
  'id_printed',
  'emirates_id_received',
  'cancelled',
];

/** Terminal "process finished" statuses — completed_at is stamped and the
 *  record leaves every Due / Pending bucket (the card is printed OR received). */
export const ICP_COMPLETED_STATUSES: IcpTrackingStatus[] = [
  'id_printed',
  'emirates_id_received',
];

/** Statuses that are OUT of the Due / Pending workflow entirely: an
 *  appointment is already booked, the card is printed / received, or the row
 *  is cancelled. Only pending + on_hold rows stay "due". */
export const ICP_OUT_OF_DUE_STATUSES: IcpTrackingStatus[] = [
  'appointment_taken',
  'id_printed',
  'emirates_id_received',
  'cancelled',
];

export const ICP_TRACKING_STATUSES: { id: IcpTrackingStatus; label: string; chip: string }[] = [
  { id: 'pending', label: 'Pending', chip: 'border-amber-500/25 bg-amber-500/10 text-amber-600 dark:text-amber-400' },
  { id: 'appointment_taken', label: 'Appointment Taken', chip: 'border-emerald-500/25 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400' },
  { id: 'id_printed', label: 'ID Printed', chip: 'border-teal-500/30 bg-teal-500/15 text-teal-700 dark:text-teal-300' },
  { id: 'emirates_id_received', label: 'Emirates ID Received', chip: 'border-emerald-600/30 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300' },
  { id: 'cancelled', label: 'Cancelled', chip: 'border-zinc-500/25 bg-zinc-500/10 text-zinc-500' },
  { id: 'on_hold', label: 'On Hold', chip: 'border-sky-500/25 bg-sky-500/10 text-sky-600 dark:text-sky-400' },
];

export const ICP_STATUS_LABEL: Record<IcpTrackingStatus, string> = Object.fromEntries(
  ICP_TRACKING_STATUSES.map((s) => [s.id, s.label]),
) as Record<IcpTrackingStatus, string>;

// ---------------------------------------------------------------------------
// Date helpers (local-time, YYYY-MM-DD strings)
// ---------------------------------------------------------------------------

const pad2 = (n: number): string => String(n).padStart(2, '0');
const toYMD = (d: Date): string => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;

/** actual expiry − 5 calendar days (null-safe). Mirrors the SQL generated
 *  column `(actual_icp_expiry_date - 5)` exactly — calendar days, not
 *  working days, no timezone gymnastics (both sides work on pure dates). */
export function calcIcpAlertDate(actual: string | null): string | null {
  if (!actual || !/^\d{4}-\d{2}-\d{2}$/.test(actual)) return null;
  const [y, m, d] = actual.split('-').map(Number);
  const dt = new Date(y, m - 1, d - ICP_ALERT_ADVANCE_DAYS);
  return toYMD(dt);
}

/** whole days from today until the actual expiry (negative = already past).
 *  Works on local calendar dates so "within the 5-day window" means exactly
 *  what the sheet shows. */
export function icpDaysLeft(actual: string | null): number | null {
  if (!actual || !/^\d{4}-\d{2}-\d{2}$/.test(actual)) return null;
  const [y, m, d] = actual.split('-').map(Number);
  const today = new Date();
  const today0 = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  return Math.round((new Date(y, m - 1, d).getTime() - today0.getTime()) / 86400000);
}

// ---------------------------------------------------------------------------
// Import duplicate resolution (bulk paste / Excel)
// ---------------------------------------------------------------------------
// A pasted row is a duplicate ONLY when BOTH the name (case- and
// whitespace-insensitive) AND the unified number match an existing record on
// the SAME company sheet. For a duplicate the engine NEVER rewrites the whole
// record — only the expiry date is touched, and only when it changes
// something:
//   • existing record has NO expiry date  → set it from the pasted row;
//   • both have a date and they DIFFER    → refresh to the pasted (latest) date;
//   • same date (or the paste has none)   → skip the row entirely.

/** Duplicate match: same company sheet + same unified number + same name
 *  (case/whitespace-insensitive). A row without a UID can never match. */
export function isIcpDuplicate(
  row: Pick<IcpParsedRow, 'employee_name' | 'unified_number'>,
  record: Pick<IcpTrackingRecord, 'company_id' | 'employee_name' | 'unified_number'>,
  companyId: string,
): boolean {
  const uid = row.unified_number.trim();
  if (!uid) return false;
  return record.company_id === companyId
    && (record.unified_number ?? '').trim() === uid
    && record.employee_name.trim().toLowerCase() === row.employee_name.trim().toLowerCase();
}

/** What to do with a pasted row that already matched an existing record. */
export type IcpDupDecision =
  | { action: 'update_date'; wasEmpty: boolean }
  | { action: 'skip'; reason: 'same_date' | 'no_new_date' };

/** The smart-date rule: update the expiry date only when the paste actually
 *  changes it — fill an empty date, or refresh a different one to the pasted
 *  (latest) date. Identical dates are skipped; a paste without a date never
 *  touches the record either. */
export function resolveIcpDuplicate(
  existing: { actual_icp_expiry_date: string | null },
  incoming: { actual_icp_expiry_date?: string | null },
): IcpDupDecision {
  const inDate = incoming.actual_icp_expiry_date?.trim() || null;
  const exDate = existing.actual_icp_expiry_date?.trim() || null;
  if (inDate) {
    if (!exDate) return { action: 'update_date', wasEmpty: true };
    if (inDate !== exDate) return { action: 'update_date', wasEmpty: false };
    return { action: 'skip', reason: 'same_date' };
  }
  return { action: 'skip', reason: 'no_new_date' };
}

// ---------------------------------------------------------------------------
// Colour coding + default sort priority (PRD §5.2 / §5.4)
// ---------------------------------------------------------------------------

export interface IcpRowTone {
  /** row background class */
  cls: string;
  /** human reason (legend / tooltip) */
  label: string;
}

/** PRD §5.4 colour table. Precedence: completed (green) → appointment booked
 *  (light green) → cancelled (neutral) → no expiry (grey) → expired (red) →
 *  inside the 5-day alert window (light red) → 6–14 days (light yellow) →
 *  15–30 days (light blue) → normal. Consistent across every sheet. */
export function icpRowTone(r: Pick<IcpTrackingRecord, 'tracking_status' | 'actual_icp_expiry_date'>): IcpRowTone {
  if (r.tracking_status === 'emirates_id_received') return { cls: 'bg-emerald-500/[0.16]', label: 'Emirates ID received' };
  if (r.tracking_status === 'id_printed') return { cls: 'bg-teal-500/[0.14]', label: 'ID printed — awaiting collection' };
  if (r.tracking_status === 'appointment_taken') return { cls: 'bg-emerald-500/[0.09]', label: 'Appointment booked' };
  if (r.tracking_status === 'cancelled') return { cls: 'bg-muted/50', label: 'Cancelled' };
  const days = icpDaysLeft(r.actual_icp_expiry_date);
  if (days === null) return { cls: 'bg-muted/40', label: 'No expiry date' };
  if (days < 0) return { cls: 'bg-rose-500/20', label: 'Expired — unresolved' };
  if (days <= ICP_ALERT_ADVANCE_DAYS) return { cls: 'bg-rose-500/10', label: 'Within the 5-day alert window' };
  if (days <= 14) return { cls: 'bg-amber-400/[0.14]', label: '6–14 days remaining' };
  if (days <= 30) return { cls: 'bg-sky-400/[0.13]', label: '15–30 days remaining' };
  return { cls: '', label: 'More than 30 days remaining' };
}

/** Default spreadsheet sort priority (PRD §5.2):
 *  0 expired-unresolved (overdue — most prominent) · 1 inside the alert
 *  window · 2 approaching (≤30d) · 3 nearest future expiry first · 4 missing
 *  expiry dates · 5 resolved / parked records. Users override by sorting. */
export function icpSortBucket(r: Pick<IcpTrackingRecord, 'tracking_status' | 'actual_icp_expiry_date'>): number {
  if (r.tracking_status === 'id_printed' || r.tracking_status === 'emirates_id_received' || r.tracking_status === 'cancelled') return 5;
  const days = icpDaysLeft(r.actual_icp_expiry_date);
  if (days === null) return 4;
  if (days < 0) return 0;
  if (days <= ICP_ALERT_ADVANCE_DAYS) return 1;
  if (days <= 30) return 2;
  return 3;
}

// ---------------------------------------------------------------------------
// Hourly notification engine — shared eligibility rule (PRD §7.1)
// ---------------------------------------------------------------------------

/** Exact PRD §7.1 eligibility: expiry present AND today ≥ actual−5d AND
 *  today < actual AND tracking status not booked/received/cancelled.
 *  (on_hold records remain eligible — the PRD list excludes only the three.) */
export function isIcpNotificationEligible(
  r: Pick<IcpTrackingRecord, 'id' | 'tracking_status' | 'actual_icp_expiry_date'>,
  now: Date = new Date(),
): boolean {
  if (!r.actual_icp_expiry_date) return false;
  if (ICP_STATUS_STOPS_NOTIFICATIONS.includes(r.tracking_status)) return false;
  const alertStart = calcIcpAlertDate(r.actual_icp_expiry_date);
  if (!alertStart) return false;
  const today = toYMD(now);
  return today >= alertStart && today < r.actual_icp_expiry_date;
}

/** Unique hourly cycle key: record × recipient × hour — the PK of the
 *  notification log makes delivery idempotent (PRD §7.4). */
export function icpCycleKey(recordId: string, profileId: string, at: Date = new Date()): string {
  const hour = `${at.getFullYear()}${pad2(at.getMonth() + 1)}${pad2(at.getDate())}${pad2(at.getHours())}`;
  return `icp:${recordId}:${profileId}:${hour}`;
}

// ---------------------------------------------------------------------------
// Optimistic-concurrency recovery (2027-01-05)
// ---------------------------------------------------------------------------

/** Fragment of the optimistic-concurrency error the data layers raise (both
 *  the demo engine and the save_icp_record RPC use the same sentence). */
export const ICP_CONCURRENCY_SNIPPET = 'changed by someone else';

/** True when an error is the ICP "row was changed by someone else" conflict —
 *  callers auto-recover by re-applying the user's edit on a freshly fetched
 *  row instead of dead-ending the user with a reload demand. */
export function isIcpConcurrencyError(err: unknown): boolean {
  return err instanceof Error && err.message.includes(ICP_CONCURRENCY_SNIPPET);
}

// ---------------------------------------------------------------------------
// The ICP bulk-paste parser (PRD §4.2)
// ---------------------------------------------------------------------------
// Recognised structure (records stacked, blank-line tolerant):
//
//   EDDY DUSABERUGIRA
//   ايدى دوسابيروغيرا
//   Unified Number: 89011506
//   Visa Holder - Employment  30/01/2027  BURUNDI  USED
//
// Robustness requirements (PRD §4.2 parser requirements): detect employee
// boundaries, Arabic + English names, Unified Number, profession, dates in
// the supported formats, nationality (KNOWN list — status wording such as
// "NEARLY EXPIRED" after the nationality is never kept), ACTIVE/USED status,
// missing fields, extra line breaks, inconsistent spacing — and keep the
// source block.

/** date-ish token: 30/01/2027 · 30-01-2027 · 30.01.2027 · 2027-01-30 ·
 *  30 Jan 2027 · 30/01/27 */
const DATE_RE = /\b(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})\b|\b(\d{4})-(\d{2})-(\d{2})\b|\b(\d{1,2})\s+([A-Za-z]{3,9})\s+(\d{2,4})\b/;

const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8,
  sep: 9, oct: 10, nov: 11, dec: 12, january: 1, february: 2, march: 3,
  april: 4, june: 6, july: 7, august: 8, september: 9, october: 10,
  november: 11, december: 12,
};

/** ICP status tokens seen on the profession line (trailing token). */
const ICP_STATUS_TOKENS = ['ACTIVE', 'USED', 'UNUSED', 'INACTIVE', 'EXPIRED', 'CANCELLED', 'VALID', 'SUSPENDED'];

/** multi-word status phrases the ICP listing prints after the nationality
 *  (e.g. "BURUNDI NEARLY EXPIRED USED") — matched on the token tail. */
const ICP_STATUS_PHRASES = new Set([
  'NEARLY EXPIRED', 'ALMOST EXPIRED', 'NEARLY EXPIRING', 'ALMOST EXPIRING',
  'ABOUT TO EXPIRE', 'CLOSE TO EXPIRY', 'NEAR EXPIRY', 'ALMOST EXPIRY',
  'ALMOST USED', 'NEARLY USED',
]);

/** words that can follow a nationality on the info line but are NEVER part
 *  of it — status vocabulary + near-expiry wording ("BURUNDI NEARLY" bug). */
const NATIONALITY_STOP_WORDS = new Set([
  ...ICP_STATUS_TOKENS,
  'NEARLY', 'ALMOST', 'ABOUT', 'CLOSE', 'TO', 'EXPIRE', 'EXPIRES',
  'EXPIRING', 'EXPIRY', 'RENEW', 'RENEWAL', 'CANCEL', 'PENDING',
]);

/** Nationalities commonly seen on ICP listings (uppercase, trimmed). The
 *  parser prefers the LONGEST known match so multi-word nationalities
 *  (SRI LANKA, SOUTH AFRICA, UNITED KINGDOM…) survive, while unknown
 *  trailing status wording is dropped. */
const KNOWN_NATIONALITIES = new Set([
  'AFGHANISTAN', 'ALBANIA', 'ALGERIA', 'ANDORRA', 'ANGOLA', 'ARGENTINA', 'ARMENIA',
  'AUSTRALIA', 'AUSTRIA', 'AZERBAIJAN', 'BAHRAIN', 'BANGLADESH', 'BELARUS', 'BELGIUM',
  'BENIN', 'BHUTAN', 'BOSNIA AND HERZEGOVINA', 'BOTSWANA', 'BRAZIL', 'BULGARIA',
  'BURKINA FASO', 'BURUNDI', 'CAMBODIA', 'CAMEROON', 'CANADA',
  'CENTRAL AFRICAN REPUBLIC', 'CHAD', 'CHILE', 'CHINA', 'COLOMBIA', 'COMOROS',
  'CONGO', 'DEMOCRATIC REPUBLIC OF CONGO', 'COSTA RICA', 'COTE D\u2019IVOIRE',
  'COTE D\'IVOIRE', 'IVORY COAST', 'CROATIA', 'CUBA', 'CYPRUS', 'CZECH REPUBLIC',
  'DENMARK', 'DJIBOUTI', 'DOMINICAN REPUBLIC', 'ECUADOR', 'EGYPT', 'EL SALVADOR',
  'EQUATORIAL GUINEA', 'ERITREA', 'ESTONIA', 'ESWATINI', 'SWAZILAND', 'ETHIOPIA',
  'FIJI', 'FINLAND', 'FRANCE', 'GABON', 'GAMBIA', 'GEORGIA', 'GERMANY', 'GHANA',
  'GREECE', 'GUINEA', 'GUINEA-BISSAU', 'GUYANA', 'HAITI', 'HONDURAS', 'HONG KONG',
  'HUNGARY', 'ICELAND', 'INDIA', 'INDONESIA', 'IRAN', 'IRAQ', 'IRELAND', 'ISRAEL',
  'ITALY', 'JAMAICA', 'JAPAN', 'JORDAN', 'KAZAKHSTAN', 'KENYA', 'KIRIBATI',
  'KUWAIT', 'KYRGYZSTAN', 'LAOS', 'LATVIA', 'LEBANON', 'LESOTHO', 'LIBERIA',
  'LIBYA', 'LITHUANIA', 'LUXEMBOURG', 'MACAU', 'MADAGASCAR', 'MALAWI', 'MALAYSIA',
  'MALDIVES', 'MALI', 'MALTA', 'MAURITANIA', 'MAURITIUS', 'MEXICO', 'MOLDOVA',
  'MONACO', 'MONGOLIA', 'MONTENEGRO', 'MOROCCO', 'MOZAMBIQUE', 'MYANMAR',
  'NAMIBIA', 'NAURU', 'NEPAL', 'NETHERLANDS', 'HOLLAND', 'NEW ZEALAND',
  'NICARAGUA', 'NIGER', 'NIGERIA', 'NORTH KOREA', 'NORTH MACEDONIA', 'MACEDONIA',
  'NORWAY', 'OMAN', 'PAKISTAN', 'PALAU', 'PALESTINE', 'PANAMA', 'PAPUA NEW GUINEA',
  'PARAGUAY', 'PERU', 'PHILIPPINES', 'POLAND', 'PORTUGAL', 'QATAR', 'ROMANIA',
  'RUSSIA', 'RWANDA', 'SAMOA', 'SAUDI ARABIA', 'SENEGAL', 'SERBIA', 'SEYCHELLES',
  'SIERRA LEONE', 'SINGAPORE', 'SLOVAKIA', 'SLOVENIA', 'SOMALIA', 'SOUTH AFRICA',
  'SOUTH KOREA', 'KOREA', 'SOUTH SUDAN', 'SPAIN', 'SRI LANKA', 'SUDAN', 'SURINAME',
  'SWEDEN', 'SWITZERLAND', 'SYRIA', 'TAIWAN', 'TAJIKISTAN', 'TANZANIA', 'THAILAND',
  'TIMOR-LESTE', 'TOGO', 'TONGA', 'TRINIDAD AND TOBAGO', 'TUNISIA', 'TURKEY',
  'TURKMENISTAN', 'TUVALU', 'UGANDA', 'UKRAINE', 'UNITED ARAB EMIRATES',
  'UNITED KINGDOM', 'UK', 'BRITAIN', 'GREAT BRITAIN', 'ENGLAND', 'SCOTLAND',
  'UNITED STATES', 'USA', 'US', 'AMERICA', 'URUGUAY', 'UZBEKISTAN', 'VANUATU',
  'VATICAN', 'VENEZUELA', 'VIETNAM', 'YEMEN', 'ZAMBIA', 'ZIMBABWE',
]);

const ARABIC_RE = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;

const UNIFIED_RE = /^unified\s*(?:number|no\.?|id)?\s*[:\-]?\s*(\S+)\s*$/i;

/** Parse a date token → YYYY-MM-DD (null when it merely looks like a date but
 *  cannot be resolved — those become "Invalid date" errors per PRD §4.3). */
function parseDateToken(token: string): string | null | 'invalid' {
  const t = token.trim();
  // dd MMM yyyy / ddMMMyyyy
  const named = t.match(/^(\d{1,2})\s*([A-Za-z]{3,9})\.?\s*,?\s*(\d{2,4})$/);
  if (named) {
    const mo = MONTHS[named[2].toLowerCase()];
    if (!mo) return 'invalid';
    const day = Number(named[1]);
    let year = Number(named[3]);
    if (year < 100) year += 2000;
    return validYMD(day, mo, year);
  }
  // yyyy-mm-dd
  const iso = t.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (iso) return validYMD(Number(iso[3]), Number(iso[2]), Number(iso[1]));
  // dd/mm/yyyy · dd-mm-yyyy · dd.mm.yyyy (also 2-digit years)
  const dmy = t.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})$/);
  if (dmy) {
    const day = Number(dmy[1]);
    const mo = Number(dmy[2]);
    let year = Number(dmy[3]);
    if (year < 100) year += 2000;
    return validYMD(day, mo, year);
  }
  // date-like but unparseable (e.g. 32/13/2027, 99.99.99)
  if (/^\d{1,4}[\/\-.]\d{1,2}[\/\-.]\d{1,4}$/.test(t)) return 'invalid';
  return null;
}

const validYMD = (day: number, month: number, year: number): string | 'invalid' => {
  if (month < 1 || month > 12 || day < 1 || day > 31 || year < 1900 || year > 2999) return 'invalid';
  const probe = new Date(year, month - 1, day);
  if (probe.getDate() !== day || probe.getMonth() !== month - 1) return 'invalid';
  return `${year}-${pad2(month)}-${pad2(day)}`;
};

/** Split the info line (profession + date + nationality + status) into parts. */
function parseInfoLine(line: string): {
  profession: string | null;
  date: string | null;
  invalidDate: boolean;
  nationality: string | null;
  icpStatus: string | null;
} {
  const tokens = line.split(/\s{1,}/).filter(Boolean);
  let date: string | null = null;
  let invalidDate = false;
  let dateIdx = -1;

  // the date is usually a standalone token; "30 Jan 2027" spans three tokens
  for (let i = 0; i < tokens.length; i++) {
    const three = i + 2 < tokens.length ? `${tokens[i]} ${tokens[i + 1]} ${tokens[i + 2]}` : null;
    if (three) {
      const r = parseDateToken(three);
      if (r && r !== 'invalid') { date = r; dateIdx = i; break; }
    }
    const r = parseDateToken(tokens[i]);
    if (r && r !== 'invalid') { date = r; dateIdx = i; break; }
    if (r === 'invalid') { invalidDate = true; dateIdx = i; break; }
  }

  const before = dateIdx > 0 ? tokens.slice(0, dateIdx) : [];
  let after = dateIdx >= 0 ? tokens.slice(dateIdx + 1) : tokens;

  // status = trailing token(s): try the longest status phrase first ("NEARLY
  // EXPIRED"), then the classic single status word ("USED")
  let icpStatus: string | null = null;
  for (let len = Math.min(3, after.length); len >= 1; len--) {
    const tail = after.slice(after.length - len).join(' ').toUpperCase();
    if (ICP_STATUS_PHRASES.has(tail) || (len === 1 && ICP_STATUS_TOKENS.includes(tail))) {
      icpStatus = tail;
      after = after.slice(0, after.length - len);
      break;
    }
  }

  // nationality = the LONGEST known nationality starting right after the
  // date (3 → 1 tokens), so "SRI LANKA" survives while status wording like
  // "BURUNDI NEARLY" is trimmed to "BURUNDI". Unknown single ALL-CAPS words
  // still pass through (minus stop words).
  let nationality: string | null = null;
  for (let len = Math.min(3, after.length); len >= 1 && !nationality; len--) {
    const candidate = after.slice(0, len).join(' ').toUpperCase();
    if (KNOWN_NATIONALITIES.has(candidate)) {
      nationality = after.slice(0, len).join(' ');
      after = after.slice(len);
    }
  }
  if (!nationality && after.length) {
    const first = after[0].toUpperCase();
    if (/^[A-Z][A-Z'\u2019()\-]*$/.test(after[0]) && !NATIONALITY_STOP_WORDS.has(first)
        && first !== icpStatus) {
      nationality = after.shift()!;
    }
  }

  const profession = before.join(' ').trim();
  return {
    profession: profession || null,
    date,
    invalidDate,
    nationality,
    icpStatus,
  };
}

/** Parse a full ICP paste (any number of records) into preview rows. */
export function parseIcpPasteText(text: string): IcpParsedRow[] {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0);
  const rows: IcpParsedRow[] = [];

  // locate every "Unified Number" marker — each starts a record
  const unifiedIdx: number[] = [];
  lines.forEach((l, i) => { if (UNIFIED_RE.test(l)) unifiedIdx.push(i); });

  unifiedIdx.forEach((u, k) => {
    const start = k === 0 ? 0 : unifiedIdx[k - 1] + 2; // skip prev info line
    const nameLines = lines.slice(start, u);
    const infoLine = u + 1 < lines.length && !UNIFIED_RE.test(lines[u + 1]) ? lines[u + 1] : null;
    rows.push(buildRow(nameLines, lines[u], infoLine));
  });

  // name lines with NO unified marker at all → one flagged row (manual review)
  if (unifiedIdx.length === 0 && lines.length > 0) {
    rows.push(buildRow(lines, null, null));
  }
  return rows;
}

function buildRow(nameLines: string[], unifiedLine: string | null, infoLine: string | null): IcpParsedRow {
  const warnings: string[] = [];
  const errors: string[] = [];

  const arabicParts = nameLines.filter((l) => ARABIC_RE.test(l));
  const englishParts = nameLines.filter((l) => !ARABIC_RE.test(l));
  const employee_name = englishParts.join(' ').replace(/\s{2,}/g, ' ').trim();
  const arabic_name = arabicParts.join(' ').trim() || null;

  const unified_number = unifiedLine?.match(UNIFIED_RE)?.[1] ?? '';

  let profession: string | null = null;
  let date: string | null = null;
  let nationality: string | null = null;
  let icpStatus: string | null = null;
  if (infoLine) {
    const info = parseInfoLine(infoLine);
    profession = info.profession;
    date = info.date;
    nationality = info.nationality;
    icpStatus = info.icpStatus;
    if (info.invalidDate) errors.push('Invalid date — correct it in the paste and parse again');
  }

  if (!employee_name) warnings.push('Worker name not found — fill it in before importing');
  if (!unified_number) warnings.push('Missing Unified Number — flagged for manual review');
  if (!date && !errors.length) warnings.push('Missing expiry date — imported without expiry alerts');
  if (!nationality) warnings.push('Missing nationality');

  return {
    employee_name,
    arabic_name,
    unified_number,
    profession,
    actual_icp_expiry_date: date,
    nationality,
    icp_status: icpStatus,
    warnings,
    errors,
    raw: [nameLines.join('\n'), unifiedLine, infoLine].filter(Boolean).join('\n'),
  };
}

// ---------------------------------------------------------------------------
// Nationality hygiene + the TOTAL EXPENSES formula (ILOE + WHI + ICP + FINES)
// ---------------------------------------------------------------------------

/** trailing status wording that is never part of a nationality — e.g. the
 *  ICP listing's "BURUNDI NEARLY" / "BURUNDI NEARLY EXPIRED". */
const NATIONALITY_STRIP_RE = new RegExp(
  `\\s+(?:${[
    ...ICP_STATUS_TOKENS,
    'NEARLY', 'ALMOST', 'ABOUT', 'CLOSE', 'EXPIRE', 'EXPIRES', 'EXPIRING',
    'EXPIRY', 'RENEW', 'RENEWAL', 'CANCEL', 'PENDING',
  ].join('|')})\\s*$`,
  'i',
);

/** Strip status wording a stored nationality picked up from the ICP listing
 *  ("BURUNDI NEARLY" → "BURUNDI"). Applied on every save path + when older
 *  demo rows are healed from localStorage. */
export function cleanIcpNationality(v: string | null | undefined): string | null {
  if (!v) return null;
  let out = String(v).replace(/\s{2,}/g, ' ').trim();
  for (;;) {
    const next = out.replace(NATIONALITY_STRIP_RE, '').trim();
    if (next === out) break;
    out = next;
  }
  return out || null;
}

/** TOTAL = ILOE + WHI + ICP fee + FINES (each optional; null when ALL four
 *  components are empty). Single source of truth for the sheet, dialogs and
 *  exports — the data layer persists the same value on every save. */
export function icpTotal(
  r: Pick<IcpTrackingRecord, 'iloe' | 'whi' | 'icp_fee' | 'fines'>,
): number | null {
  const parts = [r.iloe, r.whi, r.icp_fee, r.fines]
    .filter((v): v is number => v != null && !Number.isNaN(v));
  if (parts.length === 0) return null;
  return parts.reduce((sum, v) => sum + v, 0);
}

// ---------------------------------------------------------------------------
// Excel row mapping (PRD §4.1 option 3 — Import Excel File)
// ---------------------------------------------------------------------------

const normKey = (k: string): string => k.toLowerCase().replace(/[^a-z0-9]/g, '');

/** header aliases → canonical fields (normalized matching, order-insensitive) */
const HEADER_MAP: Record<string, string> = {
  workersname: 'employee_name', name: 'employee_name', employeename: 'employee_name', worker: 'employee_name',
  arabicname: 'arabic_name', nameinarabic: 'arabic_name',
  actualicpexpiry: 'actual_icp_expiry_date', actualicpexpirydate: 'actual_icp_expiry_date',
  icpexpiry: 'actual_icp_expiry_date', icpexpirydate: 'actual_icp_expiry_date',
  expiry: 'actual_icp_expiry_date', expirydate: 'actual_icp_expiry_date',
  uid: 'unified_number', uidnumber: 'unified_number', unifiednumber: 'unified_number',
  unifiedno: 'unified_number', unified: 'unified_number',
  nationality: 'nationality', country: 'nationality',
  icpstatus: 'icp_status',
  profession: 'profession', visa: 'profession', visatype: 'profession',
  branch: 'branch', classname: 'class', class: 'class',
  iloe: 'iloe', whi: 'whi',
  icpfee: 'icp_fee', icp: 'icp_fee',
  fines: 'fines', fine: 'fines',
  icpid: 'icp_id', icpidnumber: 'icp_id',
  totalexpenses: 'total_expenses', expenses: 'total_expenses', totalexpense: 'total_expenses',
};

function toStr(v: unknown): string {
  if (v == null) return '';
  if (v instanceof Date) return '';
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : String(v);
  if (typeof v === 'boolean') return v ? 'Yes' : 'No';
  return String(v).trim();
}

/** Excel serial date (1900 system) → YYYY-MM-DD */
function serialToYMD(serial: number): string {
  const ms = Date.UTC(1899, 11, 30) + Math.round(serial) * 86400000;
  return new Date(ms).toISOString().slice(0, 10);
}

/** Accepts Date objects, Excel serials and dd/mm/yyyy | yyyy-mm-dd strings. */
function excelDate(v: unknown): string | null {
  if (v == null || v === '') return null;
  if (v instanceof Date && !Number.isNaN(v.getTime())) return toYMD(v);
  if (typeof v === 'number' && Number.isFinite(v)) {
    if (v >= 20000 && v <= 60000) return serialToYMD(v);
    return null;
  }
  const r = parseDateToken(toStr(v));
  return r && r !== 'invalid' ? r : null;
}

const toNum = (v: unknown): number | null => {
  const s = toStr(v).replace(/[, ]/g, '');
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
};

/** Map one Excel/CSV row (original headers as keys) → a preview row. */
export function icpExcelRowToParsed(row: Record<string, unknown>): IcpParsedRow {
  const mapped: Record<string, unknown> = {};
  Object.entries(row).forEach(([k, v]) => {
    const field = HEADER_MAP[normKey(k)];
    if (field) mapped[field] = v;
  });

  const warnings: string[] = [];
  const employee_name = toStr(mapped.employee_name);
  const unified_number = toStr(mapped.unified_number);
  const date = excelDate(mapped.actual_icp_expiry_date);

  if (!employee_name) warnings.push('Worker name not found — fill it in before importing');
  if (!unified_number) warnings.push('Missing Unified Number — flagged for manual review');
  if (!date && mapped.actual_icp_expiry_date != null && toStr(mapped.actual_icp_expiry_date) !== '') {
    warnings.push('Expiry date could not be read — set it on the sheet after import');
  } else if (!date) {
    warnings.push('Missing expiry date — imported without expiry alerts');
  }

  return {
    employee_name,
    arabic_name: toStr(mapped.arabic_name) || null,
    unified_number,
    profession: toStr(mapped.profession) || null,
    actual_icp_expiry_date: date,
    nationality: toStr(mapped.nationality) || null,
    icp_status: toStr(mapped.icp_status).toUpperCase() || null,
    warnings,
    errors: [],
    raw: JSON.stringify(row).slice(0, 500),
  };
}

/** The paste instructions sample (PRD §4.2 example block). */
export const ICP_PASTE_SAMPLE = `EDDY DUSABERUGIRA
ايدى دوسابيروغيرا
Unified Number: 89011506
Visa Holder - Employment  30/01/2027  BURUNDI  USED`;
