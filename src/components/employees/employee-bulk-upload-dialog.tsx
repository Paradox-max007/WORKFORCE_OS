'use client';

// ============================================================================
// PULSE Workforce OS — Bulk Upload Employees (Excel / CSV / JSON)
// ----------------------------------------------------------------------------
// Wizard opened from the Employee Management page and the Add New Employee
// page. Flow (exactly as requested):
//   1. the admin FIRST picks the format of the file they will upload
//   2. clicking a format shows the EXAMPLE file (preview table) which can be
//      downloaded and used as the template
//   3. the filled file is uploaded → virus/malware scan → parse → validate
//   4. Full Name is mandatory: one empty name rejects the whole file with a
//      clear message listing the offending rows — nothing is added
//   5. a review table shows every parsed employee (+ warnings) before the
//      admin confirms; creation streams live progress and the list refreshes
//      in realtime when the dialog closes
// ============================================================================

import { useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import {
  Braces, Check, Download, FileSpreadsheet, Loader2, Plus, RotateCcw, ShieldAlert,
  ShieldCheck, Table, TriangleAlert, Upload, X,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import { cn } from '@/lib/utils';
import { dataApi } from '@/lib/data';
import { scanUploadedFile } from '@/lib/file-guard';
import {
  BULK_FORMATS, BULK_TEMPLATE_COLUMNS, BULK_TEMPLATE_ROWS, type BulkFormat, type BulkValidation,
  downloadBulkTemplate, runBulkImportPipeline, templateFileName,
} from '@/lib/employee-bulk';
import type { CampWithCount, SiteWithCount } from '@/lib/types';

type Phase = 'pick' | 'scanning' | 'review' | 'rejected' | 'importing' | 'result';

const SCAN_STEPS = [
  'Verifying file signature & size',
  'Virus, macro & malware scan',
  'Reading rows from the file',
  'Validating employees (Full Name is mandatory)',
] as const;

interface ScanStep { label: string; state: 'pending' | 'run' | 'done' | 'fail' }
const freshSteps = (): ScanStep[] => SCAN_STEPS.map((label) => ({ label, state: 'pending' }));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface ImportFailure { rowNo: number; name: string; reason: string }

export function EmployeeBulkUploadDialog({
  open, onOpenChange, sites, camps, existingCodes,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** resolvable sites — already access-scoped by the parent (granted branches only) */
  sites: SiteWithCount[];
  /** active camps */
  camps: CampWithCount[];
  /** employee codes that already exist (case is normalised here) */
  existingCodes: string[];
}) {
  const [format, setFormat] = useState<BulkFormat | null>(null);
  const [phase, setPhase] = useState<Phase>('pick');
  const [fileName, setFileName] = useState<string | null>(null);
  const [steps, setSteps] = useState<ScanStep[]>(freshSteps());
  const [rejectMsg, setRejectMsg] = useState<string | null>(null);
  const [validation, setValidation] = useState<BulkValidation | null>(null);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [result, setResult] = useState<{ added: number; failed: ImportFailure[] } | null>(null);

  const inputRef = useRef<HTMLInputElement>(null);
  const [inputKey, setInputKey] = useState(0);

  const codeSet = useMemo(
    () => new Set(existingCodes.map((c) => c.toLowerCase())),
    [existingCodes],
  );

  // fresh state for the next time the dialog opens — runs on CLOSE (a user
  // interaction), never as a cascading render
  const resetAll = () => {
    setFormat(null); setPhase('pick'); setFileName(null); setSteps(freshSteps());
    setRejectMsg(null); setValidation(null); setProgress(null); setResult(null);
    setInputKey((k) => k + 1);
  };

  const closeDialog = () => {
    if (phase === 'importing') return; // keep the dialog locked while importing
    resetAll();
    onOpenChange(false);
  };

  // ------------------------------------------------------------------
  // format selection → template download
  // ------------------------------------------------------------------
  const pickFormat = (f: BulkFormat) => {
    setFormat(f);
    setValidation(null);
    setRejectMsg(null);
  };

  const downloadTemplate = async () => {
    if (!format) return;
    try {
      await downloadBulkTemplate(format);
      toast.success(`${BULK_FORMATS.find((x) => x.id === format)?.label} template downloaded`, {
        description: 'Replace the example rows with your employees — keep the header row exactly as it is.',
      });
    } catch {
      toast.error('The template could not be downloaded');
    }
  };

  // ------------------------------------------------------------------
  // upload → security scan → parse → validate
  // ------------------------------------------------------------------
  const onFileChosen = async (file: File | undefined) => {
    if (!file || !format) return;
    setFileName(file.name);
    setPhase('scanning');
    const nextSteps = freshSteps();

    const mark = (idx: number, state: ScanStep['state']) => {
      nextSteps[idx] = { ...nextSteps[idx], state };
      setSteps([...nextSteps]);
    };
    const fail = (idx: number, msg: string) => {
      mark(idx, 'fail');
      setRejectMsg(msg);
      setPhase('rejected');
    };

    try {
      // 1 — signature + size + name screening
      mark(0, 'run');
      const guard = await scanUploadedFile(file, {
        kind: format === 'excel' ? 'xlsx' : format,
        maxBytes: 10 * 1024 * 1024,
        expectedExts: [format === 'excel' ? 'xlsx' : format],
      });
      mark(0, 'done');

      // 2 — container / macro / formula screening result
      mark(1, 'run');
      await sleep(260); // let the shield read as a real scan
      if (!guard.ok) { fail(1, guard.threat ?? 'The file did not pass the security scan.'); return; }
      mark(1, 'done');

      // 3 + 4 — parse rows, then map & validate
      mark(2, 'run');
      const outcome = await runBulkImportPipeline(file, format, guard, {
        sites,
        camps,
        existingCodes: codeSet,
        rowOffset: format === 'json' ? 1 : 2,
      });
      if (!outcome.ok) {
        // parse errors blame step 3, validation errors blame step 4
        const isValidationError = !!outcome.validation;
        mark(2, 'done');
        fail(3, outcome.error ?? 'The file could not be processed.');
        if (!isValidationError) { nextSteps[2] = { ...nextSteps[2], state: 'fail' }; setSteps([...nextSteps]); }
        return;
      }
      mark(2, 'done');
      mark(3, 'run');
      await sleep(180);
      mark(3, 'done');

      setValidation(outcome.validation ?? null);
      setPhase('review');
    } catch (err) {
      fail(1, err instanceof Error ? err.message : 'The file could not be processed.');
    }
  };

  // ------------------------------------------------------------------
  // create employees one by one, with live progress
  // ------------------------------------------------------------------
  const startImport = async () => {
    if (!validation || validation.rows.length === 0) return;
    const rows = validation.rows;
    setPhase('importing');
    setProgress({ done: 0, total: rows.length });
    const failed: ImportFailure[] = [];
    let added = 0;
    for (let i = 0; i < rows.length; i++) {
      try {
        await dataApi.createEmployee(rows[i].input);
        added++;
      } catch (err) {
        failed.push({
          rowNo: rows[i].rowNo,
          name: rows[i].input.full_name,
          reason: err instanceof Error ? err.message : 'Unknown error',
        });
      }
      setProgress({ done: i + 1, total: rows.length });
    }
    setResult({ added, failed });
    setPhase('result');
    if (failed.length === 0) {
      toast.success(`${rows.length} employee${rows.length === 1 ? '' : 's'} added`, {
        description: 'They are already live in the Employee Management list.',
      });
      setTimeout(closeDialog, 1600);
    } else if (added > 0) {
      toast.warning(`${added} of ${rows.length} employees added`, {
        description: 'Scroll the summary to see which rows failed and why.',
      });
    } else {
      toast.error('No employees could be added', {
        description: failed[0] ? `Row ${failed[0].rowNo}: ${failed[0].reason}` : undefined,
      });
    }
  };

  const resetToPick = (keepFormat = true) => {
    setPhase('pick');
    setFileName(null);
    setRejectMsg(null);
    setValidation(null);
    setSteps(freshSteps());
    setInputKey((k) => k + 1);
    if (!keepFormat) setFormat(null);
  };

  const fmt = BULK_FORMATS.find((f) => f.id === format);
  const rows = validation?.rows ?? [];
  const warningCount = rows.filter((r) => r.warnings.length > 0).length;
  const PREVIEW_ROWS = 60;

  // =====================================================================
  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) closeDialog(); else onOpenChange(o); }}>
      <DialogContent
        className="flex max-h-[88vh] w-[min(56rem,94vw)] flex-col overflow-hidden"
        onInteractOutside={(e) => { if (phase === 'importing') e.preventDefault(); }}
        onEscapeKeyDown={(e) => { if (phase === 'importing') e.preventDefault(); }}
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <div className="flex size-8 items-center justify-center rounded-lg bg-brand/10 text-brand">
              <Upload size={16} />
            </div>
            Bulk Upload Employees
          </DialogTitle>
          <DialogDescription>
            Add a large quantity of employees at once from an Excel, CSV or JSON file. Every
            upload is scanned for viruses, macros and malicious formulas before anything is
            added. Full Name is mandatory in every row.
          </DialogDescription>
        </DialogHeader>

        <div className="-mx-1 min-h-0 flex-1 overflow-y-auto px-1">
          {/* ================= STEP 1 — FORMAT PICK ================= */}
          {phase === 'pick' && (
            <div className="space-y-5">
              <section>
                <StepLabel n={1} title="Select the format of the file you are uploading" />
                <div className="mt-2 grid grid-cols-1 gap-3 sm:grid-cols-3">
                  {BULK_FORMATS.map((f) => {
                    const Icon = f.id === 'excel' ? FileSpreadsheet : f.id === 'csv' ? Table : Braces;
                    const active = format === f.id;
                    return (
                      <button
                        key={f.id}
                        type="button"
                        onClick={() => pickFormat(f.id)}
                        data-testid={`bulk-format-${f.id}`}
                        className={cn(
                          'group flex flex-col items-start gap-1.5 rounded-xl border p-4 text-left transition-all',
                          'hover:border-brand/60 hover:bg-brand/5 active:scale-[0.99]',
                          active
                            ? 'border-brand bg-brand/10 shadow-md shadow-[var(--glow)] ring-2 ring-brand/40'
                            : 'border-border/70 bg-card',
                        )}
                      >
                        <span className="flex w-full items-center justify-between">
                          <span className={cn(
                            'flex size-9 items-center justify-center rounded-lg',
                            f.id === 'excel' && 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400',
                            f.id === 'csv' && 'bg-amber-500/10 text-amber-600 dark:text-amber-400',
                            f.id === 'json' && 'bg-sky-500/10 text-sky-600 dark:text-sky-400',
                          )}>
                            <Icon size={18} />
                          </span>
                          {active && <Check size={16} className="text-brand" />}
                        </span>
                        <span className="text-sm font-semibold">{f.label}</span>
                        <span className="text-[11px] leading-tight text-muted-foreground">{f.blurb}</span>
                      </button>
                    );
                  })}
                </div>
              </section>

              {/* ============ STEP 2 — EXAMPLE + TEMPLATE DOWNLOAD ============ */}
              {format && fmt && (
                <section>
                  <StepLabel n={2} title={`The ${fmt.label} example file — download it and use it as your template`} />
                    <div className="mt-2 rounded-xl border border-border/70 bg-card p-3">
                      <p className="text-[11px] leading-snug text-muted-foreground">
                        One employee per row · <span className="font-semibold text-foreground">Full Name is required</span> ·
                        Employee ID can stay blank (auto-generated) · Work Site and Camp must match the
                        names in PULSE exactly, or the employee is added without them.
                      </p>
                      <div className="mt-2.5 max-h-44 overflow-auto rounded-lg border border-border/60">
                        <table className="w-full min-w-max border-collapse text-[11px]">
                          <thead className="sticky top-0 bg-muted/80 backdrop-blur">
                            <tr>
                              <th className="px-2 py-1.5 text-left font-semibold">#</th>
                              {BULK_TEMPLATE_COLUMNS.map((c) => (
                                <th key={c.header} className="whitespace-nowrap px-2 py-1.5 text-left font-semibold">
                                  {c.header}{c.required && <span className="text-rose-500"> *</span>}
                                </th>
                              ))}
                            </tr>
                          </thead>
                          <tbody>
                            {BULK_TEMPLATE_ROWS.map((r, i) => (
                              <tr key={i} className="border-t border-border/50">
                                <td className="px-2 py-1 text-muted-foreground">{i + 1}</td>
                                {BULK_TEMPLATE_COLUMNS.map((c, ci) => (
                                  <td key={c.header} className="whitespace-nowrap px-2 py-1">
                                    {r[ci] === '' ? <span className="text-muted-foreground/50">—</span> : r[ci]}
                                  </td>
                                ))}
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                      <Button
                        type="button"
                        onClick={() => void downloadTemplate()}
                        className="mt-2.5 gap-1.5 font-semibold"
                        data-testid="bulk-download-template"
                      >
                        <Download size={15} /> Download {fmt.label} template ({templateFileName(format)})
                      </Button>
                    </div>
                  </section>
              )}

              {/* ============ STEP 3 — UPLOAD ============ */}
              {format && fmt && (
                <section>
                  <StepLabel n={3} title={`Upload your filled ${fmt.ext} file`} />
                  <button
                    type="button"
                    onClick={() => inputRef.current?.click()}
                    onDragOver={(e) => e.preventDefault()}
                    onDrop={(e) => {
                      e.preventDefault();
                      void onFileChosen(e.dataTransfer.files?.[0]);
                    }}
                    data-testid="bulk-upload-dropzone"
                    className="mt-2 flex w-full flex-col items-center gap-1.5 rounded-xl border-2 border-dashed border-border bg-card/50 px-4 py-8 text-center transition-colors hover:border-brand/60 hover:bg-brand/5"
                  >
                    <Upload size={24} className="text-brand" />
                    <span className="text-sm font-medium">
                      Click to choose your {fmt.ext} file — or drop it here
                    </span>
                    <span className="text-xs text-muted-foreground">
                      Up to 10 MB · 2000 employees per file · scanned for viruses before it is read
                    </span>
                  </button>
                  <input
                    key={inputKey}
                    ref={inputRef}
                    type="file"
                    accept={fmt.accept}
                    className="hidden"
                    data-testid="bulk-file-input"
                    aria-label={`Bulk upload ${fmt.label} file`}
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      e.target.value = '';
                      void onFileChosen(f);
                    }}
                  />
                </section>
              )}

              {!format && (
                <p className="rounded-lg border border-brand/25 bg-brand/5 px-3 py-2 text-[12px] text-muted-foreground">
                  Pick a format above first — the matching example file appears and can be downloaded
                  as your template.
                </p>
              )}
            </div>
          )}

          {/* ================= SECURITY SCAN ================= */}
          {phase === 'scanning' && (
            <div className="space-y-3 py-2">
              <div className="flex items-center gap-2.5 rounded-xl border border-border/70 bg-card px-4 py-3">
                <Loader2 size={18} className="animate-spin text-brand" />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium" title={fileName ?? ''}>{fileName}</p>
                  <p className="text-[11px] text-muted-foreground">Security check in progress — please wait…</p>
                </div>
              </div>
              <ol className="space-y-1.5">
                {steps.map((s) => (
                  <li
                    key={s.label}
                    className={cn(
                      'flex items-center gap-2.5 rounded-lg border px-3 py-2 text-[12.5px] transition-colors',
                      s.state === 'run' && 'border-brand/40 bg-brand/5',
                      s.state === 'done' && 'border-emerald-500/25 bg-emerald-500/[0.05]',
                      s.state === 'fail' && 'border-rose-500/40 bg-rose-500/[0.06]',
                      s.state === 'pending' && 'border-border/60 bg-card/50 opacity-70',
                    )}
                  >
                    {s.state === 'run' && <Loader2 size={15} className="shrink-0 animate-spin text-brand" />}
                    {s.state === 'done' && <Check size={15} className="shrink-0 text-emerald-500" />}
                    {s.state === 'fail' && <X size={15} className="shrink-0 text-rose-500" />}
                    {s.state === 'pending' && <span className="size-[15px] shrink-0 rounded-full border-2 border-border" />}
                    <span className={s.state === 'fail' ? 'font-medium text-rose-600 dark:text-rose-400' : ''}>{s.label}</span>
                  </li>
                ))}
              </ol>
            </div>
          )}

          {/* ================= REJECTED ================= */}
          {phase === 'rejected' && rejectMsg && (
            <div className="space-y-4 py-2">
              <div className="rounded-xl border border-rose-500/40 bg-rose-500/[0.06] p-4">
                <div className="flex items-start gap-3">
                  <ShieldAlert size={22} className="mt-0.5 shrink-0 text-rose-500" />
                  <div className="min-w-0">
                    <p className="text-sm font-semibold text-rose-600 dark:text-rose-400">
                      Upload rejected — nothing was added
                    </p>
                    <p className="mt-1.5 whitespace-pre-line break-words text-[13px] leading-relaxed text-foreground/90">
                      {rejectMsg}
                    </p>
                  </div>
                </div>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button type="button" onClick={() => resetToPick(true)} className="gap-1.5 font-semibold">
                  <RotateCcw size={15} /> Choose another file
                </Button>
                <Button type="button" variant="outline" onClick={() => resetToPick(false)}>
                  Change format
                </Button>
              </div>
            </div>
          )}

          {/* ================= REVIEW ================= */}
          {phase === 'review' && validation && (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-3 py-1 text-xs font-semibold text-emerald-600 dark:text-emerald-400">
                  <Check size={13} /> {rows.length} employee{rows.length === 1 ? '' : 's'} ready to add
                </span>
                {warningCount > 0 && (
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-amber-500/30 bg-amber-500/10 px-3 py-1 text-xs font-semibold text-amber-600 dark:text-amber-400">
                    <TriangleAlert size={13} /> {warningCount} with warnings
                  </span>
                )}
                <span className="inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-3 py-1 text-xs text-muted-foreground">
                  <ShieldCheck size={13} className="text-emerald-500" /> Security scan passed
                </span>
              </div>

              {validation.ignoredColumns.length > 0 && (
                <p className="rounded-lg border border-amber-500/25 bg-amber-500/[0.05] px-3 py-2 text-[12px] text-amber-700 dark:text-amber-400">
                  These columns were not recognised and were skipped: {validation.ignoredColumns.join(', ')}
                </p>
              )}

              <div className="max-h-72 overflow-auto rounded-xl border border-border/70">
                <table className="w-full min-w-max border-collapse text-[12px]">
                  <thead className="sticky top-0 z-10 bg-muted/90 backdrop-blur">
                    <tr>
                      {['Row', 'Full Name', 'Employee ID', 'Nationality', 'Phone', 'Trade / Position', 'Work Site', 'Camp', ''].map((h) => (
                        <th key={h} className="whitespace-nowrap px-2.5 py-2 text-left font-semibold">{h}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {rows.slice(0, PREVIEW_ROWS).map((r) => (
                      <tr key={r.rowNo} className="border-t border-border/50">
                        <td className="px-2.5 py-1.5 text-muted-foreground">{r.rowNo}</td>
                        <td className="max-w-44 truncate px-2.5 py-1.5 font-medium" title={r.input.full_name}>{r.input.full_name}</td>
                        <td className="px-2.5 py-1.5">
                          {r.input.employee_code
                            ? r.input.employee_code
                            : <span className="rounded bg-brand/10 px-1.5 py-0.5 text-[10.5px] font-semibold text-brand">Auto</span>}
                        </td>
                        <td className="px-2.5 py-1.5">{r.input.nationality ?? '—'}</td>
                        <td className="px-2.5 py-1.5">{r.input.phone ?? '—'}</td>
                        <td className="max-w-36 truncate px-2.5 py-1.5" title={r.input.position ?? ''}>{r.input.position ?? '—'}</td>
                        <td className="max-w-40 truncate px-2.5 py-1.5" title={r.siteName ?? ''}>
                          {r.siteName ?? <span className="text-muted-foreground">Idle</span>}
                        </td>
                        <td className="max-w-36 truncate px-2.5 py-1.5" title={r.campName ?? ''}>{r.campName ?? '—'}</td>
                        <td className="px-2.5 py-1.5">
                          {r.warnings.length > 0 && (
                            <span
                              className="inline-flex cursor-help items-center gap-1 rounded-full border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-[10.5px] font-semibold text-amber-600 dark:text-amber-400"
                              title={r.warnings.join('\n')}
                            >
                              <TriangleAlert size={11} /> {r.warnings.length}
                            </span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {rows.length > PREVIEW_ROWS && (
                  <p className="border-t border-border/50 px-3 py-2 text-[11.5px] text-muted-foreground">
                    + {rows.length - PREVIEW_ROWS} more rows will be added — all of them passed validation.
                  </p>
                )}
              </div>
              <p className="flex items-center gap-1.5 text-[11.5px] text-muted-foreground">
                <ShieldCheck size={13} className="shrink-0 text-emerald-500" />
                Every row already passed the virus scan and validation. Warnings (hover the amber badges) never block the import — they tell you what could not be matched.
              </p>
            </div>
          )}

          {/* ================= IMPORTING ================= */}
          {phase === 'importing' && progress && (
            <div className="space-y-4 py-6">
              <div className="flex items-center justify-center gap-2.5">
                <Loader2 size={20} className="animate-spin text-brand" />
                <p className="text-sm font-semibold">
                  Adding employees… {progress.done} of {progress.total}
                </p>
              </div>
              <div className="mx-auto h-2.5 w-full max-w-md overflow-hidden rounded-full bg-muted">
                <div
                  className="brand-gradient h-full rounded-full transition-all duration-200"
                  style={{ width: `${Math.round((progress.done / Math.max(1, progress.total)) * 100)}%` }}
                />
              </div>
              <p className="text-center text-[11.5px] text-muted-foreground">
                Keep this dialog open — the employee list refreshes by itself when it finishes.
              </p>
            </div>
          )}

          {/* ================= RESULT ================= */}
          {phase === 'result' && result && (
            <div className="space-y-3">
              {result.failed.length === 0 ? (
                <div className="flex items-center gap-3 rounded-xl border border-emerald-500/30 bg-emerald-500/[0.06] p-4">
                  <span className="flex size-10 items-center justify-center rounded-full bg-emerald-500/15 text-emerald-500">
                    <Check size={22} />
                  </span>
                  <div>
                    <p className="text-sm font-semibold text-emerald-600 dark:text-emerald-400">
                      All {result.added} employees were added
                    </p>
                    <p className="text-[12px] text-muted-foreground">Closing…</p>
                  </div>
                </div>
              ) : (
                <>
                  <div className="flex items-center gap-3 rounded-xl border border-amber-500/30 bg-amber-500/[0.06] p-4">
                    <span className="flex size-10 items-center justify-center rounded-full bg-amber-500/15 text-amber-500">
                      <TriangleAlert size={22} />
                    </span>
                    <div>
                      <p className="text-sm font-semibold text-amber-600 dark:text-amber-400">
                        {result.added} of {result.added + result.failed.length} employees were added
                      </p>
                      <p className="text-[12px] text-muted-foreground">
                        {result.failed.length} row{result.failed.length === 1 ? '' : 's'} could not be created — fix them in the file and upload just those rows again.
                      </p>
                    </div>
                  </div>
                  <div className="max-h-56 overflow-auto rounded-xl border border-border/70">
                    <table className="w-full border-collapse text-[12px]">
                      <thead className="sticky top-0 bg-muted/90 backdrop-blur">
                        <tr>
                          <th className="px-3 py-2 text-left font-semibold">Row</th>
                          <th className="px-3 py-2 text-left font-semibold">Full Name</th>
                          <th className="px-3 py-2 text-left font-semibold">Reason</th>
                        </tr>
                      </thead>
                      <tbody>
                        {result.failed.map((f) => (
                          <tr key={f.rowNo} className="border-t border-border/50">
                            <td className="px-3 py-1.5 text-muted-foreground">{f.rowNo}</td>
                            <td className="max-w-40 truncate px-3 py-1.5 font-medium" title={f.name}>{f.name}</td>
                            <td className="px-3 py-1.5 text-rose-600 dark:text-rose-400">{f.reason}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </>
              )}
            </div>
          )}
        </div>

        {/* ================= FOOTER ================= */}
        <DialogFooter className="gap-2 border-t border-border/60 pt-3">
          {phase === 'pick' && (
            <Button type="button" variant="outline" onClick={closeDialog}>Cancel</Button>
          )}
          {phase === 'review' && (
            <>
              <Button type="button" variant="outline" onClick={() => resetToPick(true)}>
                <RotateCcw size={15} className="mr-1.5" /> Start over
              </Button>
              <Button
                type="button"
                onClick={() => void startImport()}
                className="brand-gradient gap-1.5 font-semibold text-white shadow-lg shadow-[var(--glow)] transition-transform active:scale-[0.98]"
                data-testid="bulk-confirm-import"
              >
                <Plus size={16} className="mr-0.5" /> Add {rows.length} Employee{rows.length === 1 ? '' : 's'}
              </Button>
            </>
          )}
          {phase === 'result' && result && result.failed.length > 0 && (
            <>
              <Button type="button" variant="outline" onClick={() => resetToPick(true)}>
                <RotateCcw size={15} className="mr-1.5" /> Upload a corrected file
              </Button>
              <Button type="button" onClick={closeDialog}>Close</Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function StepLabel({ n, title }: { n: number; title: string }) {
  return (
    <p className="flex items-center gap-2 text-[13px] font-semibold">
      <span className="flex size-5 items-center justify-center rounded-full bg-brand/15 text-[11px] font-bold text-brand">{n}</span>
      {title}
    </p>
  );
}
