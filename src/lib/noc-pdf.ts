// ============================================================================
// PULSE Workforce OS — NOC PDF engine (jsPDF, PRD §8 & §16)
// ----------------------------------------------------------------------------
// ONE shared rendering engine with TWO output configurations:
//   with_letterhead    → soft copy: the company's uploaded letterhead artwork
//                        is drawn as the page background, or — when none is
//                        stored — the BUILT-IN vector letterhead cloned from
//                        the reference NOC letter (lib/noc-letterhead.ts,
//                        branded with the issuing company e.g. ASM Contracting
//                        LLC) plus the footer tagline bar on every page;
//   without_letterhead → hard copy: the SAME layout with the letterhead band
//                        left blank (printed on pre-printed paper).
// Both modes share page dimensions, margins, header / footer reservations,
// table positioning and font settings — ONLY the background differs, so the
// recipient block, subject, employee table and signature never shift.
//
// Layout is drawn directly with jsPDF primitives (no HTML screenshots): the
// declaration renders JUSTIFIED with the issuing company name in bold, the
// employee table matches the reference letter (Sn.No Continues | Name |
// Trade | Company | Nationality | Passport — black grid, centred cells),
// wraps long names into taller rows, breaks across pages and repeats its
// header on every continuation page (PRD §8.3).
// ============================================================================

import jsPDF from 'jspdf';
import type { NocEmployeeRow, NocOutputMode, NocRecord } from '@/lib/types';
import { NOC_FOOTER_TAGLINE } from '@/lib/types';
import { formatNocDate, nocPdfFileName, nocPlaceholderContext, renderNocText, splitBoldSegments } from '@/lib/noc';
import {
  classifyLetterheadArtwork, drawBuiltInFooterBar, drawBuiltInLetterhead,
  nocContentTopMm, nocLetterheadBrand, type NocLetterheadArtworkLayout,
} from '@/lib/noc-letterhead';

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

/** Draw the uploaded letterhead artwork EXACTLY where the shared classifier
 *  places it (lib/noc-letterhead.ts): a full A4 sheet becomes the page
 *  background (fitted, centred), a band / letterhead portion spans the top of
 *  the page at its natural aspect — never stretched to the whole page.
 *  Call BEFORE any content so the artwork stays underneath. */
function drawArtwork(doc: jsPDF, bg: LoadedImage, placement: NocLetterheadArtworkLayout): void {
  doc.addImage(bg.url, 'PNG', placement.x, placement.y, placement.w, placement.h);
}

// ---------------------------------------------------------------------------
// Layout constants (mm, A4 portrait 210 × 297)
// ---------------------------------------------------------------------------

const PAGE_W = 210;
const PAGE_H = 297;
const MARGIN = 16;
const CONTENT_W = PAGE_W - MARGIN * 2; // 178

const INK: [number, number, number] = [17, 17, 17];
const LINK_BLUE: [number, number, number] = [0, 0, 255];
const GRID: [number, number, number] = [0, 0, 0];

/** Employee table — the reference letter's columns and proportions
 *  (widths add up to CONTENT_W). The first column header is two lines:
 *  "Sn.No" over "Continues". */
const TABLE_COLS: { key: keyof NocEmployeeRow | 'no'; label: string; sub?: string; w: number }[] = [
  { key: 'no', label: 'Sn.No', sub: 'Continues', w: 19 },
  { key: 'employee_name', label: 'Name', w: 35.6 },
  { key: 'trade', label: 'Trade', w: 18 },
  { key: 'company', label: 'Company', w: 55.8 },
  { key: 'nationality', label: 'Nationality', w: 26 },
  { key: 'passport_number', label: 'Passport', w: 23.6 },
];

// ---------------------------------------------------------------------------
// The engine
// ---------------------------------------------------------------------------

export interface NocPdfAssets {
  /** full-page letterhead artwork (data URL) — drawn only in with_letterhead;
   *  when null the BUILT-IN vector letterhead is drawn instead (soft copy) */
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
  // Soft copy: uploaded artwork wins; otherwise the built-in vector letterhead
  // (lib/noc-letterhead.ts) + the footer tagline bar carry the branding and
  // repeat on EVERY page. Hard copy: everything stays blank for pre-printed
  // paper. jsPDF stacks draw calls, so furniture is drawn FIRST on each page.
  const useBuiltIn = mode === 'with_letterhead' && !letterhead;
  const artwork = letterhead ? classifyLetterheadArtwork(letterhead.w, letterhead.h) : null;
  const brand = nocLetterheadBrand(noc);
  const tagline = noc.layout_config?.footer_tagline ?? NOC_FOOTER_TAGLINE;

  const drawFurniture = () => {
    if (letterhead && artwork) {
      drawArtwork(doc, letterhead, artwork);
    } else if (useBuiltIn) {
      drawBuiltInLetterhead(doc, brand);
      drawBuiltInFooterBar(doc, tagline);
    }
  };
  drawFurniture();

  const layout = noc.layout_config ?? { letterhead_reserve_mm: 42, footer_reserve_mm: 20 };
  // soft copy: never let content climb into the letterhead — the built-in band
  // by default, or BELOW a band artwork's true drawn height (shared formula)
  const topY = nocContentTopMm(mode, layout.letterhead_reserve_mm, artwork);
  const bottomY = PAGE_H - Math.max(14, layout.footer_reserve_mm);
  let y = topY;

  const ctx = nocPlaceholderContext(noc);

  const newPage = () => {
    doc.addPage();
    drawFurniture(); // continuation pages carry the same styling
    y = topY;
  };

  const ensureSpace = (needed: number) => {
    if (y + needed > bottomY) newPage();
  };

  // ---- reference line ("Noc: NOC-YYYY-NNNN", right) --------------------------

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(10.5);
  doc.setTextColor(...INK);
  doc.text(`Noc: ${noc.noc_reference ?? 'DRAFT'}`, PAGE_W - MARGIN, y, { align: 'right' });
  y += 5.4;

  // ---- recipient block (left, bold) + date (right) ---------------------------

  doc.text(`Date: ${formatNocDate(noc.noc_date)}`, PAGE_W - MARGIN, y, { align: 'right' });

  doc.setFont('helvetica', 'bold');
  doc.text('To:', MARGIN, y);
  y += 5.2;
  doc.text(`M/s ${noc.recipient_company || '—'}`, MARGIN, y);
  y += 5.2;
  if (noc.recipient_po_box) {
    doc.text(`PO Box ${noc.recipient_po_box}`, MARGIN, y);
    y += 5.2;
  }
  if (noc.recipient_location) {
    doc.text(noc.recipient_location, MARGIN, y);
    y += 5.2;
  }
  y += 3.6;

  // ---- subject + project (bold, value indented like the reference letter) ---

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(11.5);
  doc.setTextColor(...INK);
  doc.text('Subject:', MARGIN, y);
  doc.text(renderNocText(noc.subject || 'NO OBJECTION CERTIFICATE', ctx), MARGIN + 23.8, y);
  y += 5.6;
  doc.setFontSize(10.5);
  doc.text('Project:', MARGIN, y);
  doc.text(noc.project_name || '—', MARGIN + 23.8, y);
  y += 8.5;

  // ---- declaration paragraph (justified, issuer name in bold) ----------------

  const body = renderNocText(noc.body_content || '', ctx);
  if (body.trim()) {
    const segments = splitBoldSegments(body, noc.issuing_company_name);
    // tokenise into words carrying their weight, then pack + draw lines
    const words: { text: string; bold: boolean }[] = [];
    segments.forEach((seg) => {
      seg.text.split(/\s+/).forEach((w) => {
        if (w) words.push({ text: w, bold: seg.bold });
      });
    });
    const wordWidth = (w: { text: string; bold: boolean }) => {
      doc.setFont('helvetica', w.bold ? 'bold' : 'normal');
      doc.setFontSize(10.5);
      return doc.getTextWidth(w.text);
    };
    const spaceWidth = () => {
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(10.5);
      return doc.getTextWidth(' ');
    };
    // pack words into lines of CONTENT_W
    const lines: { text: string; bold: boolean }[][] = [];
    let line: { text: string; bold: boolean }[] = [];
    let lineW = 0;
    words.forEach((w) => {
      const ww = wordWidth(w);
      const sw = line.length ? spaceWidth() : 0;
      if (lineW + sw + ww > CONTENT_W && line.length) {
        lines.push(line);
        line = [w];
        lineW = ww;
      } else {
        line.push(w);
        lineW += sw + ww;
      }
    });
    if (line.length) lines.push(line);

    const lineH = 4.9;
    lines.forEach((ln) => {
      ensureSpace(lineH);
      const isLast = ln === lines[lines.length - 1];
      // width of the words alone (no spaces) — justification distributes the
      // REMAINING width across the inter-word gaps, so every line but the
      // last reaches exactly CONTENT_W with real spaces between the words
      const wordsOnly = ln.reduce((sum, w) => sum + wordWidth(w), 0);
      const gap = !isLast && ln.length > 1 && wordsOnly < CONTENT_W
        ? (CONTENT_W - wordsOnly) / (ln.length - 1)
        : spaceWidth();
      let cx = MARGIN;
      doc.setTextColor(...INK);
      doc.setFontSize(10.5);
      ln.forEach((w) => {
        doc.setFont('helvetica', w.bold ? 'bold' : 'normal');
        doc.text(w.text, cx, y);
        cx += wordWidth(w) + gap;
      });
      y += lineH;
    });
    y += 5;
  }

  // ---- employee table (reference styling, page breaks, repeated header) ------

  const cellPadX = 1.4;
  const cellPadY = 1.5;
  const rowLineH = 3.9;
  const headerH = 9;
  const cellFontPt = 8.5;
  const headerFontPt = 9;

  const drawGridRow = (rowY: number, rowH: number) => {
    doc.setDrawColor(...GRID);
    doc.setLineWidth(0.25);
    doc.rect(MARGIN, rowY, CONTENT_W, rowH, 'S');
    let x = MARGIN;
    TABLE_COLS.slice(0, -1).forEach((col) => {
      x += col.w;
      doc.line(x, rowY, x, rowY + rowH);
    });
  };

  const drawTableHeader = () => {
    drawGridRow(y, headerH);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(headerFontPt);
    doc.setTextColor(...INK);
    let x = MARGIN;
    TABLE_COLS.forEach((col) => {
      const cx = x + col.w / 2;
      if (col.sub) {
        doc.text(col.label, cx, y + headerH / 2 - 0.9, { align: 'center' });
        doc.setFontSize(7.6);
        doc.text(col.sub, cx, y + headerH / 2 + 1.9, { align: 'center' });
        doc.setFontSize(headerFontPt);
      } else {
        doc.text(col.label, cx, y + headerH / 2 + 1, { align: 'center' });
      }
      x += col.w;
    });
    y += headerH;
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
              col.w - cellPadX * 2,
            ) as string[]),
      );
      const maxLines = Math.max(...cells.map((c) => c.length), 1);
      const rowH = Math.max(8, maxLines * rowLineH + cellPadY * 2);

      if (y + rowH > bottomY) {
        newPage();
        drawTableHeader(); // repeated header on the continuation page
      }

      drawGridRow(y, rowH);
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(cellFontPt);
      doc.setTextColor(...INK);

      let x = MARGIN;
      cells.forEach((cell, i) => {
        const cx = x + TABLE_COLS[i].w / 2;
        const blockH = cell.length * 3.5;
        cell.forEach((line, li) => {
          doc.text(line, cx, y + (rowH - blockH) / 2 + 3 + li * 3.5, { align: 'center' });
        });
        x += TABLE_COLS[i].w;
      });
      y += rowH;
    });
    y += 6;
  }

  // ---- closing block (bottom-anchored, like the reference letter) ------------
  // Thanks & Regard / company / signatory / phone / email (blue, underlined)
  // stacked on the left; the seal + signature images stamp the right side.

  const signatoryName = noc.signature_name || null;
  const closing = renderNocText(noc.closing_content || 'Thanks & Regard', ctx);
  const lineGap = 5.2;
  const lines = [
    closing,
    noc.issuing_company_name || ctx.issuing_company,
    signatoryName,
    noc.signature_phone,
    noc.signature_email,
  ].filter((l): l is string => !!l && l.trim() !== '');
  const blockH = lines.length * lineGap + 4;
  ensureSpace(blockH + 6);
  // anchor near the bottom of the content area with breathing room above
  // the footer bar (the reference letter leaves a comfortable gap there)
  const blockTop = Math.max(y + 2, bottomY - blockH - 8);
  let sy = blockTop + 4.2;

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(10.5);
  doc.setTextColor(...INK);
  lines.forEach((line, i) => {
    if (noc.signature_email && line === noc.signature_email && i === lines.length - 1) {
      // email — blue + underlined (the reference letter's link style)
      doc.setTextColor(...LINK_BLUE);
      const w = doc.getTextWidth(line);
      doc.text(line, MARGIN, sy);
      doc.setDrawColor(...LINK_BLUE);
      doc.setLineWidth(0.25);
      doc.line(MARGIN, sy + 1.1, MARGIN + w, sy + 1.1);
      doc.setTextColor(...INK);
    } else {
      doc.setTextColor(...INK);
      doc.text(line, MARGIN, sy);
    }
    sy += lineGap;
  });

  // seal (round company stamp) + signature sweeping over it, right side —
  // mirroring the reference letter's stamped block
  const sealW = 34;
  const sealX = PAGE_W - MARGIN - sealW;
  if (seal) {
    const ratio = seal.h / seal.w;
    const h = Math.min(36, sealW * ratio);
    doc.addImage(seal.url, 'PNG', sealX, Math.max(blockTop - 3, topY), sealW, h);
  }
  if (signature) {
    const ratio = signature.h / signature.w;
    const w = 46;
    const h = Math.min(20, w * ratio);
    doc.addImage(signature.url, 'PNG', sealX - 12, blockTop + 4, w, h);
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
