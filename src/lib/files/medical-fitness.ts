// ============================================================================
// PULSE Workforce OS — Medical fitness certificate reader
// ----------------------------------------------------------------------------
// The government medical fitness certificate (issued to apply for the visa)
// defines the employee's OFFICIAL joining date: the very next day after the
// paper's issuance date. Example — paper issued 24 Oct 2026, uploaded to the
// system on any later date → the official joining date counts as 25 Oct 2026,
// which anchors the 6-month salary increment (salary eligibility: Q =
// min(joining + 6 months, 1,000 lifetime hours)).
//
// The issuance date is read AT UPLOAD TIME, straight from the document:
//   • PDF with a text layer → deterministic offline parse (pdf.js text layer,
//     no network): the date printed beside the Arabic date label التاريخ /
//     the fees-receipt line "INV-YYYYMMDD-…" — the exact layout of the UAE
//     Public Health Services / Medical Fitness Centers certificate.
//   • Image / scan → AI vision round through the same /api/ai proxy the
//     document extractor uses (only when the organisation configured the AI
//     connection).
//
// Robustness notes (grounded in the real certificate layout):
//   • date candidates must be digit-bounded and calendar-valid, so "Visa
//     Number 301/2026/2/98960" can NEVER be mistaken for a date;
//   • several signals vote (labelled date lines, INV- receipt, every printed
//     date) and the strongest consensus wins — a "valid for three months"
//     line, if it ever prints a date, is outvoted by the issue-date signals.
// ============================================================================

import {
  callDocAi, extractPdfText, normaliseDate, type DocExtractAiOptions,
} from './doc-extract';

export interface MedicalFitnessResult {
  /** certificate issuance date, YYYY-MM-DD (null when it could not be read) */
  issuedDate: string | null;
  /** OFFICIAL joining date = issuance + 1 day (null when issuedDate is null) */
  joinDate: string | null;
  /** how the date was obtained */
  source: 'certificate-text' | 'ai-vision' | 'none';
  /** non-blocking explanation (why the date could not be read, etc.) */
  note?: string;
}

const pad2 = (n: number): string => String(n).padStart(2, '0');

// ---------------------------------------------------------------------------
// date helpers (UTC arithmetic only — no timezone drift)
// ---------------------------------------------------------------------------

/** Validate (y, m, d) as a REAL calendar date in 2015–2100 → YYYY-MM-DD. */
function ymdOf(y: number, m: number, d: number): string | null {
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return null;
  if (y < 2015 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return `${y}-${pad2(m)}-${pad2(d)}`;
}

/** YYYY-MM-DD + n days → YYYY-MM-DD (UTC-safe). */
export function addDaysYmd(ymd: string, days: number): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!m) return null;
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + days));
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
}

/** The official joining date: the very next day after the medical paper's
 *  issuance (paper issued 15 Dec → official working day counts as 16 Dec). */
export function officialJoinDateOf(issuedYmd: string): string | null {
  return addDaysYmd(issuedYmd, 1);
}

// ---------------------------------------------------------------------------
// deterministic certificate-text parsing
// ---------------------------------------------------------------------------
// All patterns are DIGIT-BOUNDED so numeric runs that merely LOOK like dates
// (visa numbers "301/2026/2/98960", UID numbers, file refs) can never match.

/** YYYY/MM/DD or YYYY-MM-DD (the UAE medical certificate format). */
const YMD_RE = /(?<!\d)(\d{4})[-/](\d{2})[-/](\d{2})(?!\d)/g;
/** DD/MM/YYYY — some emirates print it day-first; accepted only as a valid date. */
const DMY_RE = /(?<!\d)(\d{1,2})[-/](\d{1,2})[-/](\d{4})(?!\d)/g;
/** fees receipt printed on the paper: INV-YYYYMMDD-xxxx → the issue date. */
const RECEIPT_RE = /\bINV-(\d{4})(\d{2})(\d{2})-/gi;
/** lines that carry an issue-date label (Arabic التاريخ / بتاريخ, or English). */
const DATE_LABEL_RE = /التاريخ|تاريخ|date of issue|issue date|date\b/i;

interface DateVotes {
  totals: Map<string, number>;
  labeled: Set<string>;
  fromReceipt: Set<string>;
}

function collectDates(text: string): DateVotes {
  const totals = new Map<string, number>();
  const labeled = new Set<string>();
  const fromReceipt = new Set<string>();
  const bump = (ymd: string, weight: number): void => {
    totals.set(ymd, (totals.get(ymd) ?? 0) + weight);
  };

  for (const line of text.split(/\n|\r/)) {
    const isLabeled = DATE_LABEL_RE.test(line);
    // day-first matches are converted; keep both orders only when valid
    const seen = new Set<string>();
    for (const re of [YMD_RE, DMY_RE]) {
      re.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = re.exec(line)) !== null) {
        let ymd: string | null = null;
        if (re === YMD_RE) ymd = ymdOf(Number(m[1]), Number(m[2]), Number(m[3]));
        else ymd = ymdOf(Number(m[3]), Number(m[2]), Number(m[1])); // D/M/Y
        if (!ymd) continue;
        // a day-first reading is only accepted when the same line also reads
        // as year-first OR the line has a date label — avoids lone "31/12/2026"
        // style noise from unrelated references
        if (re === DMY_RE && !isLabeled && !seen.has(ymd)) continue;
        if (seen.has(ymd)) continue;
        seen.add(ymd);
        bump(ymd, isLabeled ? 3 : 1);
        if (isLabeled) labeled.add(ymd);
      }
    }
  }

  RECEIPT_RE.lastIndex = 0;
  let rm: RegExpExecArray | null;
  while ((rm = RECEIPT_RE.exec(text)) !== null) {
    const ymd = ymdOf(Number(rm[1]), Number(rm[2]), Number(rm[3]));
    if (!ymd) continue;
    bump(ymd, 2); // the machine-printed receipt encodes the issue date
    fromReceipt.add(ymd);
  }

  return { totals, labeled, fromReceipt };
}

/** Read the issuance date from extracted certificate text. Strategy: the
 *  issue date is printed beside the التاريخ label AND encoded in the fees
 *  receipt — the strongest consensus wins. */
export function parseMedicalFitnessText(text: string): string | null {
  const { totals, labeled, fromReceipt } = collectDates(text);
  if (totals.size === 0) return null;
  if (totals.size === 1) return totals.keys().next().value ?? null;

  // rank: vote total > receipt-encoded > on a labelled line > earliest date
  const ranked = [...totals.entries()].sort((a, b) => {
    if (b[1] !== a[1]) return b[1] - a[1];
    const ra = fromReceipt.has(a[0]) ? 1 : 0;
    const rb = fromReceipt.has(b[0]) ? 1 : 0;
    if (rb !== ra) return rb - ra;
    const la = labeled.has(a[0]) ? 1 : 0;
    const lb = labeled.has(b[0]) ? 1 : 0;
    if (lb !== la) return lb - la;
    return a[0] < b[0] ? -1 : 1; // issue precedes any validity end date
  });
  return ranked[0][0];
}

// ---------------------------------------------------------------------------
// AI vision round (scans without a text layer) — same /api/ai proxy
// ---------------------------------------------------------------------------
const MEDICAL_SYSTEM_PROMPT = [
  'You read government medical fitness certificates (the paper issued to apply for a visa).',
  'Reply with ONLY a minified JSON object, no markdown, no explanations, with exactly these keys:',
  'issued_date, holder_name, nationality, occupation, passport_number, uid_number.',
  'issued_date = the certificate ISSUE date (التاريخ / Date printed on the paper) as YYYY-MM-DD — NOT today, NOT an expiry or validity date.',
  'Use null for EVERY value you cannot read confidently. NEVER invent or guess values.',
].join(' ');

function parseMedicalAiJson(reply: string): string | null {
  let text = reply.trim();
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  if (fence) text = fence[1].trim();
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const raw = JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>;
    return normaliseDate(raw.issued_date);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// public facade
// ---------------------------------------------------------------------------

/** Read a medical fitness certificate File → { issuedDate, joinDate }.
 *  Never throws for "unreadable" papers — the result carries a note; only
 *  true failures (broken PDF, network) reject. */
export async function extractMedicalFitness(
  file: File,
  ai?: DocExtractAiOptions,
  headers: Record<string, string> = { 'Content-Type': 'application/json' },
): Promise<MedicalFitnessResult> {
  const ext = (/\.([a-z0-9]+)$/i.exec(file.name.trim())?.[1] ?? '').toLowerCase();
  const isPdf = file.type === 'application/pdf' || ext === 'pdf';

  if (isPdf) {
    let text = '';
    try {
      text = await extractPdfText(file);
    } catch {
      return {
        issuedDate: null, joinDate: null, source: 'none',
        note: 'The certificate PDF could not be opened — please check the file and retry.',
      };
    }
    if (text.trim()) {
      const issued = parseMedicalFitnessText(text);
      if (issued) {
        return { issuedDate: issued, joinDate: officialJoinDateOf(issued), source: 'certificate-text' };
      }
      return {
        issuedDate: null, joinDate: null, source: 'none',
        note: 'The certificate text was read, but no issuance date could be recognised — enter the joining date manually (the day after the paper\u2019s issue date).',
      };
    }
    // textless PDF → falls through to the image path (AI vision)
  }

  if (ai?.enabled) {
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('Could not read the file.'));
      reader.onload = () => resolve(String(reader.result));
      reader.readAsDataURL(file);
    });
    try {
      const reply = await callDocAi(
        ai,
        [
          { type: 'text', text: `Read this medical fitness certificate ("${file.name}") and extract its issue date.` },
          { type: 'image_url', image_url: { url: dataUrl } },
        ],
        headers,
        MEDICAL_SYSTEM_PROMPT,
      );
      const issued = parseMedicalAiJson(reply);
      if (issued) {
        return { issuedDate: issued, joinDate: officialJoinDateOf(issued), source: 'ai-vision' };
      }
      return {
        issuedDate: null, joinDate: null, source: 'none',
        note: 'The AI could not read the issuance date from this certificate — enter the joining date manually.',
      };
    } catch (err) {
      return {
        issuedDate: null, joinDate: null, source: 'none',
        note: err instanceof Error ? err.message : 'The AI could not read this certificate.',
      };
    }
  }

  return {
    issuedDate: null, joinDate: null, source: 'none',
    note: isPdf
      ? 'This PDF is a scan without a text layer — upload the original digital certificate, or configure the AI connection to read scans.'
      : 'Only PDFs with text can be read automatically — images need the AI connection (Site Settings → AI Bot).',
  };
}
