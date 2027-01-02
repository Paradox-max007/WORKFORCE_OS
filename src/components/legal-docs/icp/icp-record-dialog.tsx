'use client';

// ============================================================================
// PULSE Workforce OS — ICP record dialog (add / edit)
// ----------------------------------------------------------------------------
// Add Manually + full-record edit, including the worker's DOCUMENT FILE —
// medical fitness, visa, passport, labour card (work permit), contract and
// ID card (Emirates ID) live in the SAME encrypted vault the employee
// profile uses (employee-documents bucket + document_vault_key, AES-256-GCM
// in the browser), so both pages read and write the very same files:
//   • Upload / Replace slots write straight into the shared vault as soon as
//     the record is linked to an employee;
//   • each slot has a dedicated Preview (in-app PDF / image viewer) and a
//     Download named "<Document> — <Worker name>.<ext>".
// While a preview is open the dialog IGNORES outside clicks and Escape —
// only the preview's own Close button closes it (Download / Print keep it
// open), and closing the preview never closes this dialog.
// The read-only VIEW lives on the dedicated details page
// (icp-record-details-page.tsx) since 2026-12-19.
// ============================================================================

import { Loader2, Pencil } from 'lucide-react';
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
import { icpTotal, ICP_TRACKING_STATUSES, isIcpConcurrencyError } from '@/lib/icp';
import type {
  Branch, Company, EmployeeVM, IcpRecordInput, IcpTrackingRecord, IcpTrackingStatus,
} from '@/lib/types';
import { useWorkerDocs, WorkerDocsSection, WorkerDocPreview } from './worker-docs';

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
  open, mode, record, companies, branches, employees, defaultCompanyId, onClose, onSaved,
}: {
  open: boolean;
  mode: 'create' | 'edit';
  record: IcpTrackingRecord | null;
  companies: Company[];
  branches: Branch[];
  employees: EmployeeVM[];
  defaultCompanyId: string;
  onClose: () => void;
  /** reports the finished save to the sheet — (before, after) powers Ctrl+Z. */
  onSaved?: (before: IcpTrackingRecord | null, after: IcpTrackingRecord) => void;
}) {
  const [form, setForm] = useState<FormState>(EMPTY);
  const [saving, setSaving] = useState(false);

  // ---- worker documents (shared encrypted vault — same as the profile) ----
  const workerName = (form.employee_name ?? '').trim() || 'Worker';
  const docs = useWorkerDocs(form.employee_id || null, workerName, open);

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
    /** the full save payload from the form, stamped with the concurrency
     *  token of the given base row (the editing base, or the fresh row during
     *  a conflict merge). total_expenses is NOT sent — the data layer
     *  computes ILOE + WHI + ICP fee + FINES on every save. */
    const payload = (base: IcpTrackingRecord | null): IcpRecordInput => ({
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
      iloe: feeValue(form.iloe),
      whi: feeValue(form.whi),
      icp_fee: feeValue(form.icp_fee),
      fines: feeValue(form.fines),
      icp_id: form.icp_id || null,
      expected_updated_at: base?.updated_at ?? null,
    });
    /** conflict merge (2027-01-05): re-apply ONLY the fields the user changed
     *  (relative to the base this form opened with) on top of the freshest
     *  saved row — another window's / user's changes to other fields survive
     *  instead of dead-ending the save. */
    const mergedPayload = (fresh: IcpTrackingRecord): IcpRecordInput => {
      const norm = (v: unknown): string => (v == null ? '' : String(v));
      const touched = (formVal: string | null, baseVal: unknown): boolean => norm(formVal) !== norm(baseVal);
      return {
        id: record?.id,
        company_id: touched(form.company_id, record?.company_id) ? form.company_id : fresh.company_id,
        employee_id: touched(form.employee_id, record?.employee_id) ? form.employee_id : fresh.employee_id,
        employee_name: touched(form.employee_name, record?.employee_name) ? form.employee_name : fresh.employee_name,
        arabic_name: touched(form.arabic_name, record?.arabic_name) ? (form.arabic_name || null) : fresh.arabic_name,
        unified_number: touched(form.unified_number, record?.unified_number) ? form.unified_number : fresh.unified_number,
        profession: touched(form.profession, record?.profession) ? (form.profession || null) : fresh.profession,
        nationality: touched(form.nationality, record?.nationality) ? (form.nationality || null) : fresh.nationality,
        actual_icp_expiry_date: touched(form.actual_icp_expiry_date, record?.actual_icp_expiry_date) ? (form.actual_icp_expiry_date || null) : fresh.actual_icp_expiry_date,
        icp_status: touched(form.icp_status, record?.icp_status) ? (form.icp_status || null) : fresh.icp_status,
        branch_id: touched(form.branch_id, record?.branch_id ?? 'none') ? (form.branch_id === 'none' ? null : form.branch_id) : fresh.branch_id,
        class: touched(form.class, record?.class) ? (form.class || null) : fresh.class,
        tracking_status: touched(form.tracking_status, record?.tracking_status) ? form.tracking_status : fresh.tracking_status,
        appointment_date: touched(form.appointment_date, record?.appointment_date) ? (form.appointment_date || null) : fresh.appointment_date,
        iloe: touched(form.iloe, record?.iloe) ? feeValue(form.iloe) : fresh.iloe,
        whi: touched(form.whi, record?.whi) ? feeValue(form.whi) : fresh.whi,
        icp_fee: touched(form.icp_fee, record?.icp_fee) ? feeValue(form.icp_fee) : fresh.icp_fee,
        fines: touched(form.fines, record?.fines) ? feeValue(form.fines) : fresh.fines,
        icp_id: touched(form.icp_id, record?.icp_id) ? (form.icp_id || null) : fresh.icp_id,
        expected_updated_at: fresh.updated_at,
      };
    };
    try {
      let saved: IcpTrackingRecord;
      try {
        saved = await dataApi.saveIcpRecord(payload(record ?? null));
      } catch (err) {
        if (!record || !isIcpConcurrencyError(err)) throw err;
        // the row changed elsewhere while this dialog was open — one-shot
        // merge: the user's edits go on top of the freshest saved row
        const fresh = (await dataApi.listIcpRecords().catch(() => null))?.find((x) => x.id === record.id);
        if (!fresh) throw err;
        saved = await dataApi.saveIcpRecord(mergedPayload(fresh));
        toast.info('Merged with the latest saved version', {
          description: 'The row changed elsewhere meanwhile; your edits were applied on top of it.',
        });
      }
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

  const closeDialog = () => {
    docs.closePreview(); // an open document preview goes with the dialog
    onClose();
  };

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) closeDialog(); }}>
      <DialogContent
        className="max-h-[88vh] overflow-y-auto sm:max-w-3xl"
        // while a document preview is open, the dialog must NOT react to
        // clicks / focus / Escape landing in the preview portal — only the
        // preview's own Close button closes it, and closing it never closes
        // this dialog
        onPointerDownOutside={(e) => { if (docs.preview) e.preventDefault(); }}
        onInteractOutside={(e) => { if (docs.preview) e.preventDefault(); }}
        onEscapeKeyDown={(e) => { if (docs.preview) e.preventDefault(); }}
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Pencil size={15} className="text-brand" />
            {mode === 'edit' ? 'Edit ICP Record' : 'Add ICP Record'}
          </DialogTitle>
          <DialogDescription>
            {mode === 'edit' && record
              ? `${record.employee_name} — UID ${record.unified_number || '—'} · ${record.company_name}. Document uploads go straight into the worker's shared vault.`
              : 'A new row for the ICP expiry tracking sheet. The alert date (actual expiry − 5 days) is calculated automatically.'}
          </DialogDescription>
        </DialogHeader>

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
            employeeId={form.employee_id || null}
            workerName={workerName}
            docs={docs.docs}
            busyKind={docs.busyKind}
            editable
            onPreview={(d) => void docs.openDoc(d)}
            onDownload={(d) => void docs.downloadDoc(d)}
            onPick={(kind, file) => void docs.pickDoc(kind, file)}
          />
        </div>

        <DialogFooter className="gap-2 sm:justify-between">
          <Button variant="outline" onClick={closeDialog} disabled={saving}>Cancel</Button>
          <Button className="gap-1.5" onClick={() => void save()} disabled={saving}>
            {saving && <Loader2 size={14} className="animate-spin" />}
            {mode === 'edit' ? 'Save Changes' : 'Add to Sheet'}
          </Button>
        </DialogFooter>
      </DialogContent>

      {/* decrypted document preview — its Close button is the ONLY way it
          closes; Download / Print leave both the preview and this dialog up */}
      <WorkerDocPreview state={docs} />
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
