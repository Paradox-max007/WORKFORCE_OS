'use client';

// ============================================================================
// PULSE Workforce OS — Upload security guard (virus / malware screening)
// ----------------------------------------------------------------------------
// EVERY file that enters the system (bulk employee imports, document vault
// uploads, timesheet Excels, logos, cancellation papers…) passes through
// scanUploadedFile() BEFORE it is read, parsed or stored. The guard runs a
// layered client-side screening:
//
//   1. Size + filename checks   — byte limits, double extensions, path
//                                traversal, hidden-unicode tricks
//   2. Magic-byte verification — the file content must match what the name
//                                claims (.xlsx must be a real ZIP, images
//                                must carry real image signatures…)
//   3. Deep container scan     — .xlsx workbooks are unzipped and inspected:
//                                VBA macros, ActiveX controls, embedded
//                                executables and encrypted payloads are
//                                rejected; legacy .xls OLE2 streams are
//                                screened for VBA project storage
//   4. Content screening        — text formats (CSV/JSON) must decode as text
//                                (no disguised binaries) and every cell value
//                                is checked for formula-injection / DDE /
//                                known malware launcher patterns
//
// It is deliberately strict: when something looks wrong the upload is refused
// with a clear reason. Nothing is ever "cleaned and continued".
// ============================================================================

/** What the upload is expected to be. */
export type UploadKind = 'xlsx' | 'excel' | 'csv' | 'json' | 'image' | 'pdf';

export interface FileGuardOptions {
  kind: UploadKind;
  /** hard byte limit — default 15 MB */
  maxBytes?: number;
  /** allowed file extensions (lowercase, without the dot) — default per kind */
  expectedExts?: string[];
}

export interface FileGuardResult {
  ok: boolean;
  /** human-readable rejection reason when ok === false */
  threat?: string;
  /** decoded text content (csv / json) — only when ok */
  text?: string;
  /** raw bytes — only when ok */
  bytes?: Uint8Array;
}

export const DEFAULT_MAX_UPLOAD_BYTES = 15 * 1024 * 1024;

const DEFAULT_EXTS: Record<UploadKind, string[]> = {
  xlsx: ['xlsx'],
  excel: ['xlsx', 'xls'],
  csv: ['csv'],
  json: ['json'],
  image: ['jpg', 'jpeg', 'png', 'webp', 'gif'],
  pdf: ['pdf'],
};

// ---------------------------------------------------------------------------
// Filename screening
// ---------------------------------------------------------------------------

/** a second extension after a known document/image one — e.g. "crew.xlsx.exe" */
const DOUBLE_EXT_RE = /\.(xlsx|xls|csv|json|pdf|jpe?g|png|webp|gif)\.[a-z0-9]{1,8}$/i;
/** right-to-left override + other invisible directionality tricks used to hide extensions */
const HIDDEN_UNICODE_RE = /[\u202A-\u202E\u2066-\u2069]/;

function screenFileName(name: string): string | null {
  if (!name || name.trim() === '') return 'The file has no name.';
  if (name.length > 255) return 'The file name is suspiciously long.';
  if (/[\\/]/.test(name)) return 'The file name contains path separators — that is not allowed.';
  if (/[\x00-\x1F\x7F]/.test(name)) return 'The file name contains control characters — that is not allowed.';
  if (HIDDEN_UNICODE_RE.test(name)) {
    return 'The file name contains hidden directionality characters (a common malware disguise) — the upload was refused.';
  }
  if (DOUBLE_EXT_RE.test(name)) {
    return `The file has a double extension ("${name}") — this is a classic malware pattern. The upload was refused.`;
  }
  return null;
}

export function fileExt(name: string): string {
  return (/\.([a-z0-9]+)$/i.exec(name.trim())?.[1] ?? '').toLowerCase();
}

// ---------------------------------------------------------------------------
// Magic bytes
// ---------------------------------------------------------------------------

const PK_ZIP = [0x50, 0x4b];          // PK…  (xlsx = zip container)
const OLE2 = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]; // legacy Office (.xls, .doc)
const JPEG = [0xff, 0xd8, 0xff];
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const GIF = [0x47, 0x49, 0x46, 0x38]; // GIF8

function startsWith(bytes: Uint8Array, sig: number[]): boolean {
  return sig.every((b, i) => bytes[i] === b);
}

// ---------------------------------------------------------------------------
// ZIP / OOXML deep inspection (minimal central-directory reader)
// ---------------------------------------------------------------------------

/** Executable / script payloads that must never live inside a workbook. */
const DANGEROUS_ZIP_ENTRY = /\.(exe|dll|scr|bat|cmd|com|pif|vbs|vbe|js|jse|wsf|wsh|ps1|psm1|hta|cpl|jar|lnk|reg|msi|msp)$/i;
/** Folders the OOXML spec reserves for active content. */
const DANGEROUS_ZIP_PATH = /(xl\/)?(vbaProject\.bin|xl\/activeX\/|xl\/macrosheets\/|xl\/xlam|word\/vbaProject\.bin)/i;
/** Entries that mean the "workbook" is actually an encrypted container. */
const ENCRYPTED_ZIP_PATH = /(^|\/)(EncryptedPackage|encryptionInfo)$/i;

/**
 * Reads the central directory of a ZIP file and returns every entry name.
 * Returns null when the bytes are not a well-formed ZIP.
 */
export function zipEntryNames(bytes: Uint8Array): string[] | null {
  if (bytes.length < 22) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // End Of Central Directory record: signature 0x06054b50, searched from the
  // tail (a ZIP comment of up to 64 KB can follow it)
  let eocd = -1;
  const minIdx = Math.max(0, bytes.length - 22 - 65536);
  for (let i = bytes.length - 22; i >= minIdx; i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) return null;
  const count = dv.getUint16(eocd + 10, true);
  const cdOffset = dv.getUint32(eocd + 16, true);
  const names: string[] = [];
  let p = cdOffset;
  for (let i = 0; i < count; i++) {
    if (p + 46 > bytes.length || dv.getUint32(p, true) !== 0x02014b50) return null;
    const nameLen = dv.getUint16(p + 28, true);
    const extraLen = dv.getUint16(p + 30, true);
    const commentLen = dv.getUint16(p + 32, true);
    if (p + 46 + nameLen > bytes.length) return null;
    names.push(new TextDecoder().decode(bytes.subarray(p + 46, p + 46 + nameLen)));
    p += 46 + nameLen + extraLen + commentLen;
  }
  return names;
}

/** Screens the entries of an .xlsx ZIP container for active content. */
function screenZipEntries(names: string[]): string | null {
  const hasContentTypes = names.some((n) => n.toLowerCase() === '[content_types].xml');
  const hasWorkbook = names.some((n) => n.toLowerCase().startsWith('xl/workbook.xml'));
  const hasWorksheet = names.some((n) => n.toLowerCase().startsWith('xl/worksheet'));
  if (!hasContentTypes || !hasWorkbook) {
    return 'The file claims to be an Excel workbook, but its internal structure is not a valid OOXML package — it may be a disguised executable. The upload was refused.';
  }
  if (!hasWorksheet) {
    // a workbook with no sheet at all is not usable anyway; treat as invalid
    return 'The Excel workbook contains no worksheets — nothing to import.';
  }
  for (const name of names) {
    if (DANGEROUS_ZIP_ENTRY.test(name)) {
      return `The workbook contains a "${name}" entry — embedded executables or scripts are not accepted. The upload was refused.`;
    }
    if (DANGEROUS_ZIP_PATH.test(name)) {
      return 'The workbook contains macros or ActiveX content (vbaProject.bin / activeX) — macro-enabled files can carry viruses, so the upload was refused. Save the sheet as a plain .xlsx workbook (no macros) and try again.';
    }
    if (ENCRYPTED_ZIP_PATH.test(name)) {
      return 'The workbook is password-protected (encrypted). Remove the password and upload a plain .xlsx file.';
    }
  }
  return null;
}

/** Raw byte search (ASCII + UTF-16LE) — used to find VBA storage in OLE2 .xls. */
function containsAsciiOrUtf16(bytes: Uint8Array, needle: string): boolean {
  const ascii = new TextEncoder().encode(needle); // needle is ASCII → UTF-8 == ASCII bytes
  for (let i = 0; i + ascii.length <= bytes.length; i++) {
    let all = true;
    for (let j = 0; j < ascii.length; j++) { if (bytes[i + j] !== ascii[j]) { all = false; break; } }
    if (all) return true;
  }
  for (let i = 0; i + 2 * ascii.length <= bytes.length; i++) {
    let all = true;
    for (let j = 0; j < ascii.length; j++) {
      if (bytes[i + 2 * j] !== ascii[j] || bytes[i + 2 * j + 1] !== 0) { all = false; break; }
    }
    if (all) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Text decoding + sanity (csv / json)
// ---------------------------------------------------------------------------

export function decodeTextSafely(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/^\uFEFF/, '');
  } catch {
    // not valid UTF-8 — tolerate a tiny amount of mojibake, reject binary garbage
    const s = new TextDecoder('utf-8').decode(bytes);
    const bad = (s.match(/\uFFFD/g) ?? []).length;
    if (bad > 0 && bad / Math.max(1, s.length) > 0.001) return null;
    return s.replace(/^\uFEFF/, '');
  }
}

function screenTextContent(text: string): string | null {
  if (text.includes('\u0000')) {
    return 'The file contains binary (NUL) data where plain text was expected — it may be a disguised binary. The upload was refused.';
  }
  const control = (text.match(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g) ?? []).length; // allow \t \n \r
  if (text.length > 0 && control / text.length > 0.02) {
    return 'The file contains too many control characters for a text file — it may be a disguised binary. The upload was refused.';
  }
  return null;
}

// ---------------------------------------------------------------------------
// Cell-value screening (formula injection / DDE / malware launchers)
// ---------------------------------------------------------------------------

const CELL_THREAT_PATTERNS: { re: RegExp; label: string }[] = [
  { re: /^=\s*[a-z][a-z0-9_-]*\s*\|/i, label: 'a DDE command injection (=…|…)' },
  { re: /\|\s*'?\s*\/\s*c\b/i, label: 'a DDE command injection' },
  { re: /\bhyperlink\s*\(/i, label: 'a HYPERLINK formula' },
  { re: /\bwebservice\s*\(/i, label: 'a WEBSERVICE formula' },
  { re: /\bimport(xml|data|html|feed)\s*\(/i, label: 'a data-import formula' },
  { re: /\bcmd\s*\.\s*exe\b|\bpowershell(\.exe)?\b|\bwscript\b|\bcscript\b|\bmshta\b/i, label: 'a shell command' },
  { re: /\bregsvr32\b|\bbitsadmin\b|\bcertutil\b|\bms-msdt:|\bmiphtml\b/i, label: 'a known malware launcher' },
  { re: /<\s*script\b/i, label: 'an embedded script tag' },
];

/** Screens every cell/field value of a parsed table. Returns a threat label or null. */
export function scanCellValues(values: string[]): string | null {
  for (const raw of values) {
    const v = (raw ?? '').toString().trim();
    if (v.length < 2) continue;
    for (const { re, label } of CELL_THREAT_PATTERNS) {
      if (re.test(v)) return `The file contains ${label} in "${v.slice(0, 60)}${v.length > 60 ? '…' : ''}" — this looks like malicious content, so the upload was refused.`;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// The main entry point
// ---------------------------------------------------------------------------

export async function scanUploadedFile(file: File, opts: FileGuardOptions): Promise<FileGuardResult> {
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_UPLOAD_BYTES;
  if (file.size > maxBytes) {
    return { ok: false, threat: `The file is too large (${(file.size / 1024 / 1024).toFixed(1)} MB) — the limit is ${Math.round(maxBytes / 1024 / 1024)} MB.` };
  }
  if (file.size === 0) {
    return { ok: false, threat: 'The file is empty.' };
  }
  const nameThreat = screenFileName(file.name);
  if (nameThreat) return { ok: false, threat: nameThreat };

  const ext = fileExt(file.name);
  const allowedExts = opts.expectedExts ?? DEFAULT_EXTS[opts.kind];
  if (allowedExts.length > 0 && !allowedExts.includes(ext)) {
    return { ok: false, threat: `The file extension ".${ext || '?'}" is not accepted here — allowed: ${allowedExts.map((e) => '.' + e).join(', ')}.` };
  }

  const bytes = new Uint8Array(await file.arrayBuffer());

  switch (opts.kind) {
    case 'xlsx':
    case 'excel': {
      if (startsWith(bytes, PK_ZIP)) {
        const names = zipEntryNames(bytes);
        if (!names) return { ok: false, threat: 'The .xlsx file is corrupt (no valid ZIP structure) — the upload was refused.' };
        const entryThreat = screenZipEntries(names);
        if (entryThreat) return { ok: false, threat: entryThreat };
        return { ok: true, bytes };
      }
      if (opts.kind === 'excel' && startsWith(bytes, OLE2)) {
        // legacy .xls — screen the OLE2 stream bytes for VBA project storage
        if (containsAsciiOrUtf16(bytes, 'vbaProject') || containsAsciiOrUtf16(bytes, 'Macros')) {
          return { ok: false, threat: 'The legacy .xls file contains VBA macros — macro-enabled files can carry viruses, so the upload was refused. Re-save it as a plain .xlsx workbook (no macros) and try again.' };
        }
        return { ok: true, bytes };
      }
      return { ok: false, threat: 'The file is not a valid Excel workbook (its content does not match the .xlsx/.xls signature) — it may be renamed malware. The upload was refused.' };
    }

    case 'csv':
    case 'json': {
      const text = decodeTextSafely(bytes);
      if (text == null) {
        return { ok: false, threat: `The .${opts.kind} file is not valid text — it may be a disguised binary. The upload was refused.` };
      }
      const textThreat = screenTextContent(text);
      if (textThreat) return { ok: false, threat: textThreat };
      return { ok: true, bytes, text };
    }

    case 'image': {
      if (startsWith(bytes, JPEG) || startsWith(bytes, PNG) || startsWith(bytes, GIF)) return { ok: true, bytes };
      if (startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && bytes.length > 12
        && new TextDecoder().decode(bytes.subarray(8, 12)) === 'WEBP') return { ok: true, bytes };
      return { ok: false, threat: 'The file is not a real image (its content does not match the extension) — it may be renamed malware. The upload was refused.' };
    }

    case 'pdf': {
      // the header must appear within the first 1024 bytes per the PDF spec
      const head = new TextDecoder('latin1').decode(bytes.subarray(0, Math.min(1024, bytes.length)));
      if (!head.includes('%PDF-')) {
        return { ok: false, threat: 'The file is not a valid PDF document — the upload was refused.' };
      }
      const body = new TextDecoder('latin1').decode(bytes.subarray(0, Math.min(bytes.length, 2 * 1024 * 1024)));
      if (/<\s*JavaScript\b/i.test(body) || /\/Launch\b/.test(body)) {
        return { ok: false, threat: 'The PDF contains active content (embedded scripts / launch actions) — such documents can carry malware, so the upload was refused.' };
      }
      return { ok: true, bytes };
    }
  }
}

/** Convenience wrapper — throws a human-readable Error when the file is refused. */
export async function assertSafeUpload(file: File, opts: FileGuardOptions): Promise<FileGuardResult> {
  const result = await scanUploadedFile(file, opts);
  if (!result.ok) throw new Error(result.threat ?? 'The file did not pass the security scan.');
  return result;
}
