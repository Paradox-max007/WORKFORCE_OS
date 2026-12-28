// ============================================================================
// PULSE Workforce OS — built-in NOC letterhead (reference-letter styling)
// ----------------------------------------------------------------------------
// A VECTOR clone of the reference NOC letter's letterhead, branded with the
// ISSUING company's data (e.g. ASM Contracting LLC) and drawn in code so the
// soft-copy PDF and the live preview stay pixel-faithful on EVERY page:
//
//   ┌──────────────────────────────────────────────────────────────┐
//   │ COMPANY NAME LLC          ┌──────────┐      COMPANY NAME LLC  │
//   │ ──────────────────────    │  black   │     ────────────────   │
//   │ ● +971 …                  │  panel   │                  ● @…  │
//   │ ● P.O. Box …, Sharjah     │  shield  │                  ● www │
//   │        (green/dark icons) │  ASM     │   (red/blue icons)     │
//   │                           │ ASM tiny │                        │
//   ├───────────────────────────┴──────────┴────────────────────────┤
//   │        … page content …        │      └── centred footer bar ──┤
//   │ ────────────────────────────────────────────────────────────  │
//   │              Combination of Skills, Strength, Life & Ethics   │
//   └──────────────────────────────────────────────────────────────┘
//
// Used whenever a NOC has NO uploaded letterhead artwork and the output mode
// is with_letterhead (soft copy). A custom uploaded artwork always wins.
// The hard-copy mode never draws it (pre-printed paper carries the artwork).
//
// All geometry is in MILLIMETRES on A4 portrait (210 × 297) and is shared by
// the jsPDF engine (below) and the HTML live preview twin.
// ============================================================================

import jsPDF from 'jspdf';
import type { NocRecord } from '@/lib/types';
import { NOC_FOOTER_TAGLINE } from '@/lib/types';

// ---------------------------------------------------------------------------
// Geometry (mm) — measured off the reference letter, mapped onto A4
// ---------------------------------------------------------------------------

export const LH_PAGE_W = 210;
export const LH_PAGE_H = 297;
/** content margin left/right (matches the PDF engine's MARGIN) */
export const LH_MARGIN = 16;
/** full height of the letterhead band, flush with the page top */
export const LH_BAND_H = 35;
/** width of the solid black centre panel, centred on the page */
export const LH_PANEL_W = 32.4;
/** y of the thin rule closing the band at its bottom */
export const LH_BAND_RULE_Y = 34.4;
/** footer bar (drawn on EVERY soft-copy page) */
export const FOOTER_BAR_RULE_Y = 286;
export const FOOTER_BAR_TEXT_Y = 291.2;

// ---------------------------------------------------------------------------
// Uploaded-artwork placement — band vs full page
// ---------------------------------------------------------------------------
// Uploaded letterhead artwork comes in TWO shapes and each is used as-is,
// ASPECT-PRESERVED (never stretched to fill the sheet):
//   fullPage — a complete A4 sheet (aspect w/h ≈ 210/297 ≈ 0.707): drawn as
//              the whole page background, fitted inside A4 and centred;
//   band     — a letterhead PORTION / header strip (wider than tall): drawn
//              across the TOP of the page at full width and its natural
//              height, and the document content starts BELOW it. A band so
//              tall it would swallow the sheet is scaled down proportionally
//              and centred (still its true shape).
// The classifier is shared by the jsPDF engine and the HTML live preview so
// the printed PDF and the on-screen sheet match exactly.

/** w/h at/below which artwork is treated as a full A4 page (0.707 = A4
 *  portrait; a little slack for scans/crops). Anything wider is a band. */
export const LH_FULLPAGE_ASPECT_MAX = 0.85;
/** tallest a band artwork may draw, as a share of the page height */
export const LH_BAND_MAX_PAGE_SHARE = 0.45;
/** breathing room between a band artwork and the content below it (mm) */
export const LH_BAND_GAP = 3;

/** tallest a FOOTER band artwork may draw, as a share of the page height */
export const LH_FOOTER_MAX_PAGE_SHARE = 0.25;
/** breathing room between the content and a footer artwork above it (mm) */
export const LH_FOOTER_GAP = 3;

export type NocLetterheadArtworkKind = 'band' | 'fullPage';

export interface NocLetterheadArtworkLayout {
  kind: NocLetterheadArtworkKind;
  /** placement on the A4 page (mm, top-left origin) — the box always keeps
   *  the artwork's true aspect ratio */
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Classify uploaded artwork by its pixel aspect and compute its exact
 *  aspect-true placement on the A4 page. */
export function classifyLetterheadArtwork(wPx: number, hPx: number): NocLetterheadArtworkLayout {
  const safeW = wPx > 0 ? wPx : 1;
  const safeH = hPx > 0 ? hPx : 1;
  const pxRatio = safeW / safeH; // w/h of the artwork itself

  if (pxRatio <= LH_FULLPAGE_ASPECT_MAX) {
    // full page — fit the whole A4 sheet, centred, aspect preserved
    const mmRatio = safeH / safeW;
    let w = LH_PAGE_W;
    let h = LH_PAGE_W * mmRatio;
    if (h > LH_PAGE_H) {
      h = LH_PAGE_H;
      w = LH_PAGE_H / mmRatio;
    }
    return { kind: 'fullPage', x: (LH_PAGE_W - w) / 2, y: 0, w, h };
  }

  // band — full page width at its natural height; a band taller than the
  // allowed share is scaled down (same aspect) and centred horizontally
  let w = LH_PAGE_W;
  let h = LH_PAGE_W * (safeH / safeW);
  const maxH = LH_PAGE_H * LH_BAND_MAX_PAGE_SHARE;
  if (h > maxH) {
    h = maxH;
    w = h * (safeW / safeH);
  }
  return { kind: 'band', x: (LH_PAGE_W - w) / 2, y: 0, w, h };
}

/** Placement of an uploaded FOOTER artwork — the bottom-band twin of the
 *  letterhead classifier: full page width at its natural height, ANCHORED TO
 *  THE PAGE BOTTOM, never stretched. A footer taller than the allowed share
 *  is scaled down (same aspect) and centred horizontally. (A footer is by
 *  nature a wide strip, so there is no full-page variant.) */
export interface NocFooterArtworkLayout {
  x: number;
  /** y of the artwork's TOP edge — LH_PAGE_H - h (flush with the bottom) */
  y: number;
  w: number;
  h: number;
}

export function classifyFooterArtwork(wPx: number, hPx: number): NocFooterArtworkLayout {
  const safeW = wPx > 0 ? wPx : 1;
  const safeH = hPx > 0 ? hPx : 1;
  let w = LH_PAGE_W;
  let h = LH_PAGE_W * (safeH / safeW);
  const maxH = LH_PAGE_H * LH_FOOTER_MAX_PAGE_SHARE;
  if (h > maxH) {
    h = maxH;
    w = h * (safeW / safeH);
  }
  return { x: (LH_PAGE_W - w) / 2, y: LH_PAGE_H - h, w, h };
}

/** Content top edge (mm) for a NOC page — shared by the jsPDF engine and the
 *  HTML live preview. The content never climbs into the letterhead: the
 *  built-in band by default, or BELOW a band artwork's true drawn height; the
 *  template's header reserve always wins when it asks for more room. */
export function nocContentTopMm(
  mode: 'with_letterhead' | 'without_letterhead',
  headerReserveMm: number,
  artwork: NocLetterheadArtworkLayout | null,
): number {
  const base = mode === 'with_letterhead'
    ? artwork?.kind === 'band' ? artwork.h + LH_BAND_GAP : LH_BAND_H + 3
    : 30;
  return Math.max(base, headerReserveMm);
}

/** Content bottom edge (mm) — the mirror of nocContentTopMm for the footer.
 *  The content never runs into an uploaded footer artwork: its true drawn
 *  height (plus breathing room) reserves the bottom of every page; the
 *  template's footer reserve wins when it asks for more room. */
export function nocContentBottomMm(
  mode: 'with_letterhead' | 'without_letterhead',
  footerReserveMm: number,
  footerArtwork: NocFooterArtworkLayout | null,
): number {
  const base = mode === 'with_letterhead' && footerArtwork
    ? footerArtwork.h + LH_FOOTER_GAP
    : Math.max(14, footerReserveMm);
  return LH_PAGE_H - Math.max(14, base);
}

const INK = [17, 17, 17] as const;
const ICON_COLORS = {
  phone: [18, 158, 74] as const,   // green
  address: [31, 41, 55] as const,  // dark slate
  email: [217, 48, 37] as const,   // red
  website: [26, 115, 232] as const, // blue
};

// ---------------------------------------------------------------------------
// Brand derivation
// ---------------------------------------------------------------------------

/** The branding data the built-in letterhead prints. Phone / email come from
 *  the NOC's signatory block; address / website / footer tagline are frozen
 *  per NOC in its layout_config. */
export interface NocLetterheadBrand {
  companyName: string;
  /** the big word inside the black panel — the company's first brand word */
  brandWord: string;
  phone: string | null;
  address: string | null;
  email: string | null;
  website: string | null;
  /** message centred in the footer bar of every page ('' → bar without text) */
  tagline: string;
}

/** First significant word of the company name, uppercased — the panel's big
 *  word ("ASM Contracting LLC" → "ASM"). */
export function nocBrandWord(companyName: string): string {
  const word = (companyName || '').trim().split(/\s+/)
    .find((w) => /[a-z0-9]/i.test(w.replace(/[^a-z0-9]/gi, '')));
  return (word ?? 'NOC').replace(/[^a-z0-9]/gi, '').toUpperCase() || 'NOC';
}

/** Build the brand kit from a NOC record (draft or finalised). */
export function nocLetterheadBrand(noc: NocRecord): NocLetterheadBrand {
  return {
    companyName: noc.issuing_company_name || '—',
    brandWord: nocBrandWord(noc.issuing_company_name),
    phone: noc.signature_phone || null,
    address: noc.layout_config?.issuer_address || null,
    email: noc.signature_email || null,
    website: noc.layout_config?.issuer_website || null,
    tagline: noc.layout_config?.footer_tagline ?? NOC_FOOTER_TAGLINE,
  };
}

// ---------------------------------------------------------------------------
// jsPDF drawing helpers
// ---------------------------------------------------------------------------

/** Shrink a font size until the text fits maxW mm (helvetica metrics). */
function fitFontSize(doc: jsPDF, text: string, maxW: number, startPt: number, style: 'normal' | 'bold'): number {
  let size = startPt;
  doc.setFont('helvetica', style);
  for (let i = 0; i < 40; i += 1) {
    doc.setFontSize(size);
    if (doc.getTextWidth(text) <= maxW || size <= 3) return size;
    size -= 0.25;
  }
  return size;
}

/** Small coloured contact icon: filled circle + white letter (T / P / @ / W). */
function drawIcon(doc: jsPDF, cx: number, cy: number, color: readonly number[], letter: string): void {
  doc.setFillColor(color[0], color[1], color[2]);
  doc.circle(cx, cy, 0.95, 'F');
  doc.setTextColor(255, 255, 255);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(3.8);
  doc.text(letter, cx, cy + 0.42, { align: 'center' });
}

/** One contact line: icon at the leading edge + text beside it. */
function drawContactLine(
  doc: jsPDF, x: number, baseline: number, align: 'left' | 'right',
  color: readonly number[], letter: string, text: string, zoneW: number,
): void {
  const iconX = align === 'left' ? x + 0.95 : x - 0.95;
  drawIcon(doc, iconX, baseline - 0.85, color, letter);
  doc.setTextColor(...INK);
  doc.setFont('helvetica', 'normal');
  const size = fitFontSize(doc, text, zoneW - 4.5, 7.2, 'normal');
  doc.setFontSize(size);
  doc.text(text, align === 'left' ? x + 2.6 : x - 2.6, baseline, { align });
}

/** A heater-style shield outline (bezier sides approximated with segments),
 *  drawn as an open path — the panel's emblem. */
function drawShield(doc: jsPDF, cx: number, top: number, w: number, h: number, strokeW: number): void {
  const x0 = cx - w / 2;
  const y0 = top;
  const sideY = y0 + h * 0.42;
  // right-side curve: from (x0+w, sideY) to (cx, y0+h)
  const pts: [number, number][] = [];
  const steps = 10;
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    const x = x0 + w - (w / 2) * t * t; // ease-in toward the centre
    const y = sideY + (y0 + h - sideY) * Math.pow(t, 0.8);
    pts.push([x, y]);
  }
  const leftPts: [number, number][] = [];
  for (let i = steps; i >= 0; i -= 1) {
    const t = i / steps;
    const x = x0 + (w / 2) * t * t;
    const y = sideY + (y0 + h - sideY) * Math.pow(t, 0.8);
    leftPts.push([x, y]);
  }
  doc.setDrawColor(255, 255, 255);
  doc.setLineWidth(strokeW);
  doc.setLineJoin('round');
  // top edge
  doc.line(x0, y0, x0 + w, y0);
  // right side: straight then curve
  doc.line(x0 + w, y0, x0 + w, sideY);
  for (let i = 1; i < pts.length; i += 1) {
    doc.line(pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]);
  }
  // left side: curve then straight
  for (let i = 1; i < leftPts.length; i += 1) {
    doc.line(leftPts[i - 1][0], leftPts[i - 1][1], leftPts[i][0], leftPts[i][1]);
  }
  doc.line(x0, sideY, x0, y0);
}

/** The complete built-in letterhead band — call BEFORE any page content. */
export function drawBuiltInLetterhead(doc: jsPDF, brand: NocLetterheadBrand): void {
  const panelX = LH_PAGE_W / 2 - LH_PANEL_W / 2;
  const panelR = panelX + LH_PANEL_W;
  const leftX = LH_MARGIN;
  const rightX = LH_PAGE_W - LH_MARGIN;

  // centre black panel (flush with the page top, full band height)
  doc.setFillColor(0, 0, 0);
  doc.rect(panelX, 0, LH_PANEL_W, LH_BAND_H, 'F');

  // ---- left zone: company name + rule + phone / address --------------------
  doc.setTextColor(...INK);
  const nameSize = fitFontSize(doc, brand.companyName, panelX - leftX - 6, 9.5, 'bold');
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(nameSize);
  doc.text(brand.companyName, leftX, 15.4);
  doc.setDrawColor(26, 26, 26);
  doc.setLineWidth(0.4);
  doc.line(leftX, 18.6, panelX - 3, 18.6);
  if (brand.phone) drawContactLine(doc, leftX, 27, 'left', ICON_COLORS.phone, 'T', brand.phone, panelX - leftX - 3);
  if (brand.address) drawContactLine(doc, leftX, 31.6, 'left', ICON_COLORS.address, 'P', brand.address, panelX - leftX - 3);

  // ---- right zone: company name + rule + email / website -------------------
  doc.setTextColor(...INK);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(nameSize);
  doc.text(brand.companyName, rightX, 15.4, { align: 'right' });
  doc.line(panelR + 3, 18.6, rightX, 18.6);
  if (brand.email) drawContactLine(doc, rightX, 27, 'right', ICON_COLORS.email, '@', brand.email, rightX - panelR - 3);
  if (brand.website) drawContactLine(doc, rightX, 31.6, 'right', ICON_COLORS.website, 'W', brand.website, rightX - panelR - 3);

  // ---- centre panel: shield emblem + brand word + full name ----------------
  const cx = LH_PAGE_W / 2;
  drawShield(doc, cx, 5.6, 11.5, 13, 0.55);
  drawShield(doc, cx, 7.2, 8.3, 10.2, 0.25);
  // chevron band inside the shield
  doc.setLineWidth(0.55);
  doc.line(cx - 2.6, 13.4, cx, 14.6);
  doc.line(cx, 14.6, cx + 2.6, 13.4);
  // big brand word ("ASM"), shrunk to fit the panel
  const wordSize = fitFontSize(doc, brand.brandWord, LH_PANEL_W - 7, 17, 'bold');
  doc.setTextColor(255, 255, 255);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(wordSize);
  doc.text(brand.brandWord, cx, 25.6, { align: 'center' });
  // full company name, tiny, up to two lines
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(5.4);
  const nameLines = doc.splitTextToSize(brand.companyName.toUpperCase(), LH_PANEL_W - 5) as string[];
  const lines = nameLines.slice(0, 2);
  lines.forEach((line, i) => {
    doc.text(line, cx, 28.6 + i * 2.3, { align: 'center' });
  });

  // ---- thin rule closing the band across the full content width ------------
  doc.setDrawColor(17, 17, 17);
  doc.setLineWidth(0.45);
  doc.line(leftX, LH_BAND_RULE_Y, rightX, LH_BAND_RULE_Y);
}

/** The footer bar at the bottom of every soft-copy page: full-width rule +
 *  the centred tagline. Mirrors the reference letter's footer strip. */
export function drawBuiltInFooterBar(doc: jsPDF, tagline: string): void {
  doc.setDrawColor(0, 0, 0);
  doc.setLineWidth(0.4);
  doc.line(LH_MARGIN, FOOTER_BAR_RULE_Y, LH_PAGE_W - LH_MARGIN, FOOTER_BAR_RULE_Y);
  if (tagline.trim()) {
    doc.setTextColor(17, 17, 17);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(7.8);
    doc.text(tagline.trim(), LH_PAGE_W / 2, FOOTER_BAR_TEXT_Y, { align: 'center' });
  }
}
