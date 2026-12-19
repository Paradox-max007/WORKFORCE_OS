'use client';

// ============================================================================
// PULSE Workforce OS — ICP record dialog (add / edit / view)
// ----------------------------------------------------------------------------
// Add Manually + full-record edit + the read-only VIEW with the appointment
// history (PRD §6.3) and the change audit (PRD §9.1 icp_tracking_history).
// ============================================================================

import { CalendarClock, History, Loader2, Pencil, Trash2, UserCheck } from 'lucide-react';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { EmployeeCombobox } from '@/components/shared/employee-combobox';
import { dataApi } from '@/lib/data';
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

  useEffect(() => {
    if (!open) return;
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

  const set = (k: keyof FormState, v: string | null) => setForm((f) => ({ ...f, [k]: v ?? '' }));

  const feeValue = (v: string): number | null => (v === '' || Number.isNaN(Number(v)) ? null : Number(v));
  const computedTotal = icpTotal({
    iloe: feeValue(form.iloe),
    whi: feeValue(form.whi),
    icp_fee: feeValue(form.icp_fee),
    fines: feeValue(form.fines),
  });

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

  const isView = mode === 'view';

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="max-h-[88vh] overflow-y-auto sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            {isView ? <UserCheck size={17} className="text-brand" /> : <Pencil size={15} className="text-brand" />}
            {isView ? (record?.employee_name ?? 'Record') : mode === 'edit' ? 'Edit ICP Record' : 'Add ICP Record'}
          </DialogTitle>
          <DialogDescription>
            {isView
              ? `UID ${record?.unified_number || '—'} · ${record?.company_name ?? ''} — full file with appointment and change history.`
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

            <div>
              <p className="mb-1.5 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                <History size={12} /> Change history (audit)
              </p>
              {history.length === 0 ? (
                <p className="rounded-lg border border-dashed px-3 py-3 text-center text-xs text-muted-foreground">No changes recorded yet.</p>
              ) : (
                <div className="max-h-44 space-y-1 overflow-y-auto">
                  {history.map((h) => (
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
          </div>
        )}

        <DialogFooter className="gap-2 sm:justify-between">
          {isView && record && onDelete ? (
            <>
              <Button variant="ghost" className="gap-1.5 text-rose-500 hover:text-rose-600" onClick={() => onDelete(record)}>
                <Trash2 size={14} /> Delete
              </Button>
              <Button className="gap-1.5" onClick={onClose}>Close</Button>
            </>
          ) : (
            <>
              <Button variant="outline" onClick={onClose} disabled={saving}>Cancel</Button>
              <Button className="gap-1.5" onClick={() => void save()} disabled={saving}>
                {saving && <Loader2 size={14} className="animate-spin" />}
                {mode === 'edit' ? 'Save Changes' : 'Add to Sheet'}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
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
