'use client';

// ============================================================================
// PULSE Workforce OS — Bulk employee import (Excel / CSV / JSON)
// ----------------------------------------------------------------------------
// Everything the "Bulk Upload" dialog needs, kept UI-free so it can be tested
// on its own:
//   • the template definition (columns, aliases, example rows) — the SAME
//     definition builds the downloadable template files and parses uploads
//   • template downloads for the three formats (.xlsx / .csv / .json)
//   • parsers for each format (SheetJS for Excel, RFC-4180 CSV reader, JSON)
//   • row mapping + validation:
//       – Full Name is MANDATORY: a single empty name rejects the whole file
//       – duplicate / taken Employee IDs reject the whole file
//       – negative opening hours reject the whole file
//       – unknown sites/camps/bad dates become visible per-row warnings
// ============================================================================

import type { CampWithCount, DocumentStatus, EmployeeInput, SiteWithCount } from '@/lib/types';
import { fileExt, scanCellValues } from '@/lib/file-guard';

export type BulkFormat = 'excel' | 'csv' | 'json';

export const BULK_MAX_ROWS = 2000;

export const BULK_FORMATS: {
  id: BulkFormat;
  label: string;
  ext: string;
  accept: string;
  blurb: string;
}[] = [
  { id: 'excel', label: 'Excel', ext: '.xlsx', accept: '.xlsx', blurb: 'Microsoft Excel workbook (.xlsx, no macros)' },
  { id: 'csv', label: 'CSV', ext: '.csv', accept: '.csv', blurb: 'Comma-separated values (.csv)' },
  { id: 'json', label: 'JSON', ext: '.json', accept: '.json', blurb: 'Array of employee objects (.json)' },
];

// ---------------------------------------------------------------------------
// Template definition — single source of truth
// ---------------------------------------------------------------------------

export interface BulkColumnDef {
  /** canonical header used in the template files */
  header: string;
  /** normalized aliases also accepted when reading uploads */
  aliases: string[];
  required?: boolean;
  width: number; // Excel column width
}

export const BULK_TEMPLATE_COLUMNS: BulkColumnDef[] = [
  { header: 'Full Name', aliases: ['fullname', 'name', 'employeename', 'workername'], required: true, width: 24 },
  { header: 'Employee ID', aliases: ['employeeid', 'employeecode', 'staffid', 'workerid', 'code'], width: 15 },
  { header: 'Nationality', aliases: ['nationality', 'country'], width: 16 },
  { header: 'Date of Birth', aliases: ['dateofbirth', 'dob', 'birthday'], width: 14 },
  { header: 'Phone', aliases: ['phone', 'phonenumber', 'mobile', 'mobilenumber', 'contactnumber'], width: 16 },
  { header: 'Email', aliases: ['email', 'emailaddress'], width: 24 },
  { header: 'Emergency Contact', aliases: ['emergencycontact', 'emergencyphone', 'emergencynumber'], width: 16 },
  { header: 'Trade / Position', aliases: ['trade', 'position', 'jobtitle', 'designation', 'tradeorposition'], width: 18 },
  { header: 'Company', aliases: ['company', 'companyname'], width: 20 },
  { header: 'Join Date', aliases: ['joindate', 'joiningdate', 'datejoined', 'startdate'], width: 14 },
  { header: 'Passport Number', aliases: ['passportnumber', 'passportno'], width: 16 },
  { header: 'Passport Status', aliases: ['passportstatus'], width: 14 },
  { header: 'Emirates ID Number', aliases: ['emiratesidnumber', 'emiratesid', 'idnumber', 'eid'], width: 22 },
  { header: 'ID Status', aliases: ['idstatus', 'emiratesidstatus'], width: 12 },
  { header: 'Work Site', aliases: ['worksite', 'site', 'sitename', 'currentsite'], width: 24 },
  { header: 'Camp', aliases: ['camp', 'campname'], width: 22 },
  { header: 'Block', aliases: ['block', 'blocknumber', 'campblock'], width: 8 },
  { header: 'Room', aliases: ['room', 'roomnumber', 'camproom'], width: 8 },
  { header: 'Address', aliases: ['address', 'homeaddress', 'homecountryaddress'], width: 28 },
  { header: 'Opening Hours', aliases: ['openinghours', 'previoushours', 'historicalhours', 'previousworkinghours'], width: 13 },
  { header: 'Team Leader', aliases: ['teamleader', 'isteamleader', 'leader'], width: 12 },
];

/** Three realistic example rows (Employee ID left blank → auto-generated). */
export const BULK_TEMPLATE_ROWS: string[][] = [
  ['John Kamau Mwangi', '', 'Kenya', '1995-04-12', '+254712345678', 'john.kamau@example.com', '+254798765432', 'Steel Fixer', 'Arabian Shield Manpower', '2026-01-05', 'A1234567', 'Valid', '784-1995-1234567-1', 'Valid', 'Marina Heights Tower', 'Sonapur Labour Camp', 'B', '204', 'Nairobi, Kenya', '0', 'No'],
  ['Rahul Sharma', '', 'India', '1992-09-30', '+919876543210', 'rahul.sharma@example.com', '', 'Mason', 'Gulf Contracting LLC', '2026-02-15', 'N8765432', 'Valid', '784-1992-7654321-2', 'Valid', 'Red Coast Compound', 'Al Nahda Camp', 'C', '112', 'Kochi, Kerala, India', '1200', 'No'],
  ['Amina Yusuf', 'PUL-2026-450', 'Uganda', '1998-06-21', '+256700123456', '', '', 'Helper', '', '2026-03-01', '', 'N/A', '', 'N/A', 'NPC – Umm Al Quwain', 'Muweilah Workers Village', 'A', '7', 'Kampala, Uganda', '0', 'No'],
];

// ---------------------------------------------------------------------------
// Template downloads
// ---------------------------------------------------------------------------

function saveBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

export function templateFileName(format: BulkFormat): string {
  return `Pulse_Employee_Bulk_Template.${format === 'excel' ? 'xlsx' : format}`;
}

/** Builds and downloads the example/template file for the chosen format. */
export async function downloadBulkTemplate(format: BulkFormat): Promise<void> {
  const headers = BULK_TEMPLATE_COLUMNS.map((c) => c.header);

  if (format === 'excel') {
    const XLSX = await import('xlsx');
    const aoa = [headers, ...BULK_TEMPLATE_ROWS];
    const ws = XLSX.utils.aoa_to_sheet(aoa);
    ws['!cols'] = BULK_TEMPLATE_COLUMNS.map((c) => ({ wch: c.width }));
    const wb = XLSX.utils.book_new();
    wb.Props = { Title: 'PULSE — Employee bulk upload template', Subject: 'Fill one employee per row; Full Name is required' };
    XLSX.utils.book_append_sheet(wb, ws, 'Employees');
    XLSX.writeFile(wb, templateFileName('excel'));
    return;
  }

  if (format === 'csv') {
    const toCsvCell = (v: string) => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
    const lines = [headers.map(toCsvCell).join(','), ...BULK_TEMPLATE_ROWS.map((r) => r.map(toCsvCell).join(','))];
    // BOM keeps Excel happy with UTF-8
    saveBlob(new Blob(['\uFEFF' + lines.join('\r\n') + '\r\n'], { type: 'text/csv;charset=utf-8' }), templateFileName('csv'));
    return;
  }

  const rows = BULK_TEMPLATE_ROWS.map((r) => {
    const o: Record<string, string> = {};
    headers.forEach((h, i) => { o[h] = r[i] ?? ''; });
    return o;
  });
  saveBlob(
    new Blob([JSON.stringify(rows, null, 2)], { type: 'application/json' }),
    templateFileName('json'),
  );
}

// ---------------------------------------------------------------------------
// Parsers — each returns rows keyed by their ORIGINAL headers
// ---------------------------------------------------------------------------

/** RFC-4180-ish CSV reader: quoted fields, embedded commas/quotes/newlines. */
export function parseCsv(text: string): Record<string, string>[] {
  const records: string[][] = [];
  let field = '';
  let record: string[] = [];
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += c;
    } else if (c === '"') {
      inQuotes = true;
    } else if (c === ',') {
      record.push(field); field = '';
    } else if (c === '\n') {
      record.push(field); records.push(record); field = ''; record = [];
    } else if (c === '\r') {
      if (text[i + 1] !== '\n') { record.push(field); records.push(record); field = ''; record = []; }
    } else field += c;
  }
  if (field !== '' || record.length > 0) { record.push(field); records.push(record); }

  const nonEmpty = records.filter((r) => r.some((f) => f.trim() !== ''));
  if (nonEmpty.length === 0) return [];
  const headers = nonEmpty[0].map((h) => h.trim());
  return nonEmpty.slice(1).map((r) => {
    const o: Record<string, string> = {};
    headers.forEach((h, i) => { if (h) o[h] = (r[i] ?? '').trim(); });
    return o;
  });
}

function parseJsonRows(text: string): Record<string, unknown>[] {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('The JSON file is not valid JSON — check for missing commas or quotes and try again.');
  }
  const arr = Array.isArray(data)
    ? data
    : data && typeof data === 'object' && Array.isArray((data as { employees?: unknown }).employees)
      ? (data as { employees: unknown[] }).employees
      : null;
  if (!arr) {
    throw new Error('The JSON file must contain an array of employee objects (or an object with an "employees" array).');
  }
  if (arr.some((x) => typeof x !== 'object' || x === null || Array.isArray(x))) {
    throw new Error('Every entry in the JSON file must be an object — one object per employee.');
  }
  return arr as Record<string, unknown>[];
}

async function parseExcelRows(bytes: Uint8Array): Promise<Record<string, unknown>[]> {
  const XLSX = await import('xlsx');
  const wb = XLSX.read(bytes, { type: 'array', cellDates: true });
  if (wb.SheetNames.length === 0) {
    throw new Error('The Excel workbook contains no sheets — nothing to import.');
  }
  const ws = wb.Sheets[wb.SheetNames[0]];
  const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(ws, { defval: '', raw: true });
  return rows;
}

// ---------------------------------------------------------------------------
// Value coercion helpers
// ---------------------------------------------------------------------------

const normKey = (k: string): string => k.toLowerCase().replace(/[^a-z0-9]/g, '');

function toStr(v: unknown): string {
  if (v == null) return '';
  if (v instanceof Date) return '';
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : String(v).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
  if (typeof v === 'boolean') return v ? 'Yes' : 'No';
  return String(v).trim();
}

function toYMD(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** Excel serial date (1900 system) → YYYY-MM-DD */
function serialToYMD(serial: number): string {
  const ms = Date.UTC(1899, 11, 30) + Math.round(serial) * 86400000;
  return new Date(ms).toISOString().slice(0, 10);
}

/** Accepts YYYY-MM-DD, DD/MM/YYYY, DD-MM-YYYY, YYYY/MM/DD (and Excel serials). */
function normalizeDate(v: unknown): { value: string | null; invalid: boolean } {
  if (v == null || v === '') return { value: null, invalid: false };
  if (v instanceof Date && !Number.isNaN(v.getTime())) return { value: toYMD(v), invalid: false };
  if (typeof v === 'number' && Number.isFinite(v)) {
    if (v >= 20000 && v <= 60000) return { value: serialToYMD(v), invalid: false };
    return { value: null, invalid: true };
  }
  const s = String(v).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return { value: s, invalid: false };
  if (/^\d{4}\/\d{2}\/\d{2}$/.test(s)) return { value: s.replace(/\//g, '-'), invalid: false };
  const m = /^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{4})$/.exec(s);
  if (m) {
    // day-first (regional standard); a first part > 12 is definitely a day,
    // a second part > 12 means the file used month-first
    let d = Number(m[1]); let mo = Number(m[2]);
    if (mo > 12 && d <= 12) { const t = d; d = mo; mo = t; }
    const y = Number(m[3]);
    if (mo >= 1 && mo <= 12 && d >= 1 && d <= 31) {
      const p = (n: number) => String(n).padStart(2, '0');
      return { value: `${y}-${p(mo)}-${p(d)}`, invalid: false };
    }
  }
  return { value: null, invalid: true };
}

function normalizeStatus(v: string): { value: DocumentStatus | null; invalid: boolean } {
  const s = v.trim().toLowerCase();
  if (s === '') return { value: null, invalid: false };
  if (s === 'valid') return { value: 'Valid', invalid: false };
  if (s === 'expired') return { value: 'Expired', invalid: false };
  if (s === 'n/a' || s === 'na' || s === 'none') return { value: 'N/A', invalid: false };
  return { value: null, invalid: true };
}

function normalizeLeader(v: string): { value: boolean; invalid: boolean } {
  const s = v.trim().toLowerCase();
  if (s === '') return { value: false, invalid: false };
  if (['yes', 'y', 'true', '1'].includes(s)) return { value: true, invalid: false };
  if (['no', 'n', 'false', '0'].includes(s)) return { value: false, invalid: false };
  return { value: false, invalid: true };
}

function normalizeOpeningHours(v: string): { value: number | null; invalid: boolean; negative: boolean } {
  const s = v.trim();
  if (s === '') return { value: null, invalid: false, negative: false };
  const n = Number(s);
  if (!Number.isFinite(n)) return { value: null, invalid: true, negative: false };
  if (n < 0) return { value: null, invalid: false, negative: true };
  if (n > 9999999999.99) return { value: null, invalid: true, negative: false };
  return { value: Math.round(n * 100) / 100, invalid: false, negative: false };
}

// ---------------------------------------------------------------------------
// Row mapping + validation
// ---------------------------------------------------------------------------

export interface BulkRowResult {
  /** human row number as shown in a spreadsheet (header = row 1) */
  rowNo: number;
  input: EmployeeInput;
  /** resolved display names for the review table */
  siteName: string | null;
  campName: string | null;
  warnings: string[];
}

export interface BulkValidation {
  ok: boolean;
  rows: BulkRowResult[];
  /** blocking problems — any one rejects the whole file */
  blocking: string[];
  /** columns present in the file but not recognised */
  ignoredColumns: string[];
}

export interface BulkMapContext {
  /** sites an upload may assign (already access-scoped by the caller) */
  sites: SiteWithCount[];
  camps: CampWithCount[];
  /** existing employee codes, lowercase */
  existingCodes: Set<string>;
  /** 2 for Excel/CSV (data starts on row 2), 1 for JSON */
  rowOffset: number;
}

export function mapAndValidateBulkRows(
  rawRows: Record<string, unknown>[],
  ctx: BulkMapContext,
): BulkValidation {
  const blocking: string[] = [];
  const ignored = new Set<string>();
  const siteByName = new Map(ctx.sites.map((s) => [s.name.trim().toLowerCase(), s] as const));
  const campByName = new Map(ctx.camps.map((c) => [c.name.trim().toLowerCase(), c] as const));

  // resolve the file's headers against our column definition — the UNION of
  // every row's keys, because JSON objects may carry different fields per
  // entry (Excel/CSV rows all share the same header row)
  const allKeys = new Set<string>();
  for (const row of rawRows) {
    for (const key of Object.keys(row)) allKeys.add(key);
  }
  const headerMap = new Map<string, string>(); // original header → canonical header
  const canonicalKeys = new Map<string, BulkColumnDef>(); // canonical → def
  for (const original of allKeys) {
    const norm = normKey(original);
    const def = BULK_TEMPLATE_COLUMNS.find((c) => [c.header, ...c.aliases].some((a) => normKey(a) === norm));
    if (def) {
      headerMap.set(original, def.header);
      canonicalKeys.set(def.header, def);
    } else if (norm !== '') {
      ignored.add(original);
    }
  }

  if (!canonicalKeys.has('Full Name')) {
    blocking.push(
      'The file is missing the required "Full Name" column. Download the template, keep its header row, and put every employee on their own row.',
    );
    return { ok: false, rows: [], blocking, ignoredColumns: [...ignored] };
  }

  if (rawRows.length === 0) {
    blocking.push('The file has no data rows — add one employee per row under the header row.');
    return { ok: false, rows: [], blocking, ignoredColumns: [] };
  }
  if (rawRows.length > BULK_MAX_ROWS) {
    blocking.push(`The file has ${rawRows.length} rows — bulk upload is limited to ${BULK_MAX_ROWS} employees per file. Split the file into smaller parts.`);
    return { ok: false, rows: [], blocking, ignoredColumns: [] };
  }

  const seenCodes = new Map<string, number>(); // lowercase code → first row
  const rows: BulkRowResult[] = [];
  const missingNames: number[] = [];

  rawRows.forEach((raw, idx) => {
    const rowNo = idx + ctx.rowOffset;
    const values = new Map<string, unknown>();
    for (const [original, value] of Object.entries(raw)) {
      const canonical = headerMap.get(original);
      if (canonical) values.set(canonical, value);
    }

    // completely empty rows are skipped silently
    const anyValue = [...values.values()].some((v) => toStr(v) !== '');
    if (!anyValue) return;

    const warnings: string[] = [];
    const str = (header: string): string => toStr(values.get(header) ?? '');

    // ---- mandatory name ---------------------------------------------------
    const name = str('Full Name');
    if (name === '') {
      missingNames.push(rowNo);
      return; // collected below — one empty name rejects the whole file
    }

    // ---- manual employee code ---------------------------------------------
    let employeeCode: string | null = null;
    const rawCode = str('Employee ID');
    if (rawCode !== '') {
      employeeCode = rawCode;
      const lower = rawCode.toLowerCase();
      const prev = seenCodes.get(lower);
      if (prev != null) {
        blocking.push(`Employee ID "${rawCode}" appears twice (rows ${prev} and ${rowNo}) — every ID must be unique, or left blank to auto-generate.`);
      } else {
        seenCodes.set(lower, rowNo);
        if (ctx.existingCodes.has(lower)) {
          blocking.push(`Employee ID "${rawCode}" (row ${rowNo}) is already used by an existing employee — remove it from the file or use another ID.`);
        }
      }
    }

    // ---- dates --------------------------------------------------------------
    const dob = normalizeDate(values.get('Date of Birth'));
    if (dob.invalid) warnings.push(`Date of Birth "${str('Date of Birth')}" is not a valid date — it was left blank (use YYYY-MM-DD).`);
    const join = normalizeDate(values.get('Join Date'));
    if (join.invalid) warnings.push(`Join Date "${str('Join Date')}" is not a valid date — it was left blank (use YYYY-MM-DD).`);

    // ---- statuses -------------------------------------------------------------
    const pStatus = normalizeStatus(str('Passport Status'));
    if (pStatus.invalid) warnings.push(`Passport Status "${str('Passport Status')}" was not understood — use Valid, Expired or N/A.`);
    const idStatus = normalizeStatus(str('ID Status'));
    if (idStatus.invalid) warnings.push(`ID Status "${str('ID Status')}" was not understood — use Valid, Expired or N/A.`);

    // ---- site / camp by exact name ---------------------------------------------
    const siteNameIn = str('Work Site');
    let siteId: string | null = null;
    if (siteNameIn !== '') {
      const site = siteByName.get(siteNameIn.toLowerCase());
      if (site && site.is_active) siteId = site.id;
      else warnings.push(`Work Site "${siteNameIn}" was not found — the employee will be added without a site (idle).`);
    }
    const campNameIn = str('Camp');
    let campId: string | null = null;
    if (campNameIn !== '') {
      const camp = campByName.get(campNameIn.toLowerCase());
      if (camp && camp.is_active) campId = camp.id;
      else warnings.push(`Camp "${campNameIn}" was not found — the accommodation was left blank.`);
    }
    const block = campId ? (str('Block') || null) : null;
    const room = campId ? (str('Room') || null) : null;

    // ---- opening hours -----------------------------------------------------------
    const opening = normalizeOpeningHours(str('Opening Hours'));
    if (opening.negative) {
      blocking.push(`Row ${rowNo}: Opening Hours for ${name} cannot be negative.`);
    } else if (opening.invalid) {
      warnings.push(`Opening Hours "${str('Opening Hours')}" is not a number — it was set to 0.`);
    }

    // ---- team leader ----------------------------------------------------------------
    const leader = normalizeLeader(str('Team Leader'));
    if (leader.invalid) warnings.push(`Team Leader "${str('Team Leader')}" was not understood — treated as No (use Yes or No).`);
    if (leader.value && !siteId) {
      warnings.push('Team Leader without a resolvable work site — the leader flag is saved without a site assignment.');
    }

    rows.push({
      rowNo,
      input: {
        full_name: name,
        employee_code: employeeCode,
        nationality: str('Nationality') || null,
        date_of_birth: dob.value,
        phone: str('Phone') || null,
        email: str('Email') || null,
        address: str('Address') || null,
        emergency_contact: str('Emergency Contact') || null,
        position: str('Trade / Position') || null,
        join_date: join.value,
        company_name: str('Company') || null,
        passport_number: str('Passport Number') || null,
        passport_status: pStatus.value,
        id_number: str('Emirates ID Number') || null,
        id_status: idStatus.value,
        current_site_id: siteId,
        camp_id: campId,
        camp_block: block,
        camp_room: room,
        photo: null,
        is_team_leader: leader.value,
        team_leader_site_id: leader.value ? siteId : null,
        opening_hours: opening.value,
        trade_id: null,
        salary_role: 'standard',
      },
      siteName: siteId ? (ctx.sites.find((s) => s.id === siteId)?.name ?? null) : (siteNameIn || null),
      campName: campId ? (ctx.camps.find((c) => c.id === campId)?.name ?? null) : (campNameIn || null),
      warnings,
    });
  });

  if (missingNames.length > 0) {
    const shown = missingNames.slice(0, 25).join(', ');
    blocking.push(
      `${missingNames.length} row${missingNames.length === 1 ? '' : 's'} ${missingNames.length === 1 ? 'has' : 'have'} an empty Full Name (row${missingNames.length === 1 ? '' : 's'} ${shown}${missingNames.length > 25 ? '…' : ''}). Full Name is mandatory — the whole file was rejected and nothing was added. Fill in every name and upload again.`,
    );
  }

  if (rows.length === 0 && blocking.length === 0) {
    blocking.push('The file has no usable employee rows — every row is empty.');
  }

  return {
    ok: blocking.length === 0,
    rows,
    blocking,
    ignoredColumns: [...ignored],
  };
}

// ---------------------------------------------------------------------------
// The full import pipeline (guard → parse → map), used by the dialog
// ---------------------------------------------------------------------------

export interface BulkParseOutcome {
  ok: boolean;
  /** rejection message (ok === false) */
  error?: string;
  validation?: BulkValidation;
}

export async function runBulkImportPipeline(
  file: File,
  format: BulkFormat,
  guard: { ok: boolean; threat?: string; text?: string; bytes?: Uint8Array },
  ctx: BulkMapContext,
): Promise<BulkParseOutcome> {
  if (!guard.ok) return { ok: false, error: guard.threat ?? 'The file did not pass the security scan.' };

  const ext = fileExt(file.name);
  const expectedExt = format === 'excel' ? 'xlsx' : format;
  if (ext !== expectedExt) {
    const fmtLabel = BULK_FORMATS.find((f) => f.id === format)?.label ?? format;
    return {
      ok: false,
      error: `You selected the ${fmtLabel} format, but the chosen file is a ".${ext || '?'}" file. Pick the matching format first, or upload a .${expectedExt} file.`,
    };
  }

  try {
    let rawRows: Record<string, unknown>[];
    if (format === 'excel') {
      rawRows = await parseExcelRows(guard.bytes ?? new Uint8Array(0));
    } else if (format === 'csv') {
      rawRows = parseCsv(guard.text ?? '');
    } else {
      rawRows = parseJsonRows(guard.text ?? '');
    }

    // screen every cell value for formula / DDE injection before mapping
    const cellValues: string[] = [];
    for (const row of rawRows.slice(0, BULK_MAX_ROWS + 50)) {
      for (const v of Object.values(row)) {
        if (v != null && typeof v !== 'object') cellValues.push(String(v));
        if (cellValues.length > 50000) break;
      }
    }
    const cellThreat = scanCellValues(cellValues);
    if (cellThreat) return { ok: false, error: cellThreat };

    const validation = mapAndValidateBulkRows(rawRows, ctx);
    if (!validation.ok) return { ok: false, error: validation.blocking.join(' '), validation };
    return { ok: true, validation };
  } catch (err) {
    if (err instanceof Error && /did not pass|security/i.test(err.message)) return { ok: false, error: err.message };
    return {
      ok: false,
      error: err instanceof Error
        ? `The file could not be read as a ${BULK_FORMATS.find((f) => f.id === format)?.label} import: ${err.message}`
        : 'The file could not be read.',
    };
  }
}
