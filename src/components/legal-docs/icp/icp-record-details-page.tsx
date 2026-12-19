'use client';

// ============================================================================
// PULSE Workforce OS — ICP record DEDICATED details page (Legal / Documentation)
// ----------------------------------------------------------------------------
// Replaces the old read-only view modal: the full worker file on its own page
// with a Back button that returns to the sheet EXACTLY as it was left — the
// tracker stays mounted underneath (hidden), so filters, search, sheet tab,
// sort, scroll position and the Ctrl+Z history all survive.
//   • the full record grid (PRD §3.1 fields);
//   • the worker's DOCUMENT FILE — the six vault slots shared with the
//     employee profile, each with Preview (in-app PDF / image viewer) and
//     Download named "<Document> — <Worker>.<ext>";
//   • the appointment history (append-only, PRD §6.3);
//   • the change audit (PRD §9.1) COLLAPSIBLE — the latest entry only, one
//     click expands the full history;
//   • Edit (full record dialog incl. document uploads) and Delete.
// ============================================================================

import {
  ArrowLeft, CalendarClock, ChevronDown, ChevronUp, History, Loader2, Pencil,
  TriangleAlert, Trash2, UserCheck,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { SkeletonRows } from '@/components/shared/primitives';
import { dataApi } from '@/lib/data';
import { ICP_TRACKING_STATUSES, icpDaysLeft, icpTotal } from '@/lib/icp';
import { fmtDate, fmtDateTime } from '@/lib/format';
import { cn } from '@/lib/utils';
import { useRealtimeVersion } from '@/store/realtime';
import type {
  Branch, Company, EmployeeVM, IcpAppointment, IcpHistoryEntry, IcpTrackingRecord,
} from '@/lib/types';
import { IcpRecordDialog } from './icp-record-dialog';
import { useWorkerDocs, WorkerDocsSection, WorkerDocPreview } from './worker-docs';

const APPT_CHIP: Record<IcpAppointment['status'], string> = {
  booked: 'border-emerald-500/25 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400',
  rescheduled: 'border-sky-500/25 bg-sky-500/10 text-sky-600 dark:text-sky-400',
  cancelled: 'border-rose-500/25 bg-rose-500/10 text-rose-600 dark:text-rose-400',
  completed: 'border-emerald-600/30 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300',
};

export function IcpRecordDetailsPage({
  recordId, onBack, onDeleted,
}: {
  recordId: string;
  /** Back to the sheet — the tracker underneath keeps its state */
  onBack: () => void;
  /** reports deletions so the host can react (e.g. drop focus) */
  onDeleted?: (record: IcpTrackingRecord) => void;
}) {
  const version = useRealtimeVersion(['icp_tracking_record', 'icp_import_batch', 'company', 'branch', 'employee']);

  const [record, setRecord] = useState<IcpTrackingRecord | null | undefined>(undefined);
  const [companies, setCompanies] = useState<Company[] | null>(null);
  const [branches, setBranches] = useState<Branch[]>([]);
  const [employees, setEmployees] = useState<EmployeeVM[]>([]);
  const [appointments, setAppointments] = useState<IcpAppointment[] | null>(null);
  const [history, setHistory] = useState<IcpHistoryEntry[] | null>(null);
  /** audit section collapsed by default — the latest entry + "show all" */
  const [showAllHistory, setShowAllHistory] = useState(false);
  const [editing, setEditing] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);

  // ---- data (self-sufficient; refreshes live with the realtime version) ----
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [recs, comps, brs, emps] = await Promise.all([
          dataApi.listIcpRecords(),
          dataApi.listCompanies().catch(() => [] as Company[]),
          dataApi.listBranches().catch(() => [] as Branch[]),
          dataApi.listEmployees().catch(() => [] as EmployeeVM[]),
        ]);
        if (cancelled) return;
        setRecord(recs.find((r) => r.id === recordId) ?? null);
        setCompanies(comps);
        setBranches(brs);
        setEmployees(emps);
      } catch {
        if (!cancelled) setRecord(null);
      }
    })();
    return () => { cancelled = true; };
  }, [recordId, version]);

  // append-only histories — reloaded with the record
  useEffect(() => {
    setShowAllHistory(false);
    if (!record) { setAppointments(null); setHistory(null); return; }
    let cancelled = false;
    setAppointments(null);
    setHistory(null);
    dataApi.listIcpAppointments(record.id)
      .then((a) => { if (!cancelled) setAppointments(a); })
      .catch(() => { if (!cancelled) setAppointments([]); });
    dataApi.listIcpHistory(record.id)
      .then((h) => { if (!cancelled) setHistory(h); })
      .catch(() => { if (!cancelled) setHistory([]); });
    return () => { cancelled = true; };
  }, [record]);

  // ---- worker documents — the shared encrypted vault ----
  const workerName = (record?.employee_name ?? '').trim() || 'Worker';
  const docs = useWorkerDocs(record?.employee_id ?? null, workerName, !!record);
  const days = record ? icpDaysLeft(record.actual_icp_expiry_date) : null;
  const statusMeta = record ? ICP_TRACKING_STATUSES.find((s) => s.id === record.tracking_status) : undefined;

  const doDelete = async () => {
    if (!record || deleting) return;
    setDeleting(true);
    try {
      await dataApi.deleteIcpRecord(record.id);
      toast.success('Record deleted', {
        description: `${record.employee_name} — removed from the ${record.company_name} sheet.`,
      });
      onDeleted?.(record);
      onBack();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not delete the record');
    } finally {
      setDeleting(false);
    }
  };

  // ---- loading / not found ----
  if (record === undefined || companies === null) {
    return (
      <div className="space-y-5">
        <div className="flex items-center gap-3">
          <Button variant="outline" size="sm" className="gap-1.5" onClick={onBack}>
            <ArrowLeft size={14} /> Back to the sheet
          </Button>
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 size={14} className="animate-spin" /> Opening the record…
          </p>
        </div>
        <SkeletonRows rows={7} />
      </div>
    );
  }

  if (!record) {
    return (
      <div className="space-y-5">
        <Button variant="outline" size="sm" className="gap-1.5" onClick={onBack}>
          <ArrowLeft size={14} /> Back to the sheet
        </Button>
        <div className="card-glow rounded-xl border p-10 text-center">
          <UserCheck size={26} className="mx-auto text-muted-foreground" />
          <p className="mt-3 text-sm font-semibold">This record is no longer on the sheet</p>
          <p className="mt-1 text-xs text-muted-foreground">
            It was deleted (possibly from another device). Head back to the sheet — Ctrl+Z there restores anything deleted in this session.
          </p>
        </div>
      </div>
    );
  }

  // ---- the page ----
  return (
    <div className="space-y-5">
      {/* ---- top bar: Back + identity + actions ---- */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <Button
            variant="outline"
            className="h-10 gap-1.5"
            onClick={onBack}
            title="Back to the sheet — your filters, search and scroll position are kept"
          >
            <ArrowLeft size={15} /> Back
          </Button>
          <div className="min-w-0">
            <h2 className="flex items-center gap-2 truncate text-lg font-semibold leading-tight">
              <UserCheck size={17} className="shrink-0 text-brand" />
              {record.employee_name}
            </h2>
            <p className="truncate text-xs text-muted-foreground">
              UID {record.unified_number || '—'} · {record.company_name}
              {record.branch_name ? ` · ${record.branch_name}` : ''} — full file with documents, appointment and change history
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          {statusMeta && (
            <span className={cn('rounded-full border px-2.5 py-1 text-[11px] font-medium', statusMeta.chip)}>
              {statusMeta.label}
            </span>
          )}
          {days !== null && days >= 0 && days <= 5 && (
            <span className="flex items-center gap-1 rounded-full border border-rose-500/25 bg-rose-500/10 px-2.5 py-1 text-[11px] font-medium text-rose-600 dark:text-rose-400">
              <TriangleAlert size={12} /> {days === 0 ? 'expires today' : `expires in ${days}d`}
            </span>
          )}
          <Button className="h-10 gap-1.5" onClick={() => setEditing(true)}>
            <Pencil size={14} /> Edit
          </Button>
          <Button
            variant="ghost"
            className="h-10 gap-1.5 text-rose-500 hover:text-rose-600"
            onClick={() => setConfirmingDelete(true)}
          >
            <Trash2 size={14} /> Delete
          </Button>
        </div>
      </div>

      {/* ---- record grid ---- */}
      <div className="grid grid-cols-2 gap-x-8 gap-y-3.5 rounded-xl border bg-muted/30 p-5 text-sm sm:grid-cols-3 lg:grid-cols-4">
        <Detail label="Worker" value={record.employee_name} />
        <Detail label="Arabic name" value={record.arabic_name ?? '—'} />
        <Detail label="UID" value={record.unified_number || '—'} mono />
        <Detail label="Profession" value={record.profession ?? '—'} />
        <Detail label="Nationality" value={record.nationality ?? '—'} />
        <Detail label="ICP status" value={record.icp_status ?? '—'} />
        <Detail label="Actual ICP expiry" value={fmtDate(record.actual_icp_expiry_date, 'dd MMM yyyy')} />
        <Detail label="Alert date (−5d)" value={record.calculated_expiry_date ? fmtDate(record.calculated_expiry_date, 'dd MMM yyyy') : 'No Expiry Date'} />
        <Detail label="Branch" value={record.branch_name ?? '—'} />
        <Detail label="Class" value={record.class ?? '—'} />
        <Detail label="Tracking status" value={statusMeta?.label ?? record.tracking_status} />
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
        employeeId={record.employee_id}
        workerName={workerName}
        docs={docs.docs}
        busyKind={docs.busyKind}
        editable={false}
        onPreview={(d) => void docs.openDoc(d)}
        onDownload={(d) => void docs.downloadDoc(d)}
      />

      {/* ---- appointment history (append-only) ---- */}
      <div>
        <p className="mb-1.5 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
          <CalendarClock size={12} /> Appointment history (append-only)
        </p>
        {appointments === null ? (
          <p className="flex items-center gap-2 rounded-lg border border-dashed px-3 py-3 text-xs text-muted-foreground">
            <Loader2 size={13} className="animate-spin" /> Loading appointments…
          </p>
        ) : appointments.length === 0 ? (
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
          {history !== null && history.length > 1 && (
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
        {history === null ? (
          <p className="flex items-center gap-2 rounded-lg border border-dashed px-3 py-3 text-xs text-muted-foreground">
            <Loader2 size={13} className="animate-spin" /> Loading the change history…
          </p>
        ) : history.length === 0 ? (
          <p className="rounded-lg border border-dashed px-3 py-3 text-center text-xs text-muted-foreground">No changes recorded yet.</p>
        ) : (
          <div className={cn('space-y-1', showAllHistory && 'max-h-64 overflow-y-auto')}>
            {(showAllHistory ? history : history.slice(0, 1)).map((h) => (
              <p key={h.id} className="rounded-lg border bg-muted/30 px-3 py-1.5 text-[11px]">
                <span className="text-muted-foreground">{fmtDateTime(h.changed_at)} · {h.changed_by_name ?? '—'} — </span>
                {h.summary}
              </p>
            ))}
          </div>
        )}
      </div>

      {/* ---- edit dialog (full record + document uploads) ---- */}
      <IcpRecordDialog
        open={editing}
        mode="edit"
        record={record}
        companies={companies ?? []}
        branches={branches}
        employees={employees.filter((e) => e.status === 'active')}
        defaultCompanyId={record.company_id}
        onClose={() => setEditing(false)}
        onSaved={() => setEditing(false)}
      />

      {/* ---- delete confirm ---- */}
      <AlertDialog open={confirmingDelete} onOpenChange={(o) => { if (!o) setConfirmingDelete(false); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete this tracking record?</AlertDialogTitle>
            <AlertDialogDescription>
              <span className="font-medium text-foreground">{record.employee_name}</span>
              {' '}will be removed from the {record.company_name} sheet, together with its appointment and change history. This cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting}>Keep it</AlertDialogCancel>
            <AlertDialogAction
              className="bg-rose-600 text-white hover:bg-rose-700"
              onClick={(e) => { e.preventDefault(); void doDelete(); }}
            >
              {deleting ? <Loader2 size={15} className="mr-1.5 animate-spin" /> : <Trash2 size={15} className="mr-1.5" />}
              Delete record
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* decrypted document preview — closes ONLY through its own Close
          button; it never touches this page (no parent modal to close) */}
      <WorkerDocPreview state={docs} />
    </div>
  );
}

function Detail({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="min-w-0">
      <p className="text-[10.5px] uppercase tracking-wide text-muted-foreground">{label}</p>
      {/* left-aligned for EVERY value (Arabic included) so the grid lines up */}
      <p className={cn('truncate text-sm font-medium', mono && 'font-mono')}>{value}</p>
    </div>
  );
}
