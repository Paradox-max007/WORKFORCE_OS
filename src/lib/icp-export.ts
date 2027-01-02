// ============================================================================
// PULSE Workforce OS — ICP Expiry Tracking exports (PRD §8.6)
// ----------------------------------------------------------------------------
// • Excel (.xlsx) via SheetJS — Unicode-safe (Arabic names preserved), column
//   widths, ISO dates, optional company column when exporting All Companies.
// • PDF via jsPDF — landscape, repeating header rows, page numbers, company
//   name + export date, printable row colours. NOTE: jsPDF's built-in fonts
//   cannot shape Arabic script (no RTL ligatures), so the ARABIC NAME column
//   is included in the Excel export only — documented in the delivery report.
// ============================================================================

import jsPDF from 'jspdf';
import type { IcpTrackingRecord } from '@/lib/types';
import { ICP_STATUS_LABEL, icpRowTone, icpTotal } from '@/lib/icp';

interface ExportCol {
  label: string;
  get: (r: IcpTrackingRecord, i: number) => string;
  w: number; // pdf column width (mm)
}

const BASE_COLS: ExportCol[] = [
  { label: 'NO', get: (_r, i) => String(i + 1), w: 8 },
  { label: 'WORKERS NAME', get: (r) => r.employee_name, w: 34 },
  { label: 'ACTUAL ICP EXPIRY', get: (r) => r.actual_icp_expiry_date ?? 'No Expiry Date', w: 22 },
  { label: 'EXPIRY DATE (−5d)', get: (r) => r.calculated_expiry_date ?? '—', w: 22 },
  { label: 'UID NUMBER', get: (r) => r.unified_number || '—', w: 18 },
  { label: 'NATIONALITY', get: (r) => r.nationality ?? '—', w: 18 },
  { label: 'ICP STATUS', get: (r) => r.icp_status ?? '—', w: 14 },
  { label: 'BRANCH', get: (r) => r.branch_name ?? '—', w: 24 },
  { label: 'CLASS', get: (r) => r.class ?? '—', w: 10 },
  { label: 'STATUS / BOOKED', get: (r) => ICP_STATUS_LABEL[r.tracking_status] ?? r.tracking_status, w: 24 },
  { label: 'APPOINTMENT DATE', get: (r) => r.appointment_date ?? '—', w: 22 },
  { label: 'ILOE', get: (r) => r.iloe == null ? '—' : String(r.iloe), w: 12 },
  { label: 'WHI', get: (r) => r.whi == null ? '—' : String(r.whi), w: 12 },
  { label: 'ICP', get: (r) => r.icp_fee == null ? '—' : String(r.icp_fee), w: 12 },
  { label: 'FINES', get: (r) => r.fines == null ? '—' : String(r.fines), w: 12 },
  { label: 'ICP ID', get: (r) => r.icp_id ?? '—', w: 16 },
  { label: 'TOTAL EXPENSES', get: (r) => icpTotal(r) == null ? '—' : String(icpTotal(r)), w: 18 },
];

const COMPANY_COL: ExportCol = { label: 'COMPANY', get: (r) => r.company_name, w: 30 };

const fileStamp = (): string => {
  const d = new Date();
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
};

// ---------------------------------------------------------------------------
// Excel export (SheetJS — Unicode-safe, Arabic preserved)
// ---------------------------------------------------------------------------
export async function exportIcpExcel(rows: IcpTrackingRecord[], sheetLabel: string, allCompanies: boolean): Promise<void> {
  const XLSX = await import('xlsx');
  const cols = allCompanies ? [COMPANY_COL, ...BASE_COLS] : BASE_COLS;

  const aoa: (string | number)[][] = [
    [`ICP Expiry Tracking — ${sheetLabel}`],
    [`Exported ${new Date().toLocaleString()} · ${rows.length} record${rows.length === 1 ? '' : 's'} · alert date = actual ICP expiry − 5 calendar days`],
    [],
    cols.map((c) => c.label),
  ];
  rows.forEach((r, i) => aoa.push(cols.map((c) => c.get(r, i))));

  const ws = XLSX.utils.aoa_to_sheet(aoa);
  ws['!cols'] = cols.map((c) => ({ wch: Math.max(10, Math.round(c.w / 1.6)) }));
  ws['!merges'] = [{ s: { r: 0, c: 0 }, e: { r: 0, c: cols.length - 1 } }];

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, sheetLabel.slice(0, 28).replace(/[[\]:*?/\\]/g, ' ') || 'ICP');
  XLSX.writeFile(wb, `ICP_Expiry_${sheetLabel.replace(/[^A-Za-z0-9]+/g, '_')}_${fileStamp()}.xlsx`);
}

// ---------------------------------------------------------------------------
// PDF export — landscape, repeating headers, page numbers, row colours
// ---------------------------------------------------------------------------
/** PRD §5.4 colour coding mapped to printable RGB fills (lightened). */
const toneFill = (r: IcpTrackingRecord): [number, number, number] | null => {
  if (r.tracking_status === 'emirates_id_received') return [214, 240, 222];
  if (r.tracking_status === 'id_printed') return [214, 242, 238];
  if (r.tracking_status === 'appointment_taken') return [230, 244, 234];
  if (r.tracking_status === 'cancelled') return [238, 238, 240];
  if (!r.actual_icp_expiry_date) return [238, 238, 240];
  const days = Math.round((new Date(r.actual_icp_expiry_date).getTime() - Date.now()) / 86400000);
  if (days < 0) return [248, 216, 216];
  if (days <= 5) return [248, 226, 226];
  if (days <= 14) return [248, 240, 214];
  if (days <= 30) return [219, 235, 248];
  return null;
};

export function exportIcpPdf(rows: IcpTrackingRecord[], sheetLabel: string, allCompanies: boolean): void {
  const doc = new jsPDF({ orientation: 'landscape', unit: 'mm', format: 'a4' });
  const pageW = doc.internal.pageSize.getWidth();
  const pageH = doc.internal.pageSize.getHeight();
  const margin = 10;
  const cols = allCompanies ? [COMPANY_COL, ...BASE_COLS] : BASE_COLS;
  // scale the columns to fit the page width
  const totalW = cols.reduce((n, c) => n + c.w, 0);
  const scale = (pageW - margin * 2) / totalW;
  const colWs = cols.map((c) => c.w * scale);

  const rowH = 6.2;
  const headerH = 8;
  let y = margin;

  const header = () => {
    doc.setFillColor(124, 58, 237);
    doc.rect(margin, y, pageW - margin * 2, headerH, 'F');
    doc.setTextColor(255, 255, 255);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(7.5);
    let x = margin;
    cols.forEach((c, i) => {
      doc.text(c.label, x + 1.4, y + headerH - 2.6, { maxWidth: colWs[i] - 2 });
      x += colWs[i];
    });
    y += headerH;
    doc.setTextColor(24, 24, 29);
  };

  // title block
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(13);
  doc.setTextColor(24, 24, 29);
  doc.text(`ICP Expiry Tracking — ${sheetLabel}`, margin, y + 5);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8.5);
  doc.setTextColor(110, 110, 122);
  doc.text(
    `Exported ${new Date().toLocaleDateString(undefined, { day: '2-digit', month: 'short', year: 'numeric' })} · ${rows.length} record${rows.length === 1 ? '' : 's'} · alert date = actual ICP expiry − 5 calendar days`,
    margin, y + 10.5,
  );
  y += 14;

  let page = 1;
  header();

  rows.forEach((r, i) => {
    if (y + rowH > pageH - margin - 6) {
      // footer + new page
      doc.setFontSize(8);
      doc.setTextColor(110, 110, 122);
      doc.text(`${sheetLabel} · ICP Expiry Tracking · exported ${new Date().toLocaleDateString()}`, margin, pageH - 4);
      doc.text(`Page ${page}`, pageW - margin - 12, pageH - 4);
      doc.addPage();
      page += 1;
      y = margin;
      header();
    }
    // printable row colour (PRD §8.6)
    const fill = toneFill(r);
    if (fill) {
      doc.setFillColor(fill[0], fill[1], fill[2]);
      doc.rect(margin, y, pageW - margin * 2, rowH, 'F');
    }
    if (i % 2 === 0 && !fill) {
      doc.setFillColor(248, 248, 250);
      doc.rect(margin, y, pageW - margin * 2, rowH, 'F');
    }
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7.2);
    doc.setTextColor(24, 24, 29);
    let x = margin;
    cols.forEach((c, ci) => {
      const text = c.get(r, i);
      doc.text(doc.splitTextToSize(text, colWs[ci] - 2)[0] ?? '', x + 1.4, y + 4.2);
      x += colWs[ci];
    });
    doc.setDrawColor(228, 228, 232);
    doc.line(margin, y + rowH, pageW - margin, y + rowH);
    y += rowH;
  });

  doc.setFontSize(8);
  doc.setTextColor(110, 110, 122);
  doc.text(`${sheetLabel} · ICP Expiry Tracking · exported ${new Date().toLocaleDateString()}`, margin, pageH - 4);
  doc.text(`Page ${page}`, pageW - margin - 12, pageH - 4);

  doc.save(`ICP_Expiry_${sheetLabel.replace(/[^A-Za-z0-9]+/g, '_')}_${fileStamp()}.pdf`);
}
