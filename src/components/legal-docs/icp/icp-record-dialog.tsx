'use client';

// ============================================================================
// PULSE Workforce OS — ICP record dialog (add / edit / view)
// ----------------------------------------------------------------------------
// Add Manually + full-record edit + the read-only VIEW with:
//   • the appointment history (PRD §6.3);
//   • the change audit (PRD §9.1 icp_tracking_history) COLLAPSIBLE — only the
//     LATEST entry shows, one click expands the full history;
//   • the worker's DOCUMENT FILE — medical fitness, visa, passport, labour
//     card (work permit), contract and ID card (Emirates ID) live in the SAME
//     encrypted vault the employee profile uses (employee-documents bucket +
//     document_vault_key, AES-256-GCM in the browser), so both pages read and
//     write the very same files:
//       - VIEW: dedicated Preview button (in-app PDF / image viewer) and
//         Download saved as "<Document> — <Worker name>.<ext>";
//       - EDIT: Upload / Replace slots written straight into the shared vault
//         as soon as the record is linked to an employee.
// ============================================================================

import {
  CalendarClock, ChevronDown, ChevronUp, Download, Eye, FileSignature, HardHat,
  HeartPulse, History, IdCard, Loader2, Paperclip, Pencil, Plane, Stamp, Trash2,
  Upload, UserCheck, type LucideIcon,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { EmployeeCombobox } from '@/components/shared/employee-combobox';
import { EmployeeDocViewer } from '@/components/employees/employee-doc-viewer';
import { dataApi } from '@/lib/data';
import {
  downloadEmployeeDoc, EMPLOYEE_DOC_ACCEPT, employeeDocUrl, listEmployeeDocs,
  uploadEmployeeDoc, type EmployeeDoc, type EmployeeDocKind,
} from '@/lib/files/employee-docs';
import { icpTotal, ICP_TRACKING_STATUSES } from '@/lib/icp';
import { fmtDate, fmtDateTime } from '@/lib/format';
import { cn } from '@/lib/utils';
import type {
  Branch, Company, EmployeeVM, IcpAppointment, IcpHistoryEntry, IcpTrackingRecord, IcpTrackingStatus,
} from '@/lib/types';

const APPT_CHIP: Record<IcpAppointment['status'], string> = {
  booked: 'border-emerald-500/25 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400',
  rescheduled: 'border-sky-500/25 bg-sky-500/10 text-sky-600 dark:text-sky-400',
  cancelled: 'border-rose-500/25 bg-rose-500/10 text-rose-600 dark:text-rose-400',
  completed: 'border-emerald-600/30 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300',
};

// ---------------------------------------------------------------------------
// Worker documents — same vault as the employee profile
// ---------------------------------------------------------------------------
/** sheet wording for the six vault slots */
const WORKER_DOC_LABEL: Record<EmployeeDocKind, string> = {
  passport: 'Passport',
  visa: 'Visa',
  emirates_id: 'ID Card (Emirates ID)',
  contract: 'Contract',
  work_permit: 'Labour Card (Work Permit)',
  medical_fitness: 'Medical Fitness',
};

const WORKER_DOC_ORDER: EmployeeDocKind[] = [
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
const sanitizeFilePart = (s: string): string => s.replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim();

interface FormState {
  company_id: string;
  employee_id: string | null;
  employee_name: string;
  arabic_name: string;
  unified_number: string;
  profession: string;
  nationality: string;
  actual_icp_expiry_date: string;
  icp_status: string;
  branch_id: string;
  class: string;
  tracking_status: IcpTrackingStatus;
  appointment_date: string;
  iloe: string;
  whi: string;
  icp_fee: string;
  fines: string;
  icp_id: string;
}

const EMPTY: FormState = {
  company_id: '', employee_id: null, employee_name: '', arabic_name: '', unified_number: '',
  profession: '', nationality: '', actual_icp_expiry_date: '', icp_status: '', branch_id: 'none',
  class: '', tracking_status: 'pending', appointment_date: '',
  iloe: '', whi: '', icp_fee: '', fines: '', icp_id: '',
};

export function IcpRecordDialog({
  open, mode, record, companies, branches, employees, defaultCompanyId, onClose, onDelete, onSaved,
}: {
  open: boolean;
  mode: 'create' | 'edit' | 'view';
  record: IcpTrackingRecord | null;
  companies: Company[];
  branches: Branch[];
  employees: EmployeeVM[];
  defaultCompanyId: string;
  onClose: () => void;
  onDelete?: (r: IcpTrackingRecord) => void;
  /** reports the finished save to the sheet — (before, after) powers Ctrl+Z. */
  onSaved?: (before: IcpTrackingRecord | null, after: IcpTrackingRecord) => void;
}) {
  const [form, setForm] = useState<FormState>(EMPTY);
  const [saving, setSaving] = useState(false);
  const [appointments, setAppointments] = useState<IcpAppointment[]>([]);
  const [history, setHistory] = useState<IcpHistoryEntry[]>([]);
  /** audit section collapsed by default — the latest entry + "show all" */
  const [showAllHistory, setShowAllHistory] = useState(false);
  // ---- worker documents (shared encrypted vault) ----
  const [docs, setDocs] = useState<EmployeeDoc[] | null>(null);
  const [docBusyKind, setDocBusyKind] = useState<EmployeeDocKind | null>(null);
  const [docPreview, setDocPreview] = useState<{ name: string; ext: string; url: string } | null>(null);

  const isView = mode === 'view';
  const workerName = ((isView ? record?.employee_name : form.employee_name) ?? '').trim() || 'Worker';

  useEffect(() => {
    if (!open) return;
    setShowAllHistory(false);
    if (record) {
      setForm({
        company_id: record.company_id,
        employee_id: record.employee_id,
        employee_name: record.employee_name,
        arabic_name: record.arabic_name ?? '',
        unified_number: record.unified_number ?? '',
        profession: record.profession ?? '',
        nationality: record.nationality ?? '',
        actual_icp_expiry_date: record.actual_icp_expiry_date ?? '',
        icp_status: record.icp_status ?? '',
        branch_id: record.branch_id ?? 'none',
        class: record.class ?? '',
        tracking_status: record.tracking_status,
        appointment_date: record.appointment_date ?? '',
        iloe: record.iloe == null ? '' : String(record.iloe),
        whi: record.whi == null ? '' : String(record.whi),
        icp_fee: record.icp_fee == null ? '' : String(record.icp_fee),
        fines: record.fines == null ? '' : String(record.fines),
        icp_id: record.icp_id ?? '',
      });
    } else {
      setForm({ ...EMPTY, company_id: defaultCompanyId || companies[0]?.id || '' });
    }
  }, [open, record, defaultCompanyId, companies]);

  // view mode: pull the append-only histories
  useEffect(() => {
    if (!open || mode !== 'view' || !record) return;
    setAppointments([]);
    setHistory([]);
    dataApi.listIcpAppointments(record.id).then(setAppointments).catch(() => undefined);
    dataApi.listIcpHistory(record.id).then(setHistory).catch(() => undefined);
  }, [open, mode, record]);

  // worker documents — reload when the linked employee changes (view: the
  // record's link; edit: the combobox selection). Same vault as the profile,
  // so a document uploaded on either page shows up on both.
  useEffect(() => {
    if (!open) { setDocs(null); return; }
    const empId = mode === 'view' ? record?.employee_id ?? null : form.employee_id || null;
    if (!empId) { setDocs([]); return; }
    let cancelled = false;
    setDocs(null);
    listEmployeeDocs(empId)
      .then((list) => { if (!cancelled) setDocs(list); })
      .catch(() => { if (!cancelled) setDocs([]); });
    return () => { cancelled = true; };
  }, [open, mode, record, form.employee_id]);

  // closing the record dialog also closes an open document preview
  useEffect(() => {
    if (open || !docPreview) return;
    URL.revokeObjectURL(docPreview.url);
    setDocPreview(null);
  }, [open, docPreview]);

  const set = (k: keyof FormState, v: string | null) => setForm((f) => ({ ...f, [k]: v ?? '' }));

  const feeValue = (v: string): number | null => (v === '' || Number.isNaN(Number(v)) ? null : Number(v));
  const computedTotal = icpTotal({
    iloe: feeValue(form.iloe),
    whi: feeValue(form.whi),
    icp_fee: feeValue(form.icp_fee),
    fines: feeValue(form.fines),
  });

  // ---- worker document actions (decrypt in memory only — like the profile) ----
  const closeDocPreview = () => {
    if (docPreview) URL.revokeObjectURL(docPreview.url);
    setDocPreview(null);
  };

  const openDoc = async (doc: EmployeeDoc): Promise<void> => {
    setDocBusyKind(doc.kind);
    try {
      const { url } = await employeeDocUrl(doc);
      setDocPreview({ name: `${WORKER_DOC_LABEL[doc.kind]} — ${workerName}`, ext: doc.ext, url });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'The document could not be opened.');
    } finally {
      setDocBusyKind(null);
    }
  };

  const downloadDoc = async (doc: EmployeeDoc): Promise<void> => {
    setDocBusyKind(doc.kind);
    try {
      const blob = await downloadEmployeeDoc(doc);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${WORKER_DOC_LABEL[doc.kind]} — ${sanitizeFilePart(workerName)}.${doc.ext}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30_000);
      toast.success('Document downloaded', { description: `${WORKER_DOC_LABEL[doc.kind]} — ${workerName}` });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Download failed.');
    } finally {
      setDocBusyKind(null);
    }
  };

  const pickDoc = async (kind: EmployeeDocKind, file: File): Promise<void> => {
    const empId = form.employee_id;
    if (!empId) { toast.error('Link an employee first — documents belong to the worker.'); return; }
    setDocBusyKind(kind);
    try {
      await uploadEmployeeDoc(empId, kind, file);
      setDocs(await listEmployeeDocs(empId));
      toast.success(`${WORKER_DOC_LABEL[kind]} uploaded`, {
        description: 'Encrypted into the shared worker vault — visible here and on the employee profile.',
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'The upload failed.');
    } finally {
      setDocBusyKind(null);
    }
  };

  const save = async () => {
    if (saving) return;
    if (!form.company_id) { toast.error('Pick the company sheet'); return; }
    if (!form.employee_name.trim()) { toast.error('Worker name is required'); return; }
    if (form.tracking_status === 'appointment_taken' && !form.appointment_date) {
      toast.error('Appointment date is required when the status is Appointment Taken');
      return;
    }
    setSaving(true);
    try {
      const saved = await dataApi.saveIcpRecord({
        id: record?.id,
        company_id: form.company_id,
        employee_id: form.employee_id,
        employee_name: form.employee_name,
        arabic_name: form.arabic_name || null,
        unified_number: form.unified_number,
        profession: form.profession || null,
        nationality: form.nationality || null,
        actual_icp_expiry_date: form.actual_icp_expiry_date || null,
        icp_status: form.icp_status || null,
        branch_id: form.branch_id === 'none' ? null : form.branch_id,
        class: form.class || null,
        tracking_status: form.tracking_status,
        appointment_date: form.appointment_date || null,
        iloe: form.iloe === '' ? null : Number(form.iloe),
        whi: form.whi === '' ? null : Number(form.whi),
        icp_fee: form.icp_fee === '' ? null : Number(form.icp_fee),
        fines: form.fines === '' ? null : Number(form.fines),
        icp_id: form.icp_id || null,
        // total_expenses is NOT sent — the data layer computes
        // ILOE + WHI + ICP fee + FINES on every save
        expected_updated_at: record?.updated_at ?? null,
      });
      const cname = companies.find((c) => c.id === form.company_id)?.name ?? 'the company';
      toast.success(record ? 'Record updated' : 'Record added', {
        description: `${form.employee_name.trim()} — ${cname} sheet.`,
      });
      onSaved?.(record ?? null, saved);
      onClose();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not save the record');
    } finally {
      setSaving(false);
    }
  };

  const docsEmployeeId = isView ? record?.employee_id ?? null : form.employee_id || null;

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) { closeDocPreview(); onClose(); } }}>
      <DialogContent className="max-h-[88vh] overflow-y-auto sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            {isView ? <UserCheck size={17} className="text-brand" /> : <Pencil size={15} className="text-brand" />}
            {isView ? (record?.employee_name ?? 'Record') : mode === 'edit' ? 'Edit ICP Record' : 'Add ICP Record'}
          </DialogTitle>
          <DialogDescription>
            {isView
              ? `UID ${record?.unified_number || '—'} · ${record?.company_name ?? ''} — full file with documents, appointment and change history.`
              : 'A new row for the ICP expiry tracking sheet. The alert date (actual expiry − 5 days) is calculated automatically.'}
          </DialogDescription>
        </DialogHeader>

        {isView && record ? (
          <div className="space-y-4">
            <div className="grid grid-cols-2 gap-x-6 gap-y-1.5 rounded-lg border bg-muted/30 p-3.5 text-xs sm:grid-cols-3">
              <Detail label="Worker" value={record.employee_name} />
              <Detail label="Arabic name" value={record.arabic_name ?? '—'} rtl />
              <Detail label="UID" value={record.unified_number || '—'} mono />
              <Detail label="Profession" value={record.profession ?? '—'} />
              <Detail label="Nationality" value={record.nationality ?? '—'} />
              <Detail label="ICP status" value={record.icp_status ?? '—'} />
              <Detail label="Actual ICP expiry" value={fmtDate(record.actual_icp_expiry_date, 'dd MMM yyyy')} />
              <Detail label="Alert date (−5d)" value={record.calculated_expiry_date ? fmtDate(record.calculated_expiry_date, 'dd MMM yyyy') : 'No Expiry Date'} />
              <Detail label="Branch" value={record.branch_name ?? '—'} />
              <Detail label="Class" value={record.class ?? '—'} />
              <Detail label="Tracking status" value={ICP_TRACKING_STATUSES.find((s) => s.id === record.tracking_status)?.label ?? record.tracking_status} />
              <Detail label="Appointment" value={record.appointment_date ? fmtDate(record.appointment_date, 'dd MMM yyyy') : '—'} />
              <Detail label="Booked by" value={record.appointment_booked_by_name ?? '—'} />
              <Detail label="ILOE" value={record.iloe == null ? '—' : String(record.iloe)} />
              <Detail label="WHI" value={record.whi == null ? '—' : String(record.whi)} />
              <Detail label="ICP fee" value={record.icp_fee == null ? '—' : String(record.icp_fee)} />
              <Detail label="Fines" value={record.fines == null ? '—' : String(record.fines)} />
              <Detail label="ICP ID" value={record.icp_id ?? '—'} mono />
              <Detail label="Total (ILOE+WHI+ICP+FINES)" value={icpTotal(record) == null ? '—' : String(icpTotal(record))} />
              <Detail label="Completed" value={record.completed_at ? fmtDateTime(record.completed_at) : '—'} />
            </div>

            {/* ---- worker documents (shared encrypted vault) ---- */}
            <WorkerDocsSection
              employeeId={docsEmployeeId}
              workerName={workerName}
              docs={docs}
              busyKind={docBusyKind}
              editable={false}
              onPreview={(d) => void openDoc(d)}
              onDownload={(d) => void downloadDoc(d)}
            />

            <div>
              <p className="mb-1.5 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                <CalendarClock size={12} /> Appointment history (append-only)
              </p>
              {appointments.length === 0 ? (
                <p className="rounded-lg border border-dashed px-3 py-3 text-center text-xs text-muted-foreground">No appointments booked yet.</p>
              ) : (
                <div className="space-y-1.5">
                  {appointments.map((a) => (
                    <div key={a.id} className="flex flex-wrap items-center gap-2 rounded-lg border px-3 py-2 text-[11px]">
                      <span className={cn('rounded-full border px-1.5 py-0.5 font-medium capitalize', APPT_CHIP[a.status])}>{a.status}</span>
                      <span className="font-medium">{fmtDate(a.appointment_date, 'dd MMM yyyy')}</span>
                      {a.previous_appointment_date && <span className="text-muted-foreground">(was {fmtDate(a.previous_appointment_date, 'dd MMM yy')})</span>}
                      {a.cancellation_reason && <span className="text-muted-foreground">· {a.cancellation_reason}</span>}
                      <span className="ml-auto text-muted-foreground">{a.booked_by_name ?? '—'} · {fmtDateTime(a.booked_at)}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* ---- change audit — COLLAPSIBLE: latest first, expand for all ---- */}
            <div>
              <div className="mb-1.5 flex items-center justify-between gap-2">
                <p className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                  <History size={12} /> Change history (audit)
                </p>
                {history.length > 1 && (
                  <button
                    type="button"
                    onClick={() => setShowAllHistory((v) => !v)}
                    className="flex shrink-0 items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium text-brand transition-colors hover:bg-brand/10"
                  >
                    {showAllHistory
                      ? <><ChevronUp size={12} /> Show less</>
                      : <><ChevronDown size={12} /> Show all {history.length}</>}
                  </button>
                )}
              </div>
              {history.length === 0 ? (
                <p className="rounded-lg border border-dashed px-3 py-3 text-center text-xs text-muted-foreground">No changes recorded yet.</p>
              ) : (
                <div className={cn('space-y-1', showAllHistory && 'max-h-44 overflow-y-auto')}>
                  {(showAllHistory ? history : history.slice(0, 1)).map((h) => (
                    <p key={h.id} className="rounded-lg border bg-muted/30 px-3 py-1.5 text-[11px]">
                      <span className="text-muted-foreground">{fmtDateTime(h.changed_at)} · {h.changed_by_name ?? '—'} — </span>
                      {h.summary}
                    </p>
                  ))}
                </div>
              )}
            </div>
          </div>
        ) : (
          <div className="space-y-4">
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <Field label="Company sheet *">
                <Select value={form.company_id} onValueChange={(v) => set('company_id', v)}>
                  <SelectTrigger className="h-10 w-full"><SelectValue placeholder="Which company owns this record?" /></SelectTrigger>
                  <SelectContent>
                    {companies.map((c) => <SelectItem key={c.id} value={c.id}>{c.name}</SelectItem>)}
                  </SelectContent>
                </Select>
              </Field>
              <Field label="Link an employee (optional)">
                <EmployeeCombobox
                  employees={employees}
                  value={form.employee_id}
                  onChange={(id) => {
                    const e = id ? employees.find((x) => x.id === id) : null;
                    setForm((f) => ({
                      ...f,
                      employee_id: id,
                      employee_name: e ? e.full_name : f.employee_name,
                      nationality: e?.nationality ?? f.nationality,
                    }));
                  }}
                  placeholder="Search the directory…"
                  emptyText="No match — the record can stay unlinked."
                />
              </Field>
              <Field label="Worker name *">
                <Input className="h-10" value={form.employee_name} onChange={(e) => set('employee_name', e.target.value)} placeholder="As per the ICP listing" />
              </Field>
              <Field label="Arabic name">
                <Input className="h-10" dir="rtl" value={form.arabic_name} onChange={(e) => set('arabic_name', e.target.value)} />
              </Field>
              <Field label="UID (Unified Number)">
                <Input className="h-10 font-mono" value={form.unified_number} onChange={(e) => set('unified_number', e.target.value)} placeholder="89011506" />
              </Field>
              <Field label="Profession">
                <Input className="h-10" value={form.profession} onChange={(e) => set('profession', e.target.value)} placeholder="Visa Holder - Employment" />
              </Field>
              <Field label="Nationality">
                <Input className="h-10" value={form.nationality} onChange={(e) => set('nationality', e.target.value)} placeholder="BURUNDI" />
              </Field>
              <Field label="Actual ICP expiry">
                <Input type="date" className="h-10" value={form.actual_icp_expiry_date} onChange={(e) => set('actual_icp_expiry_date', e.target.value)} />
              </Field>
              <Field label="ICP status">
                <Input className="h-10" value={form.icp_status} onChange={(e) => set('icp_status', e.target.value)} placeholder="ACTIVE / USED" />
              </Field>
              <Field label="Branch">
                <Select value={form.branch_id} onValueChange={(v) => set('branch_id', v)}>
                  <SelectTrigger className="h-10 w-full"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="none">No branch</SelectItem>
                    {branches.map((b) => <SelectItem key={b.id} value={b.id}>{b.name}</SelectItem>)}
                  </SelectContent>
                </Select>
              </Field>
              <Field label="Class">
                <Input className="h-10" value={form.class} onChange={(e) => set('class', e.target.value)} placeholder="A / B / C" />
              </Field>
              <Field label="Tracking status">
                <Select value={form.tracking_status} onValueChange={(v) => set('tracking_status', v)}>
                  <SelectTrigger className="h-10 w-full"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {ICP_TRACKING_STATUSES.map((s) => <SelectItem key={s.id} value={s.id}>{s.label}</SelectItem>)}
                  </SelectContent>
                </Select>
              </Field>
              <Field label="Appointment date">
                <Input type="date" className="h-10" value={form.appointment_date} onChange={(e) => set('appointment_date', e.target.value)} />
              </Field>
              <Field label="ILOE">
                <Input type="number" className="h-10" value={form.iloe} onChange={(e) => set('iloe', e.target.value)} />
              </Field>
              <Field label="WHI">
                <Input type="number" className="h-10" value={form.whi} onChange={(e) => set('whi', e.target.value)} />
              </Field>
              <Field label="ICP fee">
                <Input type="number" className="h-10" value={form.icp_fee} onChange={(e) => set('icp_fee', e.target.value)} />
              </Field>
              <Field label="Fines (if any)">
                <Input type="number" className="h-10" value={form.fines} onChange={(e) => set('fines', e.target.value)} />
              </Field>
              <Field label="ICP ID">
                <Input className="h-10 font-mono" value={form.icp_id} onChange={(e) => set('icp_id', e.target.value)} />
              </Field>
              <Field label="Total (auto: ILOE + WHI + ICP + FINES)">
                <div className="flex h-10 items-center rounded-md border bg-muted/40 px-3 text-sm font-medium tabular-nums">
                  {computedTotal == null ? <span className="text-muted-foreground/70">—</span> : computedTotal}
                </div>
              </Field>
            </div>
            {form.tracking_status === 'appointment_taken' && !form.appointment_date && (
              <p className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-600 dark:text-amber-400">
                Appointment Taken requires a mandatory appointment date (PRD §6.2).
              </p>
            )}

            {/* ---- worker documents — upload / replace into the shared vault ---- */}
            <WorkerDocsSection
              employeeId={docsEmployeeId}
              workerName={workerName}
              docs={docs}
              busyKind={docBusyKind}
              editable
              onPreview={(d) => void openDoc(d)}
              onDownload={(d) => void downloadDoc(d)}
              onPick={(kind, file) => void pickDoc(kind, file)}
            />
          </div>
        )}

        <DialogFooter className="gap-2 sm:justify-between">
          {isView && record && onDelete ? (
            <>
              <Button variant="ghost" className="gap-1.5 text-rose-500 hover:text-rose-600" onClick={() => onDelete(record)}>
                <Trash2 size={14} /> Delete
              </Button>
              <Button className="gap-1.5" onClick={() => { closeDocPreview(); onClose(); }}>Close</Button>
            </>
          ) : (
            <>
              <Button variant="outline" onClick={() => { closeDocPreview(); onClose(); }} disabled={saving}>Cancel</Button>
              <Button className="gap-1.5" onClick={() => void save()} disabled={saving}>
                {saving && <Loader2 size={14} className="animate-spin" />}
                {mode === 'edit' ? 'Save Changes' : 'Add to Sheet'}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>

      {/* decrypted document preview (PDF zoom viewer / image lightbox) */}
      {docPreview && (
        <EmployeeDocViewer
          name={docPreview.name}
          ext={docPreview.ext}
          url={docPreview.url}
          onClose={closeDocPreview}
        />
      )}
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Worker documents section — the six vault slots shared with the employee
// profile. View mode: preview + download. Edit mode: upload / replace too.
// ---------------------------------------------------------------------------
function WorkerDocsSection({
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

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1.5">
      <Label className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">{label}</Label>
      {children}
    </div>
  );
}

function Detail({ label, value, mono, rtl }: { label: string; value: string; mono?: boolean; rtl?: boolean }) {
  return (
    <div>
      <p className="text-[10px] uppercase tracking-wide text-muted-foreground">{label}</p>
      <p dir={rtl ? 'rtl' : undefined} className={cn('truncate text-xs font-medium', mono && 'font-mono')}>{value}</p>
    </div>
  );
}
