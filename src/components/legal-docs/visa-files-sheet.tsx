'use client';

// ============================================================================
// PULSE Workforce OS — Legal / Documentation → VISA FILES tab (legacy sheet)
// ----------------------------------------------------------------------------
// Per-company visa & legal sheets for the new-employee visa process (ICP and
// MOHRE). The tab works like an Excel WORKBOOK:
//   • every company in the database owns ONE SHEET — the sheet tabs under the
//     table switch the visible company (with per-sheet record counts);
//   • each sheet is a table of employee visa files: passport, entry & visa,
//     ICP residence file (Emirates ID, medical fitness, stamping, validity)
//     and MOHRE labour (work permit, labour card) + status + remarks.
//
// Rows either LINK to an employee directory row (picked with the searchable
// combobox — autofills name / code / nationality / passport) or stay free
// text, because incoming new joiners usually are not in the directory yet.
//
// EXPIRY WATCH: Emirates ID / visa validity / passport expiry dates inside
// 60 days render amber (rose once past) — the stats row counts them.
// ============================================================================

import { AnimatePresence, motion } from 'framer-motion';
import {
  BadgeCheck, Building2, CalendarDays, Clock, Eye, FileSpreadsheet, FileText,
  Loader2, Pencil, Plane, Plus, Scale, Search, ShieldCheck, Stamp, Trash2,
  TriangleAlert, X,
} from 'lucide-react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { toast } from 'sonner';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { EmployeeCombobox } from '@/components/shared/employee-combobox';
import { NationalitySelect } from '@/components/shared/nationality-select';
import { EmptyState, SkeletonRows, StatCard } from '@/components/shared/primitives';
import { dataApi } from '@/lib/data';
import { daysUntil, fmtDate, fmtTimeAgo, initials } from '@/lib/format';
import { cn } from '@/lib/utils';
import { useRealtimeVersion } from '@/store/realtime';
import type {
  Company, EmployeeVM, LegalDocStatus, LegalDocumentRecord,
} from '@/lib/types';

/** dates within this many days count as "expiring soon" */
const EXPIRY_SOON_DAYS = 60;

const STATUS_CONFIG: Record<LegalDocStatus, { label: string; cls: string }> = {
  in_process: { label: 'In Process', cls: 'bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/25' },
  approved: { label: 'Approved', cls: 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/25' },
  rejected: { label: 'Rejected', cls: 'bg-rose-500/10 text-rose-500 border-rose-500/25' },
  completed: { label: 'Completed', cls: 'bg-sky-500/10 text-sky-600 dark:text-sky-400 border-sky-500/25' },
};

const STATUS_OPTIONS: { id: LegalDocStatus; label: string }[] = [
  { id: 'in_process', label: 'In Process' },
  { id: 'approved', label: 'Approved' },
  { id: 'rejected', label: 'Rejected' },
  { id: 'completed', label: 'Completed' },
];

/** expiry tone of a YYYY-MM-DD date: expired / soon / null */
const expiryTone = (d: string | null): 'expired' | 'soon' | null => {
  if (!d) return null;
  const days = daysUntil(d);
  if (days < 0) return 'expired';
  if (days <= EXPIRY_SOON_DAYS) return 'soon';
  return null;
};

const expiryCls = (tone: 'expired' | 'soon' | null): string => {
  if (tone === 'expired') return 'text-rose-500';
  if (tone === 'soon') return 'text-amber-600 dark:text-amber-400';
  return '';
};

/** the record's worst expiry across Emirates ID / visa / passport */
const recordExpiryTone = (r: LegalDocumentRecord): 'expired' | 'soon' | null => {
  const tones = [r.emirates_id_expiry, r.visa_valid_until, r.passport_expiry_date]
    .map(expiryTone)
    .filter((t): t is 'expired' | 'soon' => t !== null);
  return tones.includes('expired') ? 'expired' : tones[0] ?? null;
};

// ---------------------------------------------------------------------------
// Add / edit form state (all dates as YYYY-MM-DD strings, '' = empty)
// ---------------------------------------------------------------------------
interface LegalFormState {
  employee_id: string;
  employee_name: string;
  employee_code: string;
  nationality: string | null;
  profession: string;
  visa_type: string;
  passport_number: string;
  passport_issue_date: string;
  passport_expiry_date: string;
  entry_date: string;
  work_permit_number: string;
  work_permit_issue_date: string;
  work_permit_expiry: string;
  labour_card_number: string;
  icp_file_number: string;
  medical_fitness_date: string;
  emirates_id_number: string;
  emirates_id_expiry: string;
  visa_stamping_date: string;
  visa_valid_until: string;
  status: LegalDocStatus;
  remarks: string;
}

const EMPTY_FORM: LegalFormState = {
  employee_id: '',
  employee_name: '',
  employee_code: '',
  nationality: null,
  profession: '',
  visa_type: '',
  passport_number: '',
  passport_issue_date: '',
  passport_expiry_date: '',
  entry_date: '',
  work_permit_number: '',
  work_permit_issue_date: '',
  work_permit_expiry: '',
  labour_card_number: '',
  icp_file_number: '',
  medical_fitness_date: '',
  emirates_id_number: '',
  emirates_id_expiry: '',
  visa_stamping_date: '',
  visa_valid_until: '',
  status: 'in_process',
  remarks: '',
};

/** labelled form cell wrapper */
function Field({ label, children, className }: { label: string; children: ReactNode; className?: string }) {
  return (
    <div className={cn('space-y-1.5', className)}>
      <Label className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">{label}</Label>
      {children}
    </div>
  );
}

/** small section headline inside the dialog */
function FormSection({ title, icon }: { title: string; icon: ReactNode }) {
  return (
    <div className="flex items-center gap-2 pt-2">
      <span className="text-brand">{icon}</span>
      <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{title}</h4>
    </div>
  );
}

/** view-dialog row */
function DetailRow({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-3 border-b border-border/40 py-2 last:border-0">
      <span className="shrink-0 text-xs text-muted-foreground">{label}</span>
      <span className="min-w-0 text-right text-xs font-medium">{value}</span>
    </div>
  );
}

const dash = '—';

// ============================================================================
// The page
// ============================================================================
export function VisaFilesSheet() {
  const version = useRealtimeVersion(['legal_document', 'company', 'employee']);

  const [companies, setCompanies] = useState<Company[] | null>(null);
  const [records, setRecords] = useState<LegalDocumentRecord[] | null>(null);
  const [employees, setEmployees] = useState<EmployeeVM[] | null>(null);

  // the selected company "sheet" (null → first company once loaded)
  const [sheetId, setSheetId] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | LegalDocStatus>('all');

  // view dialog
  const [viewing, setViewing] = useState<LegalDocumentRecord | null>(null);

  // add / edit dialog
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<LegalDocumentRecord | null>(null);
  const [form, setForm] = useState<LegalFormState>(EMPTY_FORM);
  const [formCompanyId, setFormCompanyId] = useState('');
  const [saving, setSaving] = useState(false);

  // delete confirm
  const [deleteTarget, setDeleteTarget] = useState<LegalDocumentRecord | null>(null);
  const [deleting, setDeleting] = useState(false);

  // ---- data loading ---------------------------------------------------------
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const [comps, recs, emps] = await Promise.all([
        dataApi.listCompanies(),
        dataApi.listLegalDocuments(),
        dataApi.listEmployees(),
      ]);
      if (!cancelled) {
        setCompanies(comps);
        setRecords(recs);
        setEmployees(emps);
      }
    })().catch(() => {
      if (!cancelled) {
        setCompanies([]);
        setRecords([]);
        setEmployees([]);
      }
    });
    return () => { cancelled = true; };
  }, [version]);

  const activeEmployees = useMemo(
    () => (employees ?? []).filter((e) => e.status === 'active'),
    [employees],
  );

  // ---- the selected sheet (falls back to the first company) ----------------
  const activeSheetId = sheetId && (companies ?? []).some((c) => c.id === sheetId)
    ? sheetId
    : companies?.[0]?.id ?? null;
  const activeSheet = (companies ?? []).find((c) => c.id === activeSheetId) ?? null;

  // records of the selected sheet
  const sheetRecords = useMemo(
    () => (records ?? []).filter((r) => r.company_id === activeSheetId),
    [records, activeSheetId],
  );

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return sheetRecords.filter((r) => {
      if (statusFilter !== 'all' && r.status !== statusFilter) return false;
      if (!q) return true;
      return [
        r.employee_name, r.employee_code, r.nationality, r.passport_number,
        r.profession, r.visa_type, r.icp_file_number, r.emirates_id_number,
        r.work_permit_number, r.labour_card_number, r.remarks,
      ].some((v) => (v ?? '').toLowerCase().includes(q));
    });
  }, [sheetRecords, search, statusFilter]);

  const countByCompany = useMemo(() => {
    const m = new Map<string, number>();
    (records ?? []).forEach((r) => m.set(r.company_id, (m.get(r.company_id) ?? 0) + 1));
    return m;
  }, [records]);

  // ---- stats (current sheet) -------------------------------------------------
  const stats = useMemo(() => ({
    total: sheetRecords.length,
    inProcess: sheetRecords.filter((r) => r.status === 'in_process').length,
    completed: sheetRecords.filter((r) => r.status === 'completed').length,
    expiring: sheetRecords.filter((r) => {
      const t = recordExpiryTone(r);
      return t === 'expired' || t === 'soon';
    }).length,
  }), [sheetRecords]);

  const loading = companies === null || records === null;

  // ---- add / edit dialog -----------------------------------------------------
  const openAdd = () => {
    if (!activeSheetId) {
      toast.error('Add a company first', { description: 'Companies are created from the Employees form (Company dropdown → Add New Company…).' });
      return;
    }
    setEditing(null);
    setForm(EMPTY_FORM);
    setFormCompanyId(activeSheetId);
    setFormOpen(true);
  };

  const openEdit = (r: LegalDocumentRecord) => {
    setEditing(r);
    setForm({
      employee_id: r.employee_id ?? '',
      employee_name: r.employee_name,
      employee_code: r.employee_code ?? '',
      nationality: r.nationality,
      profession: r.profession ?? '',
      visa_type: r.visa_type ?? '',
      passport_number: r.passport_number ?? '',
      passport_issue_date: r.passport_issue_date ?? '',
      passport_expiry_date: r.passport_expiry_date ?? '',
      entry_date: r.entry_date ?? '',
      work_permit_number: r.work_permit_number ?? '',
      work_permit_issue_date: r.work_permit_issue_date ?? '',
      work_permit_expiry: r.work_permit_expiry ?? '',
      labour_card_number: r.labour_card_number ?? '',
      icp_file_number: r.icp_file_number ?? '',
      medical_fitness_date: r.medical_fitness_date ?? '',
      emirates_id_number: r.emirates_id_number ?? '',
      emirates_id_expiry: r.emirates_id_expiry ?? '',
      visa_stamping_date: r.visa_stamping_date ?? '',
      visa_valid_until: r.visa_valid_until ?? '',
      status: r.status,
      remarks: r.remarks ?? '',
    });
    setFormCompanyId(r.company_id);
    setFormOpen(true);
  };

  /** linking an employee autofills name / code / nationality / passport */
  const pickEmployee = (id: string | null) => {
    const e = id ? activeEmployees.find((x) => x.id === id) : null;
    if (e) {
      setForm((f) => ({
        ...f,
        employee_id: e.id,
        employee_name: e.full_name,
        employee_code: e.employee_code,
        nationality: e.nationality ?? f.nationality,
        passport_number: e.passport_number ?? f.passport_number,
      }));
    } else {
      setForm((f) => ({ ...f, employee_id: '' }));
    }
  };

  const setField = (key: keyof LegalFormState, value: string | null) =>
    setForm((f) => ({ ...f, [key]: value ?? '' }));

  const save = async () => {
    if (saving) return;
    if (!formCompanyId) { toast.error('Pick the company sheet this file belongs to'); return; }
    if (!form.employee_name.trim()) { toast.error('Employee name is required'); return; }
    setSaving(true);
    try {
      await dataApi.saveLegalDocument({
        id: editing?.id,
        company_id: formCompanyId,
        employee_id: form.employee_id || null,
        employee_name: form.employee_name,
        employee_code: form.employee_code,
        nationality: form.nationality,
        passport_number: form.passport_number,
        passport_issue_date: form.passport_issue_date,
        passport_expiry_date: form.passport_expiry_date,
        profession: form.profession,
        visa_type: form.visa_type,
        entry_date: form.entry_date,
        icp_file_number: form.icp_file_number,
        medical_fitness_date: form.medical_fitness_date,
        emirates_id_number: form.emirates_id_number,
        emirates_id_expiry: form.emirates_id_expiry,
        visa_stamping_date: form.visa_stamping_date,
        visa_valid_until: form.visa_valid_until,
        work_permit_number: form.work_permit_number,
        work_permit_issue_date: form.work_permit_issue_date,
        work_permit_expiry: form.work_permit_expiry,
        labour_card_number: form.labour_card_number,
        status: form.status,
        remarks: form.remarks,
      });
      toast.success(editing ? 'Visa file updated' : 'Visa file added', {
        description: `${form.employee_name.trim()} — ${STATUS_CONFIG[form.status].label}`,
      });
      // keep the sheet the record was saved to in view
      setSheetId(formCompanyId);
      setFormOpen(false);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to save the visa file');
    } finally {
      setSaving(false);
    }
  };

  const confirmDelete = async () => {
    if (!deleteTarget || deleting) return;
    setDeleting(true);
    try {
      await dataApi.deleteLegalDocument(deleteTarget.id);
      toast.success('Visa file deleted', { description: `${deleteTarget.employee_name} — removed from the ${deleteTarget.company_name} sheet.` });
      if (viewing?.id === deleteTarget.id) setViewing(null);
      setDeleteTarget(null);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to delete the visa file');
    } finally {
      setDeleting(false);
    }
  };

  // ---------------------------------------------------------------------------
  // render
  // ---------------------------------------------------------------------------
  const inputCls = 'h-10';

  return (
    <div className="w-full space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold tracking-tight">Visa Files — residence &amp; labour sheets</h2>
          <p className="mt-0.5 text-sm text-muted-foreground">
            Per-company visa &amp; legal files (ICP + MOHRE) for the new-employee visa process. Pick a company sheet below the table.
          </p>
        </div>
        <Button variant="outline" className="gap-2" onClick={openAdd} disabled={loading || (companies ?? []).length === 0}>
          <Plus size={15} /> Add Record
        </Button>
      </div>

      {/* ---- stats (current sheet) ---- */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <StatCard label="Files on this sheet" value={stats.total} icon={<FileText size={18} />} tone="brand" hint={activeSheet?.name ?? 'No company'} />
        <StatCard label="In process" value={stats.inProcess} icon={<Clock size={18} />} tone="amber" hint="Visa files being processed" />
        <StatCard label="Completed" value={stats.completed} icon={<BadgeCheck size={18} />} tone="emerald" hint="Visa process finished" />
        <StatCard label="Expiring / expired ≤ 60d" value={stats.expiring} icon={<TriangleAlert size={18} />} tone="rose" hint="Emirates ID · visa · passport" />
      </div>

      {/* ---- controls ---- */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Tabs value={statusFilter} onValueChange={(v) => setStatusFilter(v as 'all' | LegalDocStatus)}>
          <TabsList className="flex-wrap">
            <TabsTrigger value="all">All</TabsTrigger>
            {STATUS_OPTIONS.map((s) => (
              <TabsTrigger key={s.id} value={s.id}>{s.label}</TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
        <div className="relative w-full sm:max-w-xs">
          <Search size={16} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search name, passport, Emirates ID…"
            className="h-10 pl-9 pr-9"
          />
          {search && (
            <button type="button" onClick={() => setSearch('')} aria-label="Clear search" className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground">
              <X size={14} />
            </button>
          )}
        </div>
      </div>

      {/* ---- table / empty state ---- */}
      {loading ? <SkeletonRows rows={5} /> : (companies ?? []).length === 0 ? (
        <EmptyState
          icon={<Building2 size={22} />}
          title="No companies yet"
          description="Every company in the database gets its own sheet here. Companies are created from the Employees form — Add / Edit Employee → Company → Add New Company…"
        />
      ) : filtered.length === 0 ? (
        <EmptyState
          icon={<Scale size={22} />}
          title={search || statusFilter !== 'all' ? 'No matching visa files' : 'This sheet is empty'}
          description={search || statusFilter !== 'all'
            ? 'Try a different search term or status filter.'
            : `Add the visa and legal details of the new employees joining ${activeSheet?.name ?? 'this company'}.`}
          action={<Button className="gap-2" onClick={openAdd}><Plus size={15} /> Add the first record</Button>}
        />
      ) : (
        <motion.div
          key={activeSheetId ?? 'sheet'}
          initial={{ opacity: 0, y: 10 }}
          animate={{ opacity: 1, y: 0 }}
          className="card-glow overflow-hidden rounded-xl border bg-card"
        >
          <div className="overflow-x-auto">
            {/* Excel-style grid: vertical cell borders on every column except
                the outermost (the card border closes the frame) + alternating
                light brand-accent rows for easy record identification */}
            <Table className="[&_th:not(:last-child)]:border-r [&_td:not(:last-child)]:border-r [&_th:not(:last-child)]:border-border/60 [&_td:not(:last-child)]:border-border/60">
              <TableHeader>
                <TableRow>
                  <TableHead className="px-3 py-3 text-xs uppercase tracking-wide text-muted-foreground">#</TableHead>
                  <TableHead className="px-3 py-3 text-xs uppercase tracking-wide text-muted-foreground">Employee</TableHead>
                  <TableHead className="px-3 py-3 text-xs uppercase tracking-wide text-muted-foreground">Nationality</TableHead>
                  <TableHead className="px-3 py-3 text-xs uppercase tracking-wide text-muted-foreground">Passport</TableHead>
                  <TableHead className="px-3 py-3 text-xs uppercase tracking-wide text-muted-foreground">Profession / Visa</TableHead>
                  <TableHead className="px-3 py-3 text-xs uppercase tracking-wide text-muted-foreground">Entry Date</TableHead>
                  <TableHead className="px-3 py-3 text-xs uppercase tracking-wide text-muted-foreground">Work Permit (MOHRE)</TableHead>
                  <TableHead className="px-3 py-3 text-xs uppercase tracking-wide text-muted-foreground">Labour Card</TableHead>
                  <TableHead className="px-3 py-3 text-xs uppercase tracking-wide text-muted-foreground">ICP File</TableHead>
                  <TableHead className="px-3 py-3 text-xs uppercase tracking-wide text-muted-foreground">Medical Fitness</TableHead>
                  <TableHead className="px-3 py-3 text-xs uppercase tracking-wide text-muted-foreground">Emirates ID</TableHead>
                  <TableHead className="px-3 py-3 text-xs uppercase tracking-wide text-muted-foreground">Visa Valid Until</TableHead>
                  <TableHead className="px-3 py-3 text-xs uppercase tracking-wide text-muted-foreground">Status</TableHead>
                  <TableHead className="px-3 py-3 text-xs uppercase tracking-wide text-muted-foreground">Updated</TableHead>
                  <TableHead className="px-3 py-3 text-right text-xs uppercase tracking-wide text-muted-foreground">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {filtered.map((r, i) => {
                  const eidTone = expiryTone(r.emirates_id_expiry);
                  const visaTone = expiryTone(r.visa_valid_until);
                  const passTone = expiryTone(r.passport_expiry_date);
                  return (
                    <TableRow key={r.id} className={cn('cursor-pointer', i % 2 === 1 && 'bg-brand/[0.04]')} onClick={() => setViewing(r)}>
                      <TableCell className="px-3 py-3 text-xs text-muted-foreground tabular-nums">{i + 1}</TableCell>
                      <TableCell className="px-3 py-3">
                        <div className="flex items-center gap-2.5">
                          <span className="flex size-8 shrink-0 items-center justify-center overflow-hidden rounded-full bg-brand/15 text-[10px] font-bold text-brand">
                            {r.employee_id && (employees ?? []).some((e) => e.id === r.employee_id && e.photo)
                              ? <img src={(employees ?? []).find((e) => e.id === r.employee_id)?.photo ?? ''} alt={r.employee_name} className="size-full object-cover" />
                              : initials(r.employee_name)}
                          </span>
                          <div className="min-w-0">
                            <p className="truncate text-sm font-medium">{r.employee_name}</p>
                            <p className="font-mono text-[10px] text-muted-foreground">{r.employee_code ?? 'Not linked'}</p>
                          </div>
                        </div>
                      </TableCell>
                      <TableCell className="whitespace-nowrap px-3 py-3 text-xs">{r.nationality ?? dash}</TableCell>
                      <TableCell className="whitespace-nowrap px-3 py-3">
                        <p className="font-mono text-xs">{r.passport_number ?? dash}</p>
                        <p className={cn('text-[10px]', passTone ? expiryCls(passTone) : 'text-muted-foreground')}>
                          {r.passport_expiry_date ? `exp. ${fmtDate(r.passport_expiry_date, 'dd MMM yy')}` : dash}
                        </p>
                      </TableCell>
                      <TableCell className="whitespace-nowrap px-3 py-3">
                        <p className="text-xs font-medium">{r.profession ?? dash}</p>
                        <p className="text-[10px] text-muted-foreground">{r.visa_type ?? dash}</p>
                      </TableCell>
                      <TableCell className="whitespace-nowrap px-3 py-3 text-xs">{fmtDate(r.entry_date, 'dd MMM yy')}</TableCell>
                      <TableCell className="whitespace-nowrap px-3 py-3">
                        <p className="font-mono text-xs">{r.work_permit_number ?? dash}</p>
                        <p className={cn('text-[10px]', expiryTone(r.work_permit_expiry) ? expiryCls(expiryTone(r.work_permit_expiry)) : 'text-muted-foreground')}>
                          {r.work_permit_expiry ? `exp. ${fmtDate(r.work_permit_expiry, 'dd MMM yy')}` : dash}
                        </p>
                      </TableCell>
                      <TableCell className="whitespace-nowrap px-3 py-3 font-mono text-xs">{r.labour_card_number ?? dash}</TableCell>
                      <TableCell className="whitespace-nowrap px-3 py-3 font-mono text-xs">{r.icp_file_number ?? dash}</TableCell>
                      <TableCell className="whitespace-nowrap px-3 py-3 text-xs">{fmtDate(r.medical_fitness_date, 'dd MMM yy')}</TableCell>
                      <TableCell className="whitespace-nowrap px-3 py-3">
                        <p className="font-mono text-xs">{r.emirates_id_number ?? dash}</p>
                        <p className={cn('text-[10px]', eidTone ? expiryCls(eidTone) : 'text-muted-foreground')}>
                          {r.emirates_id_expiry ? `exp. ${fmtDate(r.emirates_id_expiry, 'dd MMM yy')}` : dash}
                        </p>
                      </TableCell>
                      <TableCell className={cn('whitespace-nowrap px-3 py-3 text-xs font-medium', visaTone && expiryCls(visaTone))}>
                        {fmtDate(r.visa_valid_until, 'dd MMM yy')}
                      </TableCell>
                      <TableCell className="whitespace-nowrap px-3 py-3">
                        <span className={cn('inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium', STATUS_CONFIG[r.status].cls)}>
                          <span className="size-1.5 rounded-full bg-current" />
                          {STATUS_CONFIG[r.status].label}
                        </span>
                      </TableCell>
                      <TableCell className="whitespace-nowrap px-3 py-3 text-[11px] text-muted-foreground">{fmtTimeAgo(r.updated_at)}</TableCell>
                      <TableCell className="px-3 py-3" onClick={(e) => e.stopPropagation()}>
                        <div className="flex items-center justify-end gap-1">
                          <Button variant="ghost" size="icon" className="size-8" aria-label={`View ${r.employee_name} visa file`} onClick={() => setViewing(r)} title="View the full file">
                            <Eye size={14} />
                          </Button>
                          <Button variant="ghost" size="icon" className="size-8" aria-label={`Edit ${r.employee_name} visa file`} onClick={() => openEdit(r)} title="Edit the file">
                            <Pencil size={14} />
                          </Button>
                          <Button variant="ghost" size="icon" className="size-8 text-rose-500 hover:text-rose-600" aria-label={`Delete ${r.employee_name} visa file`} onClick={() => setDeleteTarget(r)} title="Delete the file">
                            <Trash2 size={14} />
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        </motion.div>
      )}

      {/* ---- company SHEET tabs — one per company, like an Excel workbook ---- */}
      {(companies ?? []).length > 0 && (
        <div className="border-t border-border/60 pt-2">
          <div className="flex items-center justify-between px-1 pb-1.5">
            <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Company sheets</p>
            <p className="text-[11px] text-muted-foreground">
              {(records ?? []).length} file{(records ?? []).length === 1 ? '' : 's'} across {(companies ?? []).length} sheet{(companies ?? []).length === 1 ? '' : 's'}
            </p>
          </div>
          <div className="flex items-end gap-1 overflow-x-auto pb-1">
            {(companies ?? []).map((c) => {
              const active = c.id === activeSheetId;
              const count = countByCompany.get(c.id) ?? 0;
              return (
                <motion.button
                  key={c.id}
                  type="button"
                  whileTap={{ scale: 0.97 }}
                  onClick={() => setSheetId(c.id)}
                  aria-current={active ? 'page' : undefined}
                  title={`Open the ${c.name} sheet`}
                  className={cn(
                    'flex shrink-0 items-center gap-1.5 rounded-t-lg border border-b-0 px-3.5 py-2 text-xs font-medium transition-colors',
                    active
                      ? 'border-t-2 border-t-brand border-x-brand/30 bg-card text-brand'
                      : 'border-border/60 bg-muted/50 text-muted-foreground hover:bg-muted hover:text-foreground',
                  )}
                >
                  <FileSpreadsheet size={13} className={active ? 'text-brand' : 'opacity-60'} />
                  <span className="max-w-[13rem] truncate">{c.name}</span>
                  <span className={cn(
                    'rounded px-1.5 py-0.5 text-[10px] font-bold tabular-nums',
                    active ? 'bg-brand/15 text-brand' : 'bg-muted text-muted-foreground',
                  )}>
                    {count}
                  </span>
                </motion.button>
              );
            })}
          </div>
        </div>
      )}

      {/* ---- view dialog ---- */}
      <Dialog open={!!viewing} onOpenChange={(o) => { if (!o) setViewing(null); }}>
        <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-2xl">
          {viewing && (
            <>
              <DialogHeader>
                <DialogTitle className="flex items-center gap-2.5">
                  <span className="flex size-9 shrink-0 items-center justify-center overflow-hidden rounded-full bg-brand/15 text-xs font-bold text-brand">
                    {viewing.employee_id && (employees ?? []).some((e) => e.id === viewing.employee_id && e.photo)
                      ? <img src={(employees ?? []).find((e) => e.id === viewing.employee_id)?.photo ?? ''} alt={viewing.employee_name} className="size-full object-cover" />
                      : initials(viewing.employee_name)}
                  </span>
                  <span className="min-w-0">
                    <span className="block truncate">{viewing.employee_name}</span>
                    <span className="block text-xs font-normal text-muted-foreground">
                      {viewing.employee_code ?? 'Not linked to the directory'} · {viewing.company_name}
                    </span>
                  </span>
                </DialogTitle>
                <DialogDescription>
                  Visa & legal file — {STATUS_CONFIG[viewing.status].label}
                </DialogDescription>
              </DialogHeader>

              <div className="space-y-3">
                <FormSection title="Employee" icon={<FileText size={13} />} />
                <div className="grid grid-cols-1 gap-x-6 sm:grid-cols-2">
                  <DetailRow label="Employee name" value={viewing.employee_name} />
                  <DetailRow label="Employee code" value={viewing.employee_code ?? dash} />
                  <DetailRow label="Nationality" value={viewing.nationality ?? dash} />
                  <DetailRow label="Profession (as per visa)" value={viewing.profession ?? dash} />
                  <DetailRow label="Visa type" value={viewing.visa_type ?? dash} />
                  <DetailRow label="Status" value={<span className={cn('inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium', STATUS_CONFIG[viewing.status].cls)}>{STATUS_CONFIG[viewing.status].label}</span>} />
                </div>

                <FormSection title="Passport" icon={<ShieldCheck size={13} />} />
                <div className="grid grid-cols-1 gap-x-6 sm:grid-cols-3">
                  <DetailRow label="Passport number" value={<span className="font-mono">{viewing.passport_number ?? dash}</span>} />
                  <DetailRow label="Issued" value={fmtDate(viewing.passport_issue_date)} />
                  <DetailRow label="Expiry" value={<span className={expiryCls(expiryTone(viewing.passport_expiry_date))}>{fmtDate(viewing.passport_expiry_date)}</span>} />
                </div>

                <FormSection title="Entry & Visa" icon={<Plane size={13} />} />
                <div className="grid grid-cols-1 gap-x-6 sm:grid-cols-2">
                  <DetailRow label="Date of entry (UAE)" value={fmtDate(viewing.entry_date)} />
                  <DetailRow label="Visa valid until" value={<span className={expiryCls(expiryTone(viewing.visa_valid_until))}>{fmtDate(viewing.visa_valid_until)}</span>} />
                  <DetailRow label="Visa stamping date" value={fmtDate(viewing.visa_stamping_date)} />
                </div>

                <FormSection title="ICP — Residence File" icon={<Scale size={13} />} />
                <div className="grid grid-cols-1 gap-x-6 sm:grid-cols-2">
                  <DetailRow label="ICP file number" value={<span className="font-mono">{viewing.icp_file_number ?? dash}</span>} />
                  <DetailRow label="Medical fitness date" value={fmtDate(viewing.medical_fitness_date)} />
                  <DetailRow label="Emirates ID number" value={<span className="font-mono">{viewing.emirates_id_number ?? dash}</span>} />
                  <DetailRow label="Emirates ID expiry" value={<span className={expiryCls(expiryTone(viewing.emirates_id_expiry))}>{fmtDate(viewing.emirates_id_expiry)}</span>} />
                </div>

                <FormSection title="MOHRE — Labour" icon={<Stamp size={13} />} />
                <div className="grid grid-cols-1 gap-x-6 sm:grid-cols-2">
                  <DetailRow label="Work permit number" value={<span className="font-mono">{viewing.work_permit_number ?? dash}</span>} />
                  <DetailRow label="Work permit issued" value={fmtDate(viewing.work_permit_issue_date)} />
                  <DetailRow label="Work permit expiry" value={<span className={expiryCls(expiryTone(viewing.work_permit_expiry))}>{fmtDate(viewing.work_permit_expiry)}</span>} />
                  <DetailRow label="Labour card number" value={<span className="font-mono">{viewing.labour_card_number ?? dash}</span>} />
                </div>

                <FormSection title="Remarks" icon={<CalendarDays size={13} />} />
                <p className="rounded-lg bg-muted/50 p-3 text-xs text-muted-foreground">
                  {viewing.remarks ?? 'No remarks.'}
                </p>
                <p className="text-[11px] text-muted-foreground">
                  Added by {viewing.created_by_name ?? '—'} · {fmtTimeAgo(viewing.created_at)} · updated {fmtTimeAgo(viewing.updated_at)}
                </p>
              </div>

              <DialogFooter className="gap-2 sm:justify-between">
                <Button
                  variant="ghost"
                  className="gap-1.5 text-rose-500 hover:text-rose-600"
                  onClick={() => { setViewing(null); setDeleteTarget(viewing); }}
                >
                  <Trash2 size={14} /> Delete
                </Button>
                <Button onClick={() => { setViewing(null); openEdit(viewing); }} className="gap-1.5">
                  <Pencil size={14} /> Edit File
                </Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>

      {/* ---- add / edit dialog ---- */}
      <Dialog open={formOpen} onOpenChange={setFormOpen}>
        <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-3xl">
          <DialogHeader>
            <DialogTitle>{editing ? 'Edit Visa File' : 'Add Visa File'}</DialogTitle>
            <DialogDescription>
              {editing
                ? `${editing.employee_name} — ${editing.company_name} sheet`
                : 'New-employee visa details for the ICP and MOHRE process. Link a directory employee to autofill, or type the details of a new joiner.'}
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4">
            <FormSection title="Company sheet" icon={<Building2 size={13} />} />
            <Select value={formCompanyId} onValueChange={setFormCompanyId}>
              <SelectTrigger className="h-10 w-full" aria-label="Company sheet">
                <div className="flex min-w-0 items-center gap-1.5">
                  <FileSpreadsheet size={14} className="shrink-0 text-brand" />
                  <SelectValue placeholder="Which company owns this file?" />
                </div>
              </SelectTrigger>
              <SelectContent>
                {(companies ?? []).map((c) => (
                  <SelectItem key={c.id} value={c.id}>{c.name}</SelectItem>
                ))}
              </SelectContent>
            </Select>

            <FormSection title="Employee" icon={<FileText size={13} />} />
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div className="sm:col-span-2">
                <EmployeeCombobox
                  employees={activeEmployees}
                  value={form.employee_id || null}
                  onChange={pickEmployee}
                  placeholder="Link an employee (optional)…"
                  emptyText="No employees found — type the name below instead."
                />
              </div>
              <Field label="Employee name *">
                <Input className={inputCls} value={form.employee_name} onChange={(e) => setField('employee_name', e.target.value)} placeholder="Full name as per passport" />
              </Field>
              <Field label="Employee code">
                <Input className={inputCls} value={form.employee_code} onChange={(e) => setField('employee_code', e.target.value)} placeholder="PUL-2026-…" />
              </Field>
              <Field label="Nationality">
                <NationalitySelect value={form.nationality} onChange={(v) => setField('nationality', v)} />
              </Field>
              <Field label="Profession (as per visa)">
                <Input className={inputCls} value={form.profession} onChange={(e) => setField('profession', e.target.value)} placeholder="e.g. Electrician" />
              </Field>
            </div>

            <FormSection title="Passport" icon={<ShieldCheck size={13} />} />
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <Field label="Passport number">
                <Input className={cn(inputCls, 'font-mono')} value={form.passport_number} onChange={(e) => setField('passport_number', e.target.value)} placeholder="P1543211" />
              </Field>
              <Field label="Passport issue date">
                <Input type="date" className={inputCls} value={form.passport_issue_date} onChange={(e) => setField('passport_issue_date', e.target.value)} />
              </Field>
              <Field label="Passport expiry">
                <Input type="date" className={inputCls} value={form.passport_expiry_date} onChange={(e) => setField('passport_expiry_date', e.target.value)} />
              </Field>
            </div>

            <FormSection title="Entry & Visa" icon={<Plane size={13} />} />
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <Field label="Visa type">
                <Input className={inputCls} value={form.visa_type} onChange={(e) => setField('visa_type', e.target.value)} placeholder="e.g. Employment" />
              </Field>
              <Field label="Date of entry (UAE)">
                <Input type="date" className={inputCls} value={form.entry_date} onChange={(e) => setField('entry_date', e.target.value)} />
              </Field>
            </div>

            <FormSection title="ICP — Residence File" icon={<Scale size={13} />} />
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <Field label="ICP file number">
                <Input className={cn(inputCls, 'font-mono')} value={form.icp_file_number} onChange={(e) => setField('icp_file_number', e.target.value)} placeholder="ICP-2026-…" />
              </Field>
              <Field label="Medical fitness date">
                <Input type="date" className={inputCls} value={form.medical_fitness_date} onChange={(e) => setField('medical_fitness_date', e.target.value)} />
              </Field>
              <Field label="Emirates ID number">
                <Input className={cn(inputCls, 'font-mono')} value={form.emirates_id_number} onChange={(e) => setField('emirates_id_number', e.target.value)} placeholder="784-…" />
              </Field>
              <Field label="Emirates ID expiry">
                <Input type="date" className={inputCls} value={form.emirates_id_expiry} onChange={(e) => setField('emirates_id_expiry', e.target.value)} />
              </Field>
              <Field label="Visa stamping date">
                <Input type="date" className={inputCls} value={form.visa_stamping_date} onChange={(e) => setField('visa_stamping_date', e.target.value)} />
              </Field>
              <Field label="Visa valid until">
                <Input type="date" className={inputCls} value={form.visa_valid_until} onChange={(e) => setField('visa_valid_until', e.target.value)} />
              </Field>
            </div>

            <FormSection title="MOHRE — Labour" icon={<Stamp size={13} />} />
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <Field label="Work permit number">
                <Input className={cn(inputCls, 'font-mono')} value={form.work_permit_number} onChange={(e) => setField('work_permit_number', e.target.value)} placeholder="WP-2026-…" />
              </Field>
              <Field label="Work permit issued">
                <Input type="date" className={inputCls} value={form.work_permit_issue_date} onChange={(e) => setField('work_permit_issue_date', e.target.value)} />
              </Field>
              <Field label="Work permit expiry">
                <Input type="date" className={inputCls} value={form.work_permit_expiry} onChange={(e) => setField('work_permit_expiry', e.target.value)} />
              </Field>
              <Field label="Labour card number">
                <Input className={cn(inputCls, 'font-mono')} value={form.labour_card_number} onChange={(e) => setField('labour_card_number', e.target.value)} placeholder="LC-…" />
              </Field>
            </div>

            <FormSection title="Status & Remarks" icon={<CalendarDays size={13} />} />
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <Field label="Status">
                <Select value={form.status} onValueChange={(v) => setField('status', v)}>
                  <SelectTrigger className="h-10 w-full" aria-label="Visa file status"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {STATUS_OPTIONS.map((s) => (
                      <SelectItem key={s.id} value={s.id}>{s.label}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
              <Field label="Remarks" className="sm:col-span-2">
                <textarea
                  value={form.remarks}
                  onChange={(e) => setField('remarks', e.target.value)}
                  rows={2}
                  placeholder="Where the process stands, next steps, agent notes…"
                  className="flex w-full rounded-md border border-input bg-transparent px-3 py-2 text-sm shadow-sm placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
                />
              </Field>
            </div>
          </div>

          <DialogFooter className="gap-2">
            <Button variant="outline" onClick={() => setFormOpen(false)} disabled={saving}>Cancel</Button>
            <Button onClick={() => void save()} disabled={saving} className="gap-1.5">
              {saving ? <Loader2 size={14} className="animate-spin" /> : <Plus size={14} />}
              {editing ? 'Save Changes' : 'Add to Sheet'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ---- delete confirm ---- */}
      <AlertDialog open={!!deleteTarget} onOpenChange={(o) => { if (!o) setDeleteTarget(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete this visa file?</AlertDialogTitle>
            <AlertDialogDescription>
              {deleteTarget && (
                <>
                  <span className="font-medium text-foreground">{deleteTarget.employee_name}</span>
                  {' '}will be removed from the {deleteTarget.company_name} sheet. This cannot be undone.
                </>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting}>Keep it</AlertDialogCancel>
            <AlertDialogAction
              className="bg-rose-600 text-white hover:bg-rose-700"
              onClick={(e) => { e.preventDefault(); void confirmDelete(); }}
            >
              {deleting ? <Loader2 size={15} className="mr-1.5 animate-spin" /> : <Trash2 size={15} className="mr-1.5" />}
              Delete file
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
