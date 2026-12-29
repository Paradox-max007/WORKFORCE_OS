'use client';

// ============================================================================
// PULSE Workforce OS — NOC live document preview (A4, HTML twin of the PDF)
// ----------------------------------------------------------------------------
// Renders the SAME layout the jsPDF engine draws (lib/noc-pdf.ts): letterhead
// band, "Noc:" reference line, recipient block + date, subject, project,
// declaration (justified, issuer name bold), the reference letter's 6-column
// employee table, the stacked closing block with the blue underlined email,
// the seal + signature stamp and the footer tagline bar.
//
// When the NOC has many employees the preview splits into SEPARATE A4 sheets
// — every sheet carries the same letterhead, repeated table header and footer
// bar, exactly like the paginated PDF. The two PDF modes differ ONLY by the
// letterhead: uploaded artwork, the BUILT-IN vector clone (no artwork
// stored), or a blank band for pre-printed paper (hard copy).
//
// Uploaded letterhead artwork is used AT ITS TRUE SHAPE, never stretched:
// a full A4 sheet becomes the page background, a letterhead PORTION (header
// strip) spans the top of the page at its natural aspect and the content
// starts below it — the shared classifier in lib/noc-letterhead.ts decides,
// so the preview and the printed PDF match exactly.
// ============================================================================

import { useEffect, useState } from 'react';
import type { NocEmployeeRow, NocOutputMode, NocRecord } from '@/lib/types';
import { NOC_FOOTER_TAGLINE } from '@/lib/types';
import { formatNocDate, nocBodySegments, nocPlaceholderContext, renderNocText } from '@/lib/noc';
import {
  classifyFooterArtwork, classifyLetterheadArtwork, LH_PAGE_H, LH_PAGE_W, nocBrandWord,
  nocContentBottomMm, nocContentTopMm,
  type NocFooterArtworkLayout, type NocLetterheadArtworkLayout,
} from '@/lib/noc-letterhead';
import { cn } from '@/lib/utils';

// ---------------------------------------------------------------------------
// Preview pagination — mirrors the PDF engine's flow with the same mm
// geometry (estimated text wrapping; the engine measures with real font
// metrics, so the split can differ by a row on edge cases).
// ---------------------------------------------------------------------------

const ROW_LINE_H = 3.9;
const ROW_PAD_Y = 1.5;
const ROW_MIN_H = 8;
const TABLE_HEADER_H = 9;
const CLOSING_H = 32;

/** Approximate wrapped line count: Helvetica averages ~0.5em per character. */
function estLines(text: string | null | undefined, widthMm: number, fontPt: number): number {
  if (!text) return 1;
  const charWmm = fontPt * 0.5 * 0.3528;
  return Math.max(1, Math.ceil((text.length * charWmm) / Math.max(8, widthMm)));
}

const PREVIEW_COLS: { key: keyof NocEmployeeRow | 'no'; w: number }[] = [
  { key: 'no', w: 19 },
  { key: 'employee_name', w: 35.6 },
  { key: 'trade', w: 18 },
  { key: 'company', w: 55.8 },
  { key: 'nationality', w: 26 },
  { key: 'passport_number', w: 23.6 },
];

function estimateRowH(emp: NocEmployeeRow): number {
  const lines = PREVIEW_COLS.map((col) =>
    col.key === 'no'
      ? 1
      : estLines((col.key === 'company' ? emp.company : emp[col.key] as string | null) || '—', col.w - 2.8, 8.5),
  );
  return Math.max(ROW_MIN_H, Math.max(...lines) * ROW_LINE_H + ROW_PAD_Y * 2);
}

/** Split the employee rows into per-page chunks (the closing block reserves
 *  the bottom of the last sheet, like the engine's ensureSpace). */
export function paginateNocEmployees(noc: NocRecord, topY: number, bottomY: number): NocEmployeeRow[][] {
  if (noc.employees.length === 0) return [[]];
  // page-1 height above the table (reference line → declaration)
  const toLines = 2 + (noc.recipient_po_box ? 1 : 0) + (noc.recipient_location ? 1 : 0);
  const bodyLines = noc.body_content.trim()
    ? estLines(renderNocText(noc.body_content, nocPlaceholderContext(noc)), 178, 10.5)
    : 0;
  const preTable = 5.4 + toLines * 5.2 + 3.6 + 5.6 + 8.5 + (bodyLines ? bodyLines * 4.9 + 5 : 0);

  const pages: NocEmployeeRow[][] = [];
  let avail = bottomY - topY - preTable - TABLE_HEADER_H;
  let cur: NocEmployeeRow[] = [];
  noc.employees.forEach((emp) => {
    const h = estimateRowH(emp);
    if (h > avail && cur.length > 0) {
      pages.push(cur);
      cur = [];
      avail = bottomY - topY - TABLE_HEADER_H;
    }
    cur.push(emp);
    avail -= h;
  });
  pages.push(cur);
  // the closing block needs the bottom of the LAST sheet — when the table
  // fills it, the closing moves to a fresh page (same as the PDF engine)
  if (avail < CLOSING_H) pages.push([]);
  return pages;
}

// ---------------------------------------------------------------------------
// The built-in letterhead — HTML twin of the vector art in lib/noc-letterhead
// ---------------------------------------------------------------------------

function ContactLine({
  color, letter, text, side, top,
}: { color: string; letter: string; text: string; side: 'left' | 'right'; top: string }) {
  return (
    <p
      className={cn(
        'absolute flex items-center gap-[0.5cqw] text-[1.21cqw] leading-none text-[#111]',
        top,
        side === 'left' ? 'left-0' : 'right-0 flex-row-reverse',
      )}
    >
      <span
        className="flex size-[0.95cqw] shrink-0 items-center justify-center rounded-full text-[0.55cqw] font-bold leading-none text-white"
        style={{ backgroundColor: color }}
        aria-hidden
      >
        {letter}
      </span>
      <span className="max-w-[31cqw] truncate">{text}</span>
    </p>
  );
}

function BuiltInLetterhead({ noc }: { noc: NocRecord }) {
  const brand = {
    companyName: noc.issuing_company_name || '—',
    brandWord: nocBrandWord(noc.issuing_company_name),
    phone: noc.signature_phone || null,
    address: noc.layout_config?.issuer_address || null,
    email: noc.signature_email || null,
    website: noc.layout_config?.issuer_website || null,
  };
  // brand word shrinks to fit the black panel (like the engine's fitFontSize)
  const wordCqw = Math.min(2.86, 25.4 / (brand.brandWord.length * 0.62) / 2.1);
  return (
    <div className="absolute inset-x-0 top-0 h-[11.78%]" aria-hidden>
      {/* centre black panel — shield emblem + brand word + full name */}
      <div className="absolute inset-y-0 left-1/2 w-[15.43%] -translate-x-1/2 bg-black">
        <svg viewBox="0 0 115 130" className="absolute left-1/2 top-[16%] w-[35.5%] -translate-x-1/2" fill="none">
          <path d="M6 5 H109 V56 Q109 99 57.5 124 Q6 99 6 56 Z" stroke="#fff" strokeWidth="5" />
          <path d="M19 16 H96 V57 Q96 93 57.5 111 Q19 93 19 57 Z" stroke="#fff" strokeWidth="2" />
          <path d="M40 68 L57.5 76 L75 68" stroke="#fff" strokeWidth="5" />
        </svg>
        <p
          className="absolute inset-x-0 top-[52%] text-center font-bold uppercase leading-none text-white"
          style={{ fontSize: `${wordCqw.toFixed(2)}cqw` }}
        >
          {brand.brandWord}
        </p>
        <p className="absolute inset-x-[7%] top-[78%] text-center text-[0.9cqw] uppercase leading-[1.3] text-white">
          {brand.companyName}
        </p>
      </div>
      {/* left zone — company name + phone / address (full band height so the
          percentage tops resolve against the band, not a zero-height box) */}
      <div className="absolute inset-y-0 left-[7.62%] w-[34.6%]">
        <p className="absolute left-0 top-[36%] w-full truncate text-[1.6cqw] font-bold uppercase leading-none text-[#111]">
          {brand.companyName}
        </p>
        <div className="absolute inset-x-0 top-[53%] h-[0.19cqw] bg-[#1a1a1a]" />
        {brand.phone && <ContactLine color="#129e4a" letter="T" text={brand.phone} side="left" top="top-[68%]" />}
        {brand.address && <ContactLine color="#1f2937" letter="P" text={brand.address} side="left" top="top-[82%]" />}
      </div>
      {/* right zone — company name + email / website (mirrored) */}
      <div className="absolute inset-y-0 right-[7.62%] w-[33.2%]">
        <p className="absolute left-0 top-[36%] w-full truncate text-right text-[1.6cqw] font-bold uppercase leading-none text-[#111]">
          {brand.companyName}
        </p>
        <div className="absolute inset-x-0 top-[53%] h-[0.19cqw] bg-[#1a1a1a]" />
        {brand.email && <ContactLine color="#d93025" letter="@" text={brand.email} side="right" top="top-[68%]" />}
        {brand.website && <ContactLine color="#1a73e8" letter="W" text={brand.website} side="right" top="top-[82%]" />}
      </div>
      {/* thin rule closing the band */}
      <div className="absolute inset-x-[7.62%] bottom-0 h-[0.17cqw] bg-[#111]" />
    </div>
  );
}

function FooterTaglineBar({ tagline }: { tagline: string }) {
  return (
    <div className="absolute bottom-[3.7%] left-[7.62%] right-[7.62%] border-t-[0.2cqw] border-black pt-[0.6cqw]" aria-hidden>
      {tagline.trim() && (
        <p className="text-center text-[1.31cqw] font-bold leading-none text-[#111]">{tagline}</p>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Uploaded artwork measurement — classify band vs full page from the image's
// natural pixel size (same classifiers the PDF engine uses), so the preview
// places the artwork EXACTLY where the PDF will print it.
// ---------------------------------------------------------------------------

function useArtworkLayout<T>(
  url: string | null | undefined,
  classify: (w: number, h: number) => T,
): T | null {
  // remember the measurement TOGETHER WITH the url it belongs to, so a change
  // of artwork (or clearing it) naturally falls back to null until the new
  // image has been measured — no synchronous state resets needed
  const [measured, setMeasured] = useState<{ url: string; layout: T | null } | null>(null);
  useEffect(() => {
    if (!url) return;
    let cancelled = false;
    const img = new Image();
    img.onload = () => {
      if (!cancelled) {
        setMeasured({ url, layout: classify(img.naturalWidth, img.naturalHeight) });
      }
    };
    img.onerror = () => {
      if (!cancelled) setMeasured({ url, layout: null });
    };
    img.src = url;
    return () => { cancelled = true; };
  }, [url]);
  return measured && measured.url === url ? measured.layout : null;
}

const useLetterheadArtwork = (url?: string | null): NocLetterheadArtworkLayout | null =>
  useArtworkLayout(url, classifyLetterheadArtwork);

const useFooterArtwork = (url?: string | null): NocFooterArtworkLayout | null =>
  useArtworkLayout(url, classifyFooterArtwork);

// ---------------------------------------------------------------------------
// One A4 sheet
// ---------------------------------------------------------------------------

function Sheet({
  noc, mode, letterheadUrl, artwork, footerUrl, footerArt, signAndSealUrl, employees, isFirst, isLast, totalPages, pageNumber,
}: {
  noc: NocRecord;
  mode: NocOutputMode;
  letterheadUrl?: string | null;
  artwork?: NocLetterheadArtworkLayout | null;
  footerUrl?: string | null;
  footerArt?: NocFooterArtworkLayout | null;
  signAndSealUrl?: string | null;
  employees: NocEmployeeRow[];
  isFirst: boolean;
  isLast: boolean;
  totalPages: number;
  pageNumber: number;
}) {
  const layout = noc.layout_config ?? { letterhead_reserve_mm: 42, footer_reserve_mm: 20 };
  const topY = nocContentTopMm(mode, layout.letterhead_reserve_mm, artwork ?? null);
  const bottomY = nocContentBottomMm(mode, layout.footer_reserve_mm, footerArt ?? null);
  const ctx = nocPlaceholderContext(noc);
  const useBuiltIn = mode === 'with_letterhead' && !letterheadUrl;
  const tagline = noc.layout_config?.footer_tagline ?? NOC_FOOTER_TAGLINE;
  const bodySegments = nocBodySegments(noc.body_content || '', ctx, noc.issuing_company_name);

  return (
    <div
      className="@container relative mx-auto aspect-[210/297] w-full select-none overflow-hidden rounded-lg border border-black/10 bg-white text-[#111] shadow-2xl"
      aria-label={`NOC document preview — page ${pageNumber} of ${totalPages}`}
    >
      {/* uploaded letterhead artwork — AT ITS TRUE SHAPE, never stretched:
          a full A4 sheet becomes the page background (fitted, centred), a
          letterhead portion / header strip spans the top of the page at its
          natural aspect with the content starting below it (shared classifier
          lib/noc-letterhead.ts — same placement the PDF prints) */}
      {mode === 'with_letterhead' && letterheadUrl && artwork && (
        artwork.kind === 'band' ? (
          <img
            src={letterheadUrl}
            alt=""
            className="absolute top-0 object-fill"
            style={{
              left: `${((artwork.x / LH_PAGE_W) * 100).toFixed(2)}%`,
              width: `${((artwork.w / LH_PAGE_W) * 100).toFixed(2)}%`,
              height: `${((artwork.h / LH_PAGE_H) * 100).toFixed(2)}%`,
            }}
            draggable={false}
          />
        ) : (
          <img
            src={letterheadUrl}
            alt=""
            className="absolute inset-0 h-full w-full object-contain"
            draggable={false}
          />
        )
      )}
      {/* no artwork stored → the built-in vector letterhead + footer bar */}
      {useBuiltIn && <BuiltInLetterhead noc={noc} />}
      {useBuiltIn && !footerUrl && <FooterTaglineBar tagline={tagline} />}
      {/* uploaded footer artwork — the bottom-band twin of the letterhead:
          spans the bottom of the page at its TRUE shape, never stretched
          (shared classifier lib/noc-letterhead.ts — same placement the PDF
          prints; content reserves its height via nocContentBottomMm) */}
      {mode === 'with_letterhead' && footerUrl && footerArt && (
        <img
          src={footerUrl}
          alt=""
          className="absolute object-fill"
          style={{
            left: `${((footerArt.x / LH_PAGE_W) * 100).toFixed(2)}%`,
            top: `${((footerArt.y / LH_PAGE_H) * 100).toFixed(2)}%`,
            width: `${((footerArt.w / LH_PAGE_W) * 100).toFixed(2)}%`,
            height: `${((footerArt.h / LH_PAGE_H) * 100).toFixed(2)}%`,
          }}
          draggable={false}
        />
      )}

      {/* the document body — identical position in BOTH modes (PRD §8.2).
          Vertical padding in cqw (a fraction of the sheet WIDTH): CSS percentage
          paddings resolve against width, and the sheet's aspect is locked, so
          cqw keeps the mm-accurate top/footer reserves at any preview size. */}
      <div
        className="relative flex h-full flex-col"
        style={{
          paddingTop: `${((topY / 210) * 100).toFixed(2)}cqw`,
          paddingBottom: `${(((297 - bottomY) / 210) * 100).toFixed(2)}cqw`,
          paddingLeft: '7.62%',
          paddingRight: '7.62%',
        }}
      >
        {isFirst && (
          <>
            {/* reference line */}
            <p className="self-end text-[1.76cqw] leading-none">Noc: {noc.noc_reference ?? 'DRAFT'}</p>
            {/* recipient block (left, bold) + date (right) */}
            <div className="mt-[2.4cqw] flex items-start justify-between gap-3 text-[1.76cqw] font-bold leading-[1.6]">
              <div className="min-w-0">
                <p>To:</p>
                <p>M/s {noc.recipient_company || '—'}</p>
                {noc.recipient_po_box && <p>PO Box {noc.recipient_po_box}</p>}
                {noc.recipient_location && <p>{noc.recipient_location}</p>}
              </div>
              <p className="shrink-0">Date: {formatNocDate(noc.noc_date) || '—'}</p>
            </div>
            {/* subject + project — value indented like the reference letter */}
            <p className="mt-[3.4cqw] text-[1.93cqw] font-bold leading-none">
              <span className="inline-block w-[11.3cqw]">Subject:</span>
              {renderNocText(noc.subject || 'NO OBJECTION CERTIFICATE', ctx)}
            </p>
            <p className="mt-[2.4cqw] text-[1.76cqw] font-bold leading-none">
              <span className="inline-block w-[11.3cqw]">Project:</span>
              {noc.project_name || '—'}
            </p>
            {/* declaration — justified, issuer name bold */}
            {bodySegments.length > 0 && (
              <p className="mt-[3.6cqw] text-justify text-[1.76cqw] leading-[2.33cqw]">
                {bodySegments.map((seg, i) => (seg.bold ? <b key={i}>{seg.text}</b> : <span key={i}>{seg.text}</span>))}
              </p>
            )}
          </>
        )}

        {/* employee table — reference styling: black grid, centred cells.
            A continuation sheet that only carries the closing block (the
            table exactly filled the previous page) shows no table. */}
        {(employees.length > 0 || (isFirst && noc.employees.length === 0)) && (
        <table className="mt-[2.8cqw] w-full table-fixed border-collapse">
          <thead>
            <tr>
              <th className="border border-black px-[0.6cqw] py-[1cqw] text-center align-middle text-[1.51cqw] font-bold leading-[1.25]" style={{ width: '10.67%' }}>
                Sn.No<br /><span className="text-[1.27cqw]">Continues</span>
              </th>
              <th className="border border-black px-[0.6cqw] py-[1cqw] text-center align-middle text-[1.51cqw] font-bold leading-[1.25]" style={{ width: '20%' }}>Name</th>
              <th className="border border-black px-[0.6cqw] py-[1cqw] text-center align-middle text-[1.51cqw] font-bold leading-[1.25]" style={{ width: '10.11%' }}>Trade</th>
              <th className="border border-black px-[0.6cqw] py-[1cqw] text-center align-middle text-[1.51cqw] font-bold leading-[1.25]" style={{ width: '31.35%' }}>Company</th>
              <th className="border border-black px-[0.6cqw] py-[1cqw] text-center align-middle text-[1.51cqw] font-bold leading-[1.25]" style={{ width: '14.61%' }}>Nationality</th>
              <th className="border border-black px-[0.6cqw] py-[1cqw] text-center align-middle text-[1.51cqw] font-bold leading-[1.25]" style={{ width: '13.26%' }}>Passport</th>
            </tr>
          </thead>
          <tbody>
            {employees.length === 0 && (
              <tr>
                <td colSpan={6} className="border border-black px-1 py-[1.4cqw] text-center text-[1.43cqw] text-black/35">— no employees selected —</td>
              </tr>
            )}
            {employees.map((emp) => (
              <tr key={emp.id} className="align-middle">
                <td className="border border-black px-[0.6cqw] py-[1.1cqw] text-center align-middle text-[1.43cqw] leading-[1.35]">{emp.serial_number}</td>
                <td className="border border-black px-[0.6cqw] py-[1.1cqw] text-center align-middle text-[1.43cqw] leading-[1.35]">{emp.employee_name}</td>
                <td className="border border-black px-[0.6cqw] py-[1.1cqw] text-center align-middle text-[1.43cqw] leading-[1.35]">{emp.trade || '—'}</td>
                <td className="border border-black px-[0.6cqw] py-[1.1cqw] text-center align-middle text-[1.43cqw] leading-[1.35]">{emp.company || '—'}</td>
                <td className="border border-black px-[0.6cqw] py-[1.1cqw] text-center align-middle text-[1.43cqw] leading-[1.35]">{emp.nationality || '—'}</td>
                <td className="border border-black px-[0.6cqw] py-[1.1cqw] text-center align-middle text-[1.43cqw] leading-[1.35]">{emp.passport_number || '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
        )}

        {/* closing block — bottom-left stack, the combined SIGN & SEAL stamp
            on the right. pb mirrors the engine's 8mm breathing room above the
            footer so the email never crowds the footer band. */}
        {isLast && (
          <div className="mt-auto flex items-end justify-between gap-4 pt-[3cqw] pb-[3.8cqw]">
            <div className="min-w-0 space-y-[1cqw] text-[1.76cqw] font-bold leading-none">
              <p>{renderNocText(noc.closing_content || 'Thanks & Regard', ctx)}</p>
              {/* the NOC's own (possibly abbreviated) company name wins —
                  falls back to the full issuing company name */}
              <p>{noc.closing_company_name?.trim() || noc.issuing_company_name}</p>
              {noc.signature_name && <p>{noc.signature_name}</p>}
              {noc.signature_phone && <p>{noc.signature_phone}</p>}
              {noc.signature_email && (
                <p className="text-[#0000ff] underline">{noc.signature_email}</p>
              )}
            </div>
            {signAndSealUrl && (
              <img
                src={signAndSealUrl}
                alt=""
                className="h-[16.5cqw] w-[26.4cqw] shrink-0 object-contain object-right-bottom"
                draggable={false}
              />
            )}
          </div>
        )}
      </div>

      {/* hard-copy hint — the reserved letterhead band stays blank */}
      {mode === 'without_letterhead' && isFirst && (
        <div className="absolute left-2 top-1 rounded bg-black/5 px-1.5 py-0.5 text-[7px] uppercase tracking-wide text-black/35">
          Letterhead area reserved — print on pre-printed paper
        </div>
      )}
      {totalPages > 1 && (
        <div className="absolute bottom-[0.8%] right-[2%] text-[0.85cqw] text-black/30">
          Page {pageNumber} of {totalPages}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// The preview — one A4 sheet per PDF page
// ---------------------------------------------------------------------------

export function NocDocumentPreview({
  noc,
  mode,
  letterheadUrl,
  footerUrl,
  signAndSealUrl,
  className,
}: {
  noc: NocRecord;
  mode: NocOutputMode;
  letterheadUrl?: string | null;
  footerUrl?: string | null;
  signAndSealUrl?: string | null;
  className?: string;
}) {
  const artwork = useLetterheadArtwork(letterheadUrl);
  const footerArt = useFooterArtwork(footerUrl);
  const layout = noc.layout_config ?? { letterhead_reserve_mm: 42, footer_reserve_mm: 20 };
  const topY = nocContentTopMm(mode, layout.letterhead_reserve_mm, artwork);
  const bottomY = nocContentBottomMm(mode, layout.footer_reserve_mm, footerArt);
  const pages = paginateNocEmployees(noc, topY, bottomY);

  return (
    <div className={cn('mx-auto w-full max-w-[720px] space-y-3', className)}>
      {pages.map((employees, i) => (
        <Sheet
          key={i}
          noc={noc}
          mode={mode}
          letterheadUrl={letterheadUrl}
          artwork={artwork}
          footerUrl={footerUrl}
          footerArt={footerArt}
          signAndSealUrl={signAndSealUrl}
          employees={employees}
          isFirst={i === 0}
          isLast={i === pages.length - 1}
          totalPages={pages.length}
          pageNumber={i + 1}
        />
      ))}
    </div>
  );
}
