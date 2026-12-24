// ============================================================================
// PULSE Workforce OS — NOC PDF engine (jsPDF, PRD §8 & §16)
// ----------------------------------------------------------------------------
// ONE shared rendering engine with TWO output configurations:
//   with_letterhead    → the selected letterhead artwork is drawn as the page
//                        background first (soft copy, for digital sharing);
//   without_letterhead → the SAME layout with the letterhead band left blank
//                        (hard copy, printed on pre-printed paper).
// Both modes share page dimensions, margins, header / footer reservations,
// table positioning and font settings — ONLY the background image differs, so
// the recipient block, subject, employee table and signature never shift.
//
// Layout is drawn directly with jsPDF primitives (no HTML screenshots): the
// employee table wraps long names into taller rows, breaks across pages and
// repeats its header on every continuation page (PRD §8.3).
// ============================================================================

import jsPDF from 'jspdf';
import type { NocEmployeeRow, NocOutputMode, NocRecord } from '@/lib/types';
import { formatNocDate, nocPdfFileName, nocPlaceholderContext, renderNocText } from '@/lib/noc';

// ---------------------------------------------------------------------------
// Image loading — remote URLs (prod signed URLs) are rasterised through a
// canvas so jsPDF always receives a data URL; inline data URLs pass through.
// ---------------------------------------------------------------------------

export interface LoadedImage {
  url: string;
  w: number;
  h: number;
}

export async function loadImage(url: string | null | undefined): Promise<LoadedImage | null> {
  if (!url) return null;
  try {
    const img = await decodeImage(url);
    if (url.startsWith('data:')) {
      return { url, w: img.naturalWidth, h: img.naturalHeight };
    }
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    canvas.getContext('2d')?.drawImage(img, 0, 0);
    return { url: canvas.toDataURL('image/png'), w: canvas.width, h: canvas.height };
  } catch {
    return null; // a missing asset never blocks the PDF
  }
}

function decodeImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`Failed to load image: ${src.slice(0, 60)}`));
    img.src = src;
  });
}

/** Draw a loaded image fitted to the A4 page, aspect ratio preserved and
 *  never stretched beyond the page (PRD §7.2). Used for the letterhead
 *  background — call BEFORE any content so it stays underneath. */
function drawPageBackground(doc: jsPDF, bg: LoadedImage): void {
  const ratio = bg.h / bg.w;
  let w = PAGE_W;
  let h = PAGE_W * ratio;
  if (h > PAGE_H) {
    h = PAGE_H;
    w = PAGE_H / ratio;
  }
  doc.addImage(bg.url, 'PNG', (PAGE_W - w) / 2, 0, w, h);
}

// ---------------------------------------------------------------------------
// Layout constants (mm, A4 portrait 210 × 297)
// ---------------------------------------------------------------------------

const PAGE_W = 210;
const PAGE_H = 297;
const MARGIN = 16;
const CONTENT_W = PAGE_W - MARGIN * 2; // 178

const INK: [number, number, number] = [24, 24, 29];
const MUTED: [number, number, number] = [96, 96, 106];
const LINE: [number, number, number] = [180, 180, 188];
const HEAD_BG: [number, number, number] = [238, 240, 244];

/** Employee table columns — widths add up to CONTENT_W (PRD §2.2). */
const TABLE_COLS: { key: keyof NocEmployeeRow | 'no'; label: string; w: number }[] = [
  { key: 'no', label: 'Sl.No', w: 14 },
  { key: 'employee_name', label: 'Name of Employee', w: 52 },
  { key: 'trade', label: 'Trade', w: 26 },
  { key: 'company', label: 'Company', w: 34 },
  { key: 'nationality', label: 'Nationality', w: 24 },
  { key: 'passport_number', label: 'Passport', w: 28 },
];

// ---------------------------------------------------------------------------
// The engine
// ---------------------------------------------------------------------------

export interface NocPdfAssets {
  /** full-page letterhead artwork (data URL) — drawn only in with_letterhead */
  letterhead?: string | null;
  seal?: string | null;
  signature?: string | null;
}

export async function generateNocPdf(
  noc: NocRecord,
  mode: NocOutputMode,
  assets: NocPdfAssets,
): Promise<jsPDF> {
  const [letterhead, seal, signature] = await Promise.all([
    mode === 'with_letterhead' ? loadImage(assets.letterhead) : null,
    loadImage(assets.seal),
    loadImage(assets.signature),
  ]);

  const doc = new jsPDF({ unit: 'mm', format: 'a4', orientation: 'portrait' });

  // ---- page furniture -------------------------------------------------------
  // The letterhead background must be the FIRST draw call of every page so
  // the content stays on top (jsPDF stacks in call order). Page 1 is drawn
  // here; continuation pages draw it right after addPage().
  if (letterhead) drawPageBackground(doc, letterhead);

  const layout = noc.layout_config ?? { letterhead_reserve_mm: 42, footer_reserve_mm: 20 };
  const topY = Math.max(30, layout.letterhead_reserve_mm);
  const bottomY = PAGE_H - Math.max(14, layout.footer_reserve_mm);
  let y = topY;

  const ctx = nocPlaceholderContext(noc);

  const newPage = () => {
    doc.addPage();
    if (letterhead) drawPageBackground(doc, letterhead); // continuation pages carry it too
    y = topY;
  };

  const ensureSpace = (needed: number) => {
    if (y + needed > bottomY) newPage();
  };

  // ---- recipient block (left) + date (right) --------------------------------

  const toLines = [
    'To,',
    `M/s. ${noc.recipient_company || '—'}`,
    noc.recipient_po_box ? `P.O. Box: ${noc.recipient_po_box}` : null,
    noc.recipient_location || null,
  ].filter((l): l is string => !!l);

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(10.5);
  doc.setTextColor(...INK);
  doc.text(`Date: ${formatNocDate(noc.noc_date)}`, PAGE_W - MARGIN, y, { align: 'right' });
  doc.setFont('helvetica', 'normal');

  toLines.forEach((line, i) => {
    if (i === 1) doc.setFont('helvetica', 'bold');
    doc.text(line, MARGIN, y);
    if (i === 1) doc.setFont('helvetica', 'normal');
    y += 5.6;
  });
  y += 4;

  // ---- subject + project -----------------------------------------------------

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(12.5);
  doc.setTextColor(...INK);
  doc.text(`Subject: ${renderNocText(noc.subject || 'NO OBJECTION CERTIFICATE', ctx)}`, MARGIN, y);
  y += 7;
  doc.setFontSize(10.5);
  doc.text(`Project: ${noc.project_name || '—'}`, MARGIN, y);
  y += 9;

  // ---- declaration paragraph -------------------------------------------------

  const body = renderNocText(noc.body_content || '', ctx);
  if (body.trim()) {
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(10.5);
    const lines = doc.splitTextToSize(body, CONTENT_W);
    lines.forEach((line: string) => {
      ensureSpace(6);
      doc.text(line, MARGIN, y);
      y += 5.4;
    });
    y += 5;
  }

  // ---- employee table (dynamic heights, page breaks, repeated header) --------

  const cellPad = 1.8;
  const rowLineH = 4.6;

  const drawTableHeader = () => {
    const headH = 8;
    doc.setFillColor(...HEAD_BG);
    doc.setDrawColor(...LINE);
    doc.setLineWidth(0.3);
    doc.rect(MARGIN, y, CONTENT_W, headH, 'FD');
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(9);
    doc.setTextColor(...INK);
    let x = MARGIN;
    TABLE_COLS.forEach((col) => {
      doc.text(col.label, x + cellPad, y + headH / 2 + 1, { maxWidth: col.w - cellPad * 2 });
      x += col.w;
    });
    x = MARGIN;
    TABLE_COLS.slice(0, -1).forEach((col) => {
      x += col.w;
      doc.line(x, y, x, y + headH);
    });
    y += headH;
  };

  if (noc.employees.length > 0) {
    drawTableHeader();

    noc.employees.forEach((emp) => {
      // wrapped cell text per column → row height from the tallest cell
      const cells = TABLE_COLS.map((col) =>
        col.key === 'no'
          ? [String(emp.serial_number)]
          : (doc.splitTextToSize(
              (col.key === 'company' ? emp.company : (emp[col.key] as string | null)) || '—',
              col.w - cellPad * 2,
            ) as string[]),
      );
      const maxLines = Math.max(...cells.map((c) => c.length), 1);
      const rowH = maxLines * rowLineH + cellPad * 2;

      if (y + rowH > bottomY) {
        newPage();
        drawTableHeader(); // repeated header on the continuation page
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(9);
      }
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(9);

      // row background + border
      doc.setDrawColor(...LINE);
      doc.setLineWidth(0.3);
      doc.setFillColor(255, 255, 255);
      doc.rect(MARGIN, y, CONTENT_W, rowH, 'FD');

      let x = MARGIN;
      cells.forEach((cell, i) => {
        const col = TABLE_COLS[i];
        cell.forEach((line, li) => {
          doc.text(line, x + cellPad, y + cellPad + rowLineH * (li + 0.75));
        });
        x += col.w;
      });
      x = MARGIN;
      TABLE_COLS.slice(0, -1).forEach((col) => {
        x += col.w;
        doc.line(x, y, x, y + rowH);
      });
      y += rowH;
    });
    y += 10;
  }

  // ---- closing + signature / seal block --------------------------------------
  // (never overlaps the table — the block moves to a new page when short)

  const signatoryName = noc.signature_name || null;
  const closing = renderNocText(noc.closing_content || 'Thanks & Regards', ctx);
  const blockH = 52;
  ensureSpace(blockH);
  const blockTop = y;

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(10.5);
  doc.setTextColor(...INK);
  doc.text(closing, MARGIN, y);
  y += 6;
  doc.text(noc.issuing_company_name || ctx.issuing_company, MARGIN, y);
  y += 6;

  // signature column (right) — image then the signatory lines
  const sigX = PAGE_W - MARGIN - 56;
  if (signature) {
    const ratio = signature.h / signature.w;
    const w = 46;
    const h = Math.min(20, w * ratio);
    doc.addImage(signature.url, 'PNG', sigX, y, w, h);
    y += h + 2;
  } else {
    doc.setDrawColor(...INK);
    doc.setLineWidth(0.3);
    doc.line(sigX + 6, y + 10, sigX + 50, y + 10);
    y += 12;
  }
  if (signatoryName) {
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(9.5);
    doc.text(signatoryName, PAGE_W - MARGIN, y, { align: 'right' });
    y += 4.6;
    doc.setFont('helvetica', 'normal');
    doc.setTextColor(...MUTED);
    doc.setFontSize(8.5);
    if (noc.signature_phone) {
      doc.text(noc.signature_phone, PAGE_W - MARGIN, y, { align: 'right' });
      y += 4.2;
    }
    if (noc.signature_email) {
      doc.text(noc.signature_email, PAGE_W - MARGIN, y, { align: 'right' });
    }
  }

  // seal — stamped left of the signature block, never above the table
  if (seal) {
    const ratio = seal.h / seal.w;
    const w = 32;
    const h = Math.min(32, w * ratio);
    doc.addImage(seal.url, 'PNG', MARGIN + 4, Math.min(Math.max(blockTop, y - 20), bottomY - h), w, h);
  }

  return doc;
}

// ---------------------------------------------------------------------------
// High-level actions used by the UI (download / print / preview blob)
// ---------------------------------------------------------------------------

export async function buildNocPdf(
  noc: NocRecord,
  mode: NocOutputMode,
  assets: NocPdfAssets,
): Promise<{ blob: Blob; fileName: string; doc: jsPDF }> {
  const doc = await generateNocPdf(noc, mode, assets);
  const blob = doc.output('blob');
  return { blob, fileName: nocPdfFileName(noc, mode), doc };
}

/** Download the PDF straight to the user's downloads. */
export async function downloadNocPdf(
  noc: NocRecord,
  mode: NocOutputMode,
  assets: NocPdfAssets,
): Promise<string> {
  const { blob, fileName } = await buildNocPdf(noc, mode, assets);
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
  return fileName;
}

/** Open the browser print dialog with the PDF (auto-print). */
export async function printNocPdf(
  noc: NocRecord,
  mode: NocOutputMode,
  assets: NocPdfAssets,
): Promise<void> {
  const { blob } = await buildNocPdf(noc, mode, assets);
  const url = URL.createObjectURL(blob);
  const iframe = document.createElement('iframe');
  iframe.style.position = 'fixed';
  iframe.style.right = '0';
  iframe.style.bottom = '0';
  iframe.style.width = '0';
  iframe.style.height = '0';
  iframe.style.border = '0';
  iframe.src = url;
  document.body.appendChild(iframe);
  iframe.onload = () => {
    iframe.contentWindow?.focus();
    iframe.contentWindow?.print();
    setTimeout(() => {
      iframe.remove();
      URL.revokeObjectURL(url);
    }, 60000);
  };
}
