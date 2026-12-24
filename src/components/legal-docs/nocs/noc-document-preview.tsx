'use client';

// ============================================================================
// PULSE Workforce OS — NOC live document preview (A4, HTML twin of the PDF)
// ----------------------------------------------------------------------------
// Renders the SAME layout the jsPDF engine draws (lib/noc-pdf.ts): reserved
// letterhead band, recipient block + date, subject, project, declaration,
// the 6-column employee table, closing / signature / seal. The two PDF modes
// differ ONLY by the letterhead background — switching never moves content.
// ============================================================================

import type { NocOutputMode, NocRecord } from '@/lib/types';
import { formatNocDate, nocPlaceholderContext, renderNocText } from '@/lib/noc';
import { cn } from '@/lib/utils';

export function NocDocumentPreview({
  noc,
  mode,
  letterheadUrl,
  sealUrl,
  signatureUrl,
  className,
}: {
  noc: NocRecord;
  mode: NocOutputMode;
  letterheadUrl?: string | null;
  sealUrl?: string | null;
  signatureUrl?: string | null;
  className?: string;
}) {
  const layout = noc.layout_config ?? { letterhead_reserve_mm: 42, footer_reserve_mm: 20 };
  const reservePct = (Math.max(30, layout.letterhead_reserve_mm) / 297) * 100;
  const footerPct = (Math.max(14, layout.footer_reserve_mm) / 297) * 100;
  const ctx = nocPlaceholderContext(noc);
  const sidePct = (16 / 210) * 100;

  return (
    <div
      className={cn(
        'relative mx-auto aspect-[210/297] w-full max-w-[520px] select-none overflow-hidden rounded-lg border border-black/10 bg-white text-[#18181d] shadow-2xl',
        className,
      )}
      aria-label="NOC document preview"
    >
      {/* full-page letterhead artwork — ONLY the soft-copy mode draws it */}
      {mode === 'with_letterhead' && letterheadUrl && (
         
        <img
          src={letterheadUrl}
          alt=""
          className="absolute inset-0 h-full w-full object-fill"
          draggable={false}
        />
      )}

      {/* the document body — identical position in BOTH modes (PRD §8.2) */}
      <div
        className="relative flex h-full flex-col"
        style={{
          paddingTop: `${reservePct}%`,
          paddingBottom: `${footerPct}%`,
          paddingLeft: `${sidePct}%`,
          paddingRight: `${sidePct}%`,
        }}
      >
        {/* recipient block + date */}
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 text-[10px] leading-[1.55]">
            <p>To,</p>
            <p className="font-bold">M/s. {noc.recipient_company || '—'}</p>
            {noc.recipient_po_box && <p>P.O. Box: {noc.recipient_po_box}</p>}
            {noc.recipient_location && <p>{noc.recipient_location}</p>}
          </div>
          <p className="shrink-0 text-[10px] font-bold">Date: {formatNocDate(noc.noc_date) || '—'}</p>
        </div>

        {/* subject + project */}
        <p className="mt-[4%] text-[12px] font-bold">
          Subject: {renderNocText(noc.subject || 'NO OBJECTION CERTIFICATE', ctx)}
        </p>
        <p className="mt-[1.5%] text-[10px]">Project: {noc.project_name || '—'}</p>

        {/* declaration */}
        {noc.body_content.trim() && (
          <p className="mt-[3%] whitespace-pre-wrap text-justify text-[10px] leading-[1.6]">
            {renderNocText(noc.body_content, ctx)}
          </p>
        )}

        {/* employee table */}
        {noc.employees.length > 0 && (
          <table className="mt-[4%] w-full table-fixed border-collapse text-[8.5px]">
            <thead>
              <tr className="bg-[#eef0f4]">
                <th className="border border-[#b4b4bc] px-1 py-1 text-left font-bold" style={{ width: '7.9%' }}>Sl.No</th>
                <th className="border border-[#b4b4bc] px-1 py-1 text-left font-bold" style={{ width: '29.2%' }}>Name of Employee</th>
                <th className="border border-[#b4b4bc] px-1 py-1 text-left font-bold" style={{ width: '14.6%' }}>Trade</th>
                <th className="border border-[#b4b4bc] px-1 py-1 text-left font-bold" style={{ width: '19.1%' }}>Company</th>
                <th className="border border-[#b4b4bc] px-1 py-1 text-left font-bold" style={{ width: '13.5%' }}>Nationality</th>
                <th className="border border-[#b4b4bc] px-1 py-1 text-left font-bold" style={{ width: '15.7%' }}>Passport</th>
              </tr>
            </thead>
            <tbody>
              {noc.employees.map((emp) => (
                <tr key={emp.id} className="align-top">
                  <td className="border border-[#b4b4bc] px-1 py-[3px]">{emp.serial_number}</td>
                  <td className="border border-[#b4b4bc] px-1 py-[3px]">{emp.employee_name}</td>
                  <td className="border border-[#b4b4bc] px-1 py-[3px]">{emp.trade || '—'}</td>
                  <td className="border border-[#b4b4bc] px-1 py-[3px]">{emp.company || '—'}</td>
                  <td className="border border-[#b4b4bc] px-1 py-[3px]">{emp.nationality || '—'}</td>
                  <td className="border border-[#b4b4bc] px-1 py-[3px]">{emp.passport_number || '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        {/* closing + signature / seal */}
        <div className="mt-auto flex items-end justify-between gap-4 pt-[5%]">
          <div className="min-w-0">
            <p className="text-[10px] font-bold">{renderNocText(noc.closing_content || 'Thanks & Regards', ctx)}</p>
            <p className="mt-[2%] text-[10px] font-bold">{noc.issuing_company_name}</p>
            {sealUrl && (
               
              <img src={sealUrl} alt="" className="mt-[8%] h-14 w-14 object-contain opacity-90" draggable={false} />
            )}
          </div>
          <div className="flex shrink-0 flex-col items-end text-right">
            {signatureUrl ? (
               
              <img src={signatureUrl} alt="" className="h-12 w-32 object-contain" draggable={false} />
            ) : (
              <div className="h-12 w-32 border-b border-[#18181d]" />
            )}
            {noc.signature_name && <p className="mt-[3%] text-[9px] font-bold">{noc.signature_name}</p>}
            {noc.signature_phone && <p className="text-[8px] text-[#60606a]">{noc.signature_phone}</p>}
            {noc.signature_email && <p className="text-[8px] text-[#60606a]">{noc.signature_email}</p>}
          </div>
        </div>
      </div>

      {/* hard-copy hint — the reserved letterhead band stays blank */}
      {mode === 'without_letterhead' && (
        <div className="absolute left-2 top-1 rounded bg-black/5 px-1.5 py-0.5 text-[7px] uppercase tracking-wide text-black/35">
          Letterhead area reserved — print on pre-printed paper
        </div>
      )}
    </div>
  );
}
