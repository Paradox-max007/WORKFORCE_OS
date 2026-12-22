'use client';

// ============================================================================
// PULSE Workforce OS — ICP bulk import (Legal / Documentation → ICP Expiry)
// ----------------------------------------------------------------------------
// The PRD §4 import engine UI:
//   • Import from ICP (Bulk Paste) — paste the ICP website listing, parse into
//     a preview (English + Arabic names, UID, profession, expiry, nationality,
//     ICP status), validate, commit with a full audit;
//   • Import Excel File — virus/macro scanned (lib/file-guard), headers mapped
//     flexibly (workers name / UID / actual ICP expiry…), same preview;
//   • duplicate resolution is AUTOMATIC (the smart-date rule in lib/icp.ts): a
//     pasted row is a duplicate only when BOTH the name and the unified
//     number match an existing record on the same company sheet. A duplicate
//     never rewrites the record — only the expiry date is touched, and only
//     when it changes something: empty → filled, different → refreshed to the
//     pasted (latest) date, identical → skipped. The preview shows the exact
//     action per row before anything is committed;
//   • import history: every batch keeps counts + the original pasted text.
// ============================================================================

import {
  AlertTriangle, CalendarClock, CheckCircle2, ClipboardPaste, FileSpreadsheet, FileUp,
  History, Loader2, Plus, ShieldCheck, SkipForward, Upload, X,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { dataApi } from '@/lib/data';
import { scanCellValues, scanUploadedFile } from '@/lib/file-guard';
import {
  icpExcelRowToParsed, isIcpDuplicate, ICP_PASTE_SAMPLE, parseIcpPasteText, resolveIcpDuplicate,
} from '@/lib/icp';
import { cn } from '@/lib/utils';
import type {
  Company, IcpImportBatch, IcpParsedRow, IcpTrackingRecord,
} from '@/lib/types';

/** one preview row = parsed row + its automatic duplicate resolution */
interface PreviewRow {
  row: IcpParsedRow;
  duplicateOf: IcpTrackingRecord | null;
}

export function IcpImportDialog({
  open, initialMode, companies, records, defaultCompanyId, onClose,
}: {
  open: boolean;
  initialMode: 'paste' | 'excel';
  companies: Company[];
  records: IcpTrackingRecord[];
  defaultCompanyId: string;
  onClose: () => void;
}) {
  const [mode, setMode] = useState<'paste' | 'excel'>(initialMode);
  const [companyId, setCompanyId] = useState(defaultCompanyId || companies[0]?.id || '');
  const [pasteText, setPasteText] = useState('');
  const [preview, setPreview] = useState<PreviewRow[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [fileName, setFileName] = useState('');
  const [batches, setBatches] = useState<IcpImportBatch[]>([]);

  useEffect(() => { if (open) setMode(initialMode); }, [open, initialMode]);
  useEffect(() => { if (open && defaultCompanyId) setCompanyId((c) => c || defaultCompanyId); }, [open, defaultCompanyId]);
  useEffect(() => {
    if (!open) return;
    dataApi.listIcpImportBatches()
      .then(setBatches)
      .catch(() => setBatches([]));
  }, [open]);

  const reset = () => {
    setPasteText('');
    setPreview(null);
    setFileName('');
  };

  const close = () => { reset(); onClose(); };

  // ---- parse: bulk paste ------------------------------------------------------
  const parsePaste = () => {
    if (!companyId) { toast.error('Pick the company sheet first'); return; }
    const parsed = parseIcpPasteText(pasteText);
    if (parsed.length === 0) {
      toast.error('Nothing could be parsed', { description: 'Each record needs a "Unified Number: …" line — copy the listing straight from the ICP website.' });
      return;
    }
    setPreview(parsed.map((row) => ({ row, duplicateOf: findDuplicate(row, companyId, records) })));
    toast.success(`${parsed.length} record${parsed.length === 1 ? '' : 's'} parsed`, {
      description: 'Check the preview — warnings never block an import, errors do.',
    });
  };

  // ---- parse: Excel file (virus scan → parse → cell screening) ---------------
  const onFileChosen = async (file: File | undefined) => {
    if (!file || !companyId) return;
    setScanning(true);
    setFileName(file.name);
    try {
      const guard = await scanUploadedFile(file, { kind: 'xlsx', maxBytes: 10 * 1024 * 1024, expectedExts: ['xlsx'] });
      if (!guard.ok) {
        toast.error('Upload refused', { description: guard.threat ?? 'The file did not pass the security scan.' });
        setScanning(false);
        return;
      }
      const XLSX = await import('xlsx');
      const wb = XLSX.read(guard.bytes ?? new Uint8Array(await file.arrayBuffer()), { type: 'array', cellDates: true });
      if (wb.SheetNames.length === 0) { toast.error('The workbook has no sheets'); setScanning(false); return; }
      const sheetRows = XLSX.utils.sheet_to_json<Record<string, unknown>>(wb.Sheets[wb.SheetNames[0]], { defval: '', raw: true });
      if (sheetRows.length === 0) { toast.error('The first sheet has no data rows'); setScanning(false); return; }

      // cell-level malware / formula-injection screening
      const threat = scanCellValues(
        sheetRows.flatMap((r) => Object.values(r).map((v) => String(v ?? ''))).slice(0, 5000),
      );
      if (threat) { toast.error('Upload refused', { description: threat }); setScanning(false); return; }

      const parsed = sheetRows.map(icpExcelRowToParsed).filter((r) => r.employee_name || r.unified_number);
      if (parsed.length === 0) {
        toast.error('No recognisable rows', { description: 'Expected headers like WORKERS NAME, UID NUMBER, ACTUAL ICP EXPIRY…' });
        setScanning(false);
        return;
      }
      setPreview(parsed.map((row) => ({ row, duplicateOf: findDuplicate(row, companyId, records) })));
      toast.success(`${parsed.length} row${parsed.length === 1 ? '' : 's'} read from ${file.name}`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'The file could not be read');
    } finally {
      setScanning(false);
    }
  };

  // ---- commit ------------------------------------------------------------------
  const importable = useMemo(
    () => (preview ?? []).filter((p) => p.row.errors.length === 0 && p.row.employee_name.trim()),
    [preview],
  );
  const dupCount = useMemo(() => (preview ?? []).filter((p) => p.duplicateOf).length, [preview]);
  const dateUpdates = useMemo(
    () => (preview ?? []).filter((p) => p.duplicateOf && resolveIcpDuplicate(p.duplicateOf, p.row).action === 'update_date').length,
    [preview],
  );

  const commit = async () => {
    if (!companyId || !preview || importable.length === 0 || busy) return;
    setBusy(true);
    try {
      const result = await dataApi.importIcpRecords({
        company_id: companyId,
        source: mode === 'paste' ? 'icp_paste' : 'excel',
        rows: preview.map((p) => p.row),
        rawText: mode === 'paste' ? pasteText : `Excel file: ${fileName}`,
      });
      toast.success('Import complete', {
        description: `${result.created} created · ${result.updated} updated · ${result.skipped} skipped · ${result.failed} failed — audited as batch ${result.batch.id.slice(0, 8)}.`,
      });
      close();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'The import failed');
    } finally {
      setBusy(false);
    }
  };

  const company = companies.find((c) => c.id === companyId);

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) close(); }}>
      <DialogContent className="max-h-[88vh] overflow-y-auto sm:max-w-4xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Upload size={17} className="text-brand" /> Import ICP records
          </DialogTitle>
          <DialogDescription>
            Bulk-import workers copied from the ICP website or from an Excel file into the{' '}
            <span className="font-medium text-foreground">{company?.name ?? '…'}</span> sheet. Duplicates are matched on the same name AND Unified Number.
          </DialogDescription>
        </DialogHeader>

        {/* company + mode */}
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Company sheet *</Label>
            <Select value={companyId} onValueChange={(v) => { setCompanyId(v); setPreview(null); }}>
              <SelectTrigger className="h-10 w-full"><SelectValue placeholder="Pick the company" /></SelectTrigger>
              <SelectContent>
                {companies.map((c) => (
                  <SelectItem key={c.id} value={c.id}>{c.name}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Source</Label>
            <Tabs value={mode} onValueChange={(v) => { setMode(v as 'paste' | 'excel'); setPreview(null); }}>
              <TabsList className="w-full">
                <TabsTrigger value="paste" className="flex-1 gap-1.5"><ClipboardPaste size={13} /> ICP Paste</TabsTrigger>
                <TabsTrigger value="excel" className="flex-1 gap-1.5"><FileSpreadsheet size={13} /> Excel File</TabsTrigger>
              </TabsList>
            </Tabs>
          </div>
        </div>

        {/* ---- paste mode ---- */}
        {mode === 'paste' && (
          <div className="space-y-2">
            <Label className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Pasted ICP listing</Label>
            <textarea
              value={pasteText}
              onChange={(e) => setPasteText(e.target.value)}
              rows={8}
              dir="auto"
              placeholder={'EDDY DUSABERUGIRA\nايدى دوسابيروغيرا\nUnified Number: 89011506\nVisa Holder - Employment  30/01/2027  BURUNDI  USED\n\n…paste as many records as you copied'}
              className="w-full rounded-md border border-input bg-transparent px-3 py-2 font-mono text-xs shadow-sm placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            />
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-sky-500/20 bg-sky-500/[0.06] px-3 py-2 text-[11px] text-muted-foreground">
              <span>
                Each record: <b>NAME</b> line + optional <b>Arabic name</b> line + <b>Unified Number: …</b> + the
                profession line with the <b>date</b>, <b>nationality</b> and <b>status</b>. Dates: 30/01/2027, 2027-01-30, 30 Jan 2027.
                Existing records with the <b>same name + UID</b>: identical expiry → skipped, missing/changed expiry → only the date is updated.
              </span>
              <Button variant="ghost" size="sm" className="h-6 gap-1 px-2 text-[11px]" onClick={() => setPasteText(ICP_PASTE_SAMPLE)}>
                Use sample
              </Button>
            </div>
            <Button className="gap-1.5" onClick={parsePaste} disabled={!pasteText.trim() || !companyId}>
              <ClipboardPaste size={14} /> Parse {pasteText.trim() ? `(${parseIcpPasteText(pasteText).length} records detected)` : ''}
            </Button>
          </div>
        )}

        {/* ---- excel mode ---- */}
        {mode === 'excel' && (
          <div className="space-y-2">
            <Label className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Excel file (.xlsx)</Label>
            <label className="flex cursor-pointer flex-col items-center justify-center gap-2 rounded-lg border border-dashed p-6 text-center transition-colors hover:border-brand/50 hover:bg-brand/[0.03]">
              <FileUp size={22} className="text-brand" />
              <span className="text-sm font-medium">{fileName || 'Choose the .xlsx file'}</span>
              <span className="text-[11px] text-muted-foreground">
                Headers are matched flexibly — WORKERS NAME · ARABIC NAME · UID NUMBER · ACTUAL ICP EXPIRY · NATIONALITY · ICP STATUS · PROFESSION
              </span>
              <input
                type="file"
                accept=".xlsx"
                className="hidden"
                onChange={(e) => { const f = e.target.files?.[0]; if (f) void onFileChosen(f); e.currentTarget.value = ''; }}
              />
            </label>
            {scanning && (
              <p className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                <ShieldCheck size={12} className="text-emerald-500" /> Virus, macro &amp; formula screening…
              </p>
            )}
          </div>
        )}

        {/* ---- preview ---- */}
        {preview && (
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                Preview — {importable.length} importable / {preview.length} detected
                {dupCount > 0 && <span className="ml-2 rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-bold text-amber-600 dark:text-amber-400">{dupCount} duplicate{dupCount === 1 ? '' : 's'} · {dateUpdates} date update{dateUpdates === 1 ? '' : 's'}</span>}
              </p>
              {dupCount > 0 && (
                <p className="text-[11px] text-muted-foreground">
                  Same name + UID: identical expiry → skipped · missing/changed expiry → only the date is updated
                </p>
              )}
            </div>
            <div className="max-h-72 overflow-auto rounded-lg border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="px-2 py-2 text-[10px] uppercase">Worker</TableHead>
                    <TableHead className="px-2 py-2 text-[10px] uppercase">Arabic name</TableHead>
                    <TableHead className="px-2 py-2 text-[10px] uppercase">UID</TableHead>
                    <TableHead className="px-2 py-2 text-[10px] uppercase">Profession</TableHead>
                    <TableHead className="px-2 py-2 text-[10px] uppercase">Actual expiry</TableHead>
                    <TableHead className="px-2 py-2 text-[10px] uppercase">Nationality</TableHead>
                    <TableHead className="px-2 py-2 text-[10px] uppercase">ICP status</TableHead>
                    <TableHead className="px-2 py-2 text-[10px] uppercase">Validation</TableHead>
                    {dupCount > 0 && <TableHead className="px-2 py-2 text-[10px] uppercase">Import action</TableHead>}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {preview.map((p, i) => {
                    const ok = p.row.errors.length === 0 && !!p.row.employee_name.trim();
                    return (
                      <TableRow key={i} className={cn(!ok && 'opacity-60')}>
                        <TableCell className="max-w-[160px] truncate px-2 py-1.5 text-xs font-medium">{p.row.employee_name || '—'}</TableCell>
                        <TableCell dir="rtl" className="max-w-[130px] truncate px-2 py-1.5 text-xs">{p.row.arabic_name ?? '—'}</TableCell>
                        <TableCell className="px-2 py-1.5 font-mono text-xs">{p.row.unified_number || '—'}</TableCell>
                        <TableCell className="max-w-[150px] truncate px-2 py-1.5 text-xs">{p.row.profession ?? '—'}</TableCell>
                        <TableCell className="whitespace-nowrap px-2 py-1.5 text-xs">{p.row.actual_icp_expiry_date ?? 'No Expiry'}</TableCell>
                        <TableCell className="px-2 py-1.5 text-xs">{p.row.nationality ?? '—'}</TableCell>
                        <TableCell className="px-2 py-1.5 text-xs">{p.row.icp_status ?? '—'}</TableCell>
                        <TableCell className="px-2 py-1.5">
                          {p.row.errors.length > 0 ? (
                            <span title={p.row.errors.join(' · ')} className="inline-flex items-center gap-1 rounded-full border border-rose-500/25 bg-rose-500/10 px-1.5 py-0.5 text-[10px] font-medium text-rose-600 dark:text-rose-400">
                              <X size={10} /> {p.row.errors[0].split('—')[0]}
                            </span>
                          ) : p.row.warnings.length > 0 ? (
                            <span title={p.row.warnings.join(' · ')} className="inline-flex items-center gap-1 rounded-full border border-amber-500/25 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium text-amber-600 dark:text-amber-400">
                              <AlertTriangle size={10} /> {p.row.warnings.length} warning{p.row.warnings.length === 1 ? '' : 's'}
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/25 bg-emerald-500/10 px-1.5 py-0.5 text-[10px] font-medium text-emerald-600 dark:text-emerald-400">
                              <CheckCircle2 size={10} /> Valid
                            </span>
                          )}
                        </TableCell>
                        {dupCount > 0 && (
                          <TableCell className="px-2 py-1.5">
                            {(() => {
                              if (!p.duplicateOf) {
                                return <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/25 bg-emerald-500/10 px-1.5 py-0.5 text-[10px] font-medium text-emerald-600 dark:text-emerald-400"><Plus size={10} /> New record</span>;
                              }
                              const decision = resolveIcpDuplicate(p.duplicateOf, p.row);
                              return decision.action === 'update_date' ? (
                                <span
                                  title={decision.wasEmpty
                                    ? `Existing record has no expiry date — the date ${p.row.actual_icp_expiry_date} will be added, nothing else changes`
                                    : `Expiry ${p.duplicateOf.actual_icp_expiry_date} → ${p.row.actual_icp_expiry_date} (latest pasted date) — nothing else changes`}
                                  className="inline-flex items-center gap-1 rounded-full border border-sky-500/25 bg-sky-500/10 px-1.5 py-0.5 text-[10px] font-medium text-sky-600 dark:text-sky-400"
                                >
                                  <CalendarClock size={10} /> {decision.wasEmpty ? 'Add expiry date' : 'Update expiry date'}
                                </span>
                              ) : (
                                <span
                                  title={decision.reason === 'same_date'
                                    ? `Expiry date already ${p.duplicateOf.actual_icp_expiry_date} — identical, nothing to change`
                                    : 'The pasted row has no expiry date — nothing to update'}
                                  className="inline-flex items-center gap-1 rounded-full border border-zinc-500/25 bg-zinc-500/10 px-1.5 py-0.5 text-[10px] font-medium text-zinc-500"
                                >
                                  <SkipForward size={10} /> {decision.reason === 'same_date' ? 'Skip — same date' : 'Skip — no new date'}
                                </span>
                              );
                            })()}
                          </TableCell>
                        )}
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </div>
          </div>
        )}

        {/* ---- import history ---- */}
        {batches.length > 0 && !preview && (
          <div className="rounded-lg border bg-muted/30">
            <p className="flex items-center gap-1.5 border-b px-3 py-2 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
              <History size={12} /> Recent imports
            </p>
            <div className="max-h-32 overflow-y-auto">
              {batches.slice(0, 6).map((b) => (
                <p key={b.id} className="flex flex-wrap items-center gap-x-2 border-b border-border/40 px-3 py-1.5 text-[11px] text-muted-foreground last:border-0">
                  <span className="font-medium text-foreground">{b.company_name}</span>
                  <span>{b.source === 'icp_paste' ? 'ICP paste' : 'Excel'}</span>
                  <span>· {b.total_detected} detected → {b.successful} new, {b.updated} updated, {b.skipped} skipped, {b.failed} failed</span>
                  <span className="ml-auto">{b.imported_by_name ?? '—'}</span>
                </p>
              ))}
            </div>
          </div>
        )}

        <DialogFooter className="gap-2">
          <Button variant="outline" onClick={close} disabled={busy}>Close</Button>
          <Button className="gap-1.5" onClick={() => void commit()} disabled={busy || !preview || importable.length === 0}>
            {busy ? <Loader2 size={14} className="animate-spin" /> : <Upload size={14} />}
            Confirm Import{preview ? ` (${importable.length})` : ''}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function findDuplicate(row: IcpParsedRow, companyId: string, records: IcpTrackingRecord[]): IcpTrackingRecord | null {
  return records.find((r) => isIcpDuplicate(row, r, companyId)) ?? null;
}
