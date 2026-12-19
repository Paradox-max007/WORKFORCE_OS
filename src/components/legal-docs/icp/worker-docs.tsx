'use client';

// ============================================================================
// PULSE Workforce OS — Worker documents (shared Legal ↔ Employee vault UI)
// ----------------------------------------------------------------------------
// The six worker document slots (passport, visa, Emirates ID, contract,
// labour card / work permit, medical fitness) live in the SAME encrypted
// vault the employee profile uses (employee-documents bucket +
// document_vault_key, AES-256-GCM in the browser). This module holds the
// presentation AND actions shared by:
//   • the ICP record EDIT dialog (upload / replace + preview + download);
//   • the ICP record DETAILS page (preview + download).
// useWorkerDocs() keeps the slot list in sync with the vault and renders the
// in-app preview through EmployeeDocViewer.
// ============================================================================

import { useEffect, useRef, useState } from 'react';
import {
  FileSignature, HardHat, HeartPulse, IdCard, Loader2, Paperclip, Plane, Stamp,
  Upload, Eye, Download, type LucideIcon,
} from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { EmployeeDocViewer } from '@/components/employees/employee-doc-viewer';
import {
  downloadEmployeeDoc, EMPLOYEE_DOC_ACCEPT, employeeDocUrl, listEmployeeDocs,
  uploadEmployeeDoc, type EmployeeDoc, type EmployeeDocKind,
} from '@/lib/files/employee-docs';
import { cn } from '@/lib/utils';

// ---------------------------------------------------------------------------
// Slot metadata
// ---------------------------------------------------------------------------
/** sheet wording for the six vault slots */
export const WORKER_DOC_LABEL: Record<EmployeeDocKind, string> = {
  passport: 'Passport',
  visa: 'Visa',
  emirates_id: 'ID Card (Emirates ID)',
  contract: 'Contract',
  work_permit: 'Labour Card (Work Permit)',
  medical_fitness: 'Medical Fitness',
};

export const WORKER_DOC_ORDER: EmployeeDocKind[] = [
  'passport', 'visa', 'emirates_id', 'contract', 'work_permit', 'medical_fitness',
];

const WORKER_DOC_META: Record<EmployeeDocKind, { icon: LucideIcon; cls: string }> = {
  passport: { icon: Plane, cls: 'bg-sky-500/10 text-sky-500' },
  visa: { icon: Stamp, cls: 'bg-amber-500/10 text-amber-500' },
  emirates_id: { icon: IdCard, cls: 'bg-violet-500/10 text-violet-500' },
  contract: { icon: FileSignature, cls: 'bg-emerald-500/10 text-emerald-500' },
  work_permit: { icon: HardHat, cls: 'bg-cyan-500/10 text-cyan-500' },
  medical_fitness: { icon: HeartPulse, cls: 'bg-rose-500/10 text-rose-500' },
};

function fmtDocSize(bytes: number): string {
  if (!bytes || bytes <= 0) return '';
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

/** strip characters a file name must not contain */
export const sanitizeFilePart = (s: string): string =>
  s.replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim();

/** download name: "<Document> — <Worker name>.<ext>" */
export const workerDocFileName = (kind: EmployeeDocKind, workerName: string, ext: string): string =>
  `${WORKER_DOC_LABEL[kind]} — ${sanitizeFilePart(workerName) || 'Worker'}.${ext}`;

// ---------------------------------------------------------------------------
// useWorkerDocs — vault sync + preview + download + upload actions
// ---------------------------------------------------------------------------
export interface WorkerDocsState {
  docs: EmployeeDoc[] | null;
  busyKind: EmployeeDocKind | null;
  /** the open in-app preview (rendered via <WorkerDocPreview />) */
  preview: { name: string; ext: string; url: string } | null;
  openDoc: (doc: EmployeeDoc) => Promise<void>;
  downloadDoc: (doc: EmployeeDoc) => Promise<void>;
  pickDoc: (kind: EmployeeDocKind, file: File) => Promise<void>;
  closePreview: () => void;
}

export function useWorkerDocs(
  /** the linked employee whose vault is shown (null = no link yet) */
  employeeId: string | null,
  /** worker display name used in preview titles + download file names */
  workerName: string,
  /** while false the vault is not even queried (dialog closed / page hidden) */
  active: boolean,
): WorkerDocsState {
  const [docs, setDocs] = useState<EmployeeDoc[] | null>(null);
  const [busyKind, setBusyKind] = useState<EmployeeDocKind | null>(null);
  const [preview, setPreview] = useState<{ name: string; ext: string; url: string } | null>(null);

  // reload the slot list whenever the linked employee changes (same vault as
  // the profile — a document uploaded on either page shows up on both)
  useEffect(() => {
    if (!active) { setDocs(null); return; }
    if (!employeeId) { setDocs([]); return; }
    let cancelled = false;
    setDocs(null);
    listEmployeeDocs(employeeId)
      .then((list) => { if (!cancelled) setDocs(list); })
      .catch(() => { if (!cancelled) setDocs([]); });
    return () => { cancelled = true; };
  }, [active, employeeId]);

  // ---- actions (decrypt in memory only — like the profile) ----
  const closePreview = () => {
    if (preview) URL.revokeObjectURL(preview.url);
    setPreview(null);
  };

  const openDoc = async (doc: EmployeeDoc): Promise<void> => {
    setBusyKind(doc.kind);
    try {
      const { url } = await employeeDocUrl(doc);
      setPreview({ name: `${WORKER_DOC_LABEL[doc.kind]} — ${workerName}`, ext: doc.ext, url });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'The document could not be opened.');
    } finally {
      setBusyKind(null);
    }
  };

  const downloadDoc = async (doc: EmployeeDoc): Promise<void> => {
    setBusyKind(doc.kind);
    try {
      const blob = await downloadEmployeeDoc(doc);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = workerDocFileName(doc.kind, workerName, doc.ext);
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30_000);
      toast.success('Document downloaded', {
        description: `${WORKER_DOC_LABEL[doc.kind]} — ${workerName}`,
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Download failed.');
    } finally {
      setBusyKind(null);
    }
  };

  const pickDoc = async (kind: EmployeeDocKind, file: File): Promise<void> => {
    if (!employeeId) {
      toast.error('Link an employee first — documents belong to the worker.');
      return;
    }
    setBusyKind(kind);
    try {
      await uploadEmployeeDoc(employeeId, kind, file);
      setDocs(await listEmployeeDocs(employeeId));
      toast.success(`${WORKER_DOC_LABEL[kind]} uploaded`, {
        description: 'Encrypted into the shared worker vault — visible here and on the employee profile.',
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'The upload failed.');
    } finally {
      setBusyKind(null);
    }
  };

  return { docs, busyKind, preview, openDoc, downloadDoc, pickDoc, closePreview };
}

// ---------------------------------------------------------------------------
// The preview portal — ONLY the Close button closes it (Download downloads,
// Print prints). Rendered at the consumer's top level, never inside a Radix
// dialog, so closing the preview can never close a parent modal.
// ---------------------------------------------------------------------------
export function WorkerDocPreview({ state }: { state: WorkerDocsState }) {
  if (!state.preview) return null;
  return (
    <EmployeeDocViewer
      name={state.preview.name}
      ext={state.preview.ext}
      url={state.preview.url}
      onClose={state.closePreview}
    />
  );
}

// ---------------------------------------------------------------------------
// The six-slot section — view mode: preview + download; edit mode: upload too
// ---------------------------------------------------------------------------
export function WorkerDocsSection({
  employeeId, workerName, docs, busyKind, editable, onPreview, onDownload, onPick,
}: {
  employeeId: string | null;
  workerName: string;
  docs: EmployeeDoc[] | null;
  busyKind: EmployeeDocKind | null;
  editable: boolean;
  onPreview: (doc: EmployeeDoc) => void;
  onDownload: (doc: EmployeeDoc) => void;
  onPick?: (kind: EmployeeDocKind, file: File) => void;
}) {
  return (
    <div>
      <p className="mb-1.5 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
        <Paperclip size={12} /> Documents — worker file
      </p>
      {!employeeId ? (
        <p className="rounded-lg border border-dashed px-3 py-3 text-center text-xs text-muted-foreground">
          This record is not linked to an employee yet — link one{editable ? ' in the form above' : ' via Edit'} to attach
          the worker&rsquo;s documents. The files are shared with the employee profile.
        </p>
      ) : docs === null ? (
        <p className="flex items-center gap-2 rounded-lg border border-dashed px-3 py-3 text-xs text-muted-foreground">
          <Loader2 size={13} className="animate-spin" /> Loading the worker&rsquo;s documents…
        </p>
      ) : (
        <div className="grid gap-2 sm:grid-cols-2">
          {WORKER_DOC_ORDER.map((kind) => (
            <WorkerDocSlot
              key={kind}
              kind={kind}
              label={WORKER_DOC_LABEL[kind]}
              doc={docs.find((d) => d.kind === kind)}
              busy={busyKind === kind}
              editable={editable}
              onPreview={onPreview}
              onDownload={onDownload}
              onPick={onPick}
            />
          ))}
        </div>
      )}
      <p className="mt-1.5 text-[10.5px] leading-tight text-muted-foreground">
        Same encrypted vault as the employee profile (AES-256, private bucket){workerName ? ` — ${workerName}` : ''}:
        uploads and replacements on either page appear on both instantly.
      </p>
    </div>
  );
}

function WorkerDocSlot({
  kind, label, doc, busy, editable, onPreview, onDownload, onPick,
}: {
  kind: EmployeeDocKind;
  label: string;
  doc: EmployeeDoc | undefined;
  busy: boolean;
  editable: boolean;
  onPreview: (doc: EmployeeDoc) => void;
  onDownload: (doc: EmployeeDoc) => void;
  onPick?: (kind: EmployeeDocKind, file: File) => void;
}) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const meta = WORKER_DOC_META[kind];
  const Icon = meta.icon;

  return (
    <div
      className={cn(
        'flex flex-col gap-2 rounded-lg border p-2.5',
        doc ? 'border-border bg-background/40' : 'border-dashed border-border/70',
      )}
    >
      <input
        ref={inputRef}
        type="file"
        accept={EMPLOYEE_DOC_ACCEPT}
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = ''; // allow re-picking the same file
          if (f && onPick) onPick(kind, f);
        }}
      />
      <div className="flex items-center gap-2.5">
        <div className={cn('flex size-8 shrink-0 items-center justify-center rounded-lg', meta.cls)}>
          {busy ? <Loader2 size={15} className="animate-spin" /> : <Icon size={15} />}
        </div>
        <div className="min-w-0 flex-1">
          <p className="text-xs font-semibold">{label}</p>
          <p className="truncate text-[10.5px] text-muted-foreground">
            {doc
              ? `${doc.ext.toUpperCase()} · ${fmtDocSize(doc.size) || 'encrypted'}${doc.updatedAt ? ` · uploaded ${doc.updatedAt.slice(0, 10)}` : ''}`
              : 'Not uploaded'}
          </p>
        </div>
      </div>
      <div className="flex flex-wrap gap-1.5">
        {editable && onPick && (
          <Button
            type="button" variant="outline" size="sm"
            className="h-7 gap-1 px-2 text-[11px]"
            onClick={() => inputRef.current?.click()}
            disabled={busy}
          >
            <Upload size={12} /> {doc ? 'Replace' : 'Upload'}
          </Button>
        )}
        {doc && (
          <>
            <Button
              type="button" variant="outline" size="sm"
              className="h-7 gap-1 px-2 text-[11px]"
              onClick={() => onPreview(doc)}
              disabled={busy}
              aria-label={`Preview the ${label} of this worker`}
            >
              <Eye size={12} /> Preview
            </Button>
            <Button
              type="button" variant="outline" size="sm"
              className="h-7 gap-1 px-2 text-[11px]"
              onClick={() => onDownload(doc)}
              disabled={busy}
              aria-label={`Download the ${label} of this worker`}
            >
              <Download size={12} /> Download
            </Button>
          </>
        )}
      </div>
    </div>
  );
}
