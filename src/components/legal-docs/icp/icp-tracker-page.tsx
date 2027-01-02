'use client';

// ============================================================================
// PULSE Workforce OS — ICP Expiry Management (Legal / Documentation)
// ----------------------------------------------------------------------------
// The editable tracking spreadsheet of the ICP Expiry Tracking PRD:
//   • six live dashboard cards (Total / Expiring Soon / Pending / Appointment
//     Taken / Emirates ID Received / Expired);
//   • an "All Companies" consolidated sheet + one sheet per company. Editing
//     in All Companies updates the ORIGINAL company record (rows keep their
//     company_id). The sheet-tab bar is STICKY at the viewport bottom and the
//     toolbar (view tabs + Arabic toggle + search + actions) is STICKY under
//     the app header — both stay on screen at any scroll position, like an
//     Excel workbook window;
//   • 17 PRD columns with inline cell editing, keyboard flow (Enter = save &
//     move down, Tab = save & move right, Escape = cancel), Ctrl+Z / Ctrl+Y
//     undo-redo of ANY action (cell edits, dialog adds/edits, deletes,
//     appointment bookings and imports), Ctrl+S save nudge, column resize +
//     hide/show, an "Arabic name" toggle (off by default — space management),
//     sortable headers (default = the PRD §5.2 priority) and Excel-style cell
//     borders. Headers AND data fold onto multiple lines when a column is
//     narrowed — nothing ever overlaps a neighbouring cell; TOTAL EXPENSES is
//     computed (ILOE + WHI + ICP + FINES), never typed;
//   • PRD §5.4 row colour coding and the §6 appointment workflow (booking an
//     appointment requires a date — the mandatory-date dialog stamps the
//     booker + time and stops the hourly reminders);
//   • exports: Excel (Unicode-safe incl. Arabic) + landscape PDF;
//   • the hourly expiry ALERT is a UNIVERSAL pop-up mounted in the app shell
//     (icp-global-alert.tsx) — it flashes on ANY page for accounts with
//     Legal / Documentation access, and its "Go to record" button deep-links
//     here through the app store's icpFocusRecordId (consumed below, one-shot).
//     The notification engine itself ticks from the same global host
//     (idempotent per record × recipient × hour — PRD §7).
// ============================================================================

import {
  CalendarClock, CheckCircle2, Clock, Columns3, Download, Eye, FileSpreadsheet,
  FilePlus2, History, Languages, Layers, Loader2, Pencil, Plus, PrinterCheck,
  Search, Sheet, TriangleAlert, Trash2, X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel,
  DropdownMenuSeparator, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { EmptyState, SkeletonRows, StatCard } from '@/components/shared/primitives';
import { dataApi, isDemoMode } from '@/lib/data';
import { exportIcpExcel, exportIcpPdf } from '@/lib/icp-export';
import {
  cleanIcpNationality, ICP_OUT_OF_DUE_STATUSES, ICP_COMPLETED_STATUSES, ICP_TRACKING_STATUSES,
  icpDaysLeft, icpRowTone, icpSortBucket, icpTotal, isIcpConcurrencyError,
} from '@/lib/icp';
import { fmtDate } from '@/lib/format';
import { cn } from '@/lib/utils';
import { useAppStore } from '@/store/app-store';
import { useRealtimeVersion } from '@/store/realtime';
import type {
  Branch, Company, EmployeeVM, IcpRecordInput, IcpTrackingRecord, IcpTrackingStatus,
} from '@/lib/types';
import { IcpImportDialog } from './icp-import-dialog';
import { IcpRecordDialog } from './icp-record-dialog';

// ---------------------------------------------------------------------------
// Column model (PRD §3.1 — the 16 default columns)
// ---------------------------------------------------------------------------
interface IcpCol {
  key: keyof IcpTrackingRecord | 'no';
  label: string;
  w: number;
  /** editable inline */
  edit?: 'text' | 'date' | 'number';
  /** rendered as a select without opening the editor */
  select?: 'status' | 'branch';
  sortable?: boolean;
  /** cannot be hidden */
  locked?: boolean;
}

const ICP_COLS: IcpCol[] = [
  { key: 'no', label: 'NO', w: 52, locked: true },
  { key: 'employee_name', label: 'WORKERS NAME', w: 190, edit: 'text', sortable: true, locked: true },
  { key: 'arabic_name', label: 'ARABIC NAME', w: 160, edit: 'text', sortable: true },
  { key: 'actual_icp_expiry_date', label: 'ACTUAL ICP EXPIRY', w: 140, edit: 'date', sortable: true },
  { key: 'calculated_expiry_date', label: 'EXPIRY DATE (−5d)', w: 140, sortable: true },
  { key: 'unified_number', label: 'UID NUMBER', w: 120, edit: 'text', sortable: true },
  { key: 'nationality', label: 'NATIONALITY', w: 110, edit: 'text', sortable: true },
  { key: 'icp_status', label: 'ICP STATUS', w: 100, edit: 'text', sortable: true },
  { key: 'branch_name', label: 'BRANCH', w: 140, select: 'branch', sortable: true },
  { key: 'class', label: 'CLASS', w: 76, edit: 'text', sortable: true },
  { key: 'tracking_status', label: 'STATUS / BOOKED', w: 190, select: 'status', sortable: true },
  { key: 'appointment_date', label: 'APPOINTMENT DATE', w: 150, edit: 'date', sortable: true },
  { key: 'iloe', label: 'ILOE', w: 80, edit: 'number', sortable: true },
  { key: 'whi', label: 'WHI', w: 80, edit: 'number', sortable: true },
  { key: 'icp_fee', label: 'ICP', w: 80, edit: 'number', sortable: true },
  { key: 'fines', label: 'FINES', w: 80, edit: 'number', sortable: true },
  { key: 'total_expenses', label: 'TOTAL EXPENSES', w: 130, sortable: true },
];

/** every field a save can touch — the diff base for dialog edits, imports and
 *  the undo stack (calculated_expiry_date / total_expenses are computed). */
const EDITABLE_FIELDS = [
  'company_id', 'employee_id', 'employee_name', 'arabic_name', 'unified_number', 'profession',
  'nationality', 'actual_icp_expiry_date', 'icp_status', 'branch_id', 'class', 'tracking_status',
  'appointment_date', 'iloe', 'whi', 'icp_fee', 'fines', 'icp_id',
] as const;

const ALL_SHEET = '__all__';
const COLS_STORAGE_KEY = 'pulse_icp_sheet_cols_v1';
const CHUNK = 100;

type ViewFilter = 'all' | 'expiring' | 'pending' | 'appointment' | 'completed' | 'expired';

/** editing cell coordinates */
interface CellRef { rowId: string; colKey: string }
/** one field change of one record (prev/next values) */
interface CellChange { recordId: string; field: string; prev: unknown; next: unknown }
/** anything the user did that Ctrl+Z can revert — cell edits, dialog
 *  adds/edits, deletes, appointment bookings and imports. */
type UndoStep =
  | { kind: 'cells'; label: string; changes: CellChange[] }
  | { kind: 'create'; label: string; records: IcpTrackingRecord[] }
  | { kind: 'delete'; label: string; records: IcpTrackingRecord[] }
  | { kind: 'import'; label: string; created: IcpTrackingRecord[]; changes: CellChange[] };

const todayYMD = (): string => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

/** human name for a field in undo toasts (falls back to the raw key). */
const fieldLabel = (field: string): string =>
  ICP_COLS.find((c) => c.key === field)?.label ?? field.replace(/_/g, ' ');

// ============================================================================
// The page
// ============================================================================
export function IcpTrackerPage() {
  const version = useRealtimeVersion(['icp_tracking_record', 'icp_import_batch', 'company', 'branch', 'employee']);

  const [records, setRecords] = useState<IcpTrackingRecord[] | null>(null);
  const [companies, setCompanies] = useState<Company[] | null>(null);
  const [branches, setBranches] = useState<Branch[]>([]);
  const [employees, setEmployees] = useState<EmployeeVM[]>([]);

  // sheet + filters
  const [sheetId, setSheetId] = useState<string>(ALL_SHEET);
  const [view, setView] = useState<ViewFilter>('all');
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState<{ col: string; dir: 'asc' | 'desc' } | null>(null);

  // spreadsheet chrome
  const [widths, setWidths] = useState<Record<string, number>>({});
  const [hidden, setHidden] = useState<string[]>([]);
  const [showArabic, setShowArabic] = useState(false);
  const [visibleCount, setVisibleCount] = useState(CHUNK);

  // editing
  const [editor, setEditor] = useState<CellRef | null>(null);
  const [active, setActive] = useState<CellRef | null>(null);
  const undoRef = useRef<UndoStep[]>([]);
  const redoRef = useRef<UndoStep[]>([]);
  /** records snapshot taken when the import dialog OPENS — closing it diffs
   *  the result into one undoable "import" step. */
  const preImportRef = useRef<IcpTrackingRecord[] | null>(null);

  // dialogs
  const [importMode, setImportMode] = useState<'paste' | 'excel' | null>(null);
  const [manualTarget, setManualTarget] = useState<{ mode: 'create' | 'edit'; record?: IcpTrackingRecord } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<IcpTrackingRecord | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [booking, setBooking] = useState<IcpTrackingRecord | null>(null);
  const [bookingDate, setBookingDate] = useState(todayYMD());
  const [savingCell, setSavingCell] = useState(false);

  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const loading = records === null || companies === null;

  // ---- data ----------------------------------------------------------------
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const [recs, comps, brs, emps] = await Promise.all([
        dataApi.listIcpRecords(),
        dataApi.listCompanies(),
        dataApi.listBranches().catch(() => [] as Branch[]),
        dataApi.listEmployees().catch(() => [] as EmployeeVM[]),
      ]);
      if (!cancelled) {
        setRecords(recs);
        setCompanies(comps);
        setBranches(brs);
        setEmployees(emps);
      }
    })().catch(() => { if (!cancelled) { setRecords([]); setCompanies([]); } });
    return () => { cancelled = true; };
  }, [version]);

  // ---- deep link from the GLOBAL expiry alert ("Go to record" — can fire
  //      from any page): jump to the owning company sheet with the record's
  //      DEDICATED details page open (the store already opened it). One-shot:
  //      the id is cleared as soon as it is consumed. ----
  const icpFocusRecordId = useAppStore((s) => s.icpFocusRecordId);
  useEffect(() => {
    if (!icpFocusRecordId || !records) return;
    useAppStore.getState().clearIcpFocusRecord();
    const rec = records.find((r) => r.id === icpFocusRecordId);
    if (!rec) return; // deleted since the alert — nothing to open
    setSearch('');
    setView('all');
    setSheetId(rec.company_id);
  }, [icpFocusRecordId, records]);

  // ---- persisted column chrome ----------------------------------------------
  useEffect(() => {
    try {
      const raw = localStorage.getItem(COLS_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as { widths?: Record<string, number>; hidden?: string[]; arabic?: boolean };
        if (parsed.widths) setWidths(parsed.widths);
        if (parsed.hidden) setHidden(parsed.hidden);
        if (typeof parsed.arabic === 'boolean') setShowArabic(parsed.arabic);
      }
    } catch { /* ignore corrupted chrome */ }
  }, []);

  const persistChrome = useCallback((w: Record<string, number>, h: string[], arabic: boolean) => {
    try { localStorage.setItem(COLS_STORAGE_KEY, JSON.stringify({ widths: w, hidden: h, arabic })); } catch { /* ignore */ }
  }, []);

  const colWidth = (col: IcpCol): number => widths[col.key as string] ?? col.w;
  const setColWidth = (key: string, w: number) => {
    setWidths((prev) => {
      const next = { ...prev, [key]: w };
      persistChrome(next, hidden, showArabic);
      return next;
    });
  };
  const toggleCol = (key: string) => {
    setHidden((prev) => {
      const next = prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key];
      persistChrome(widths, next, showArabic);
      return next;
    });
  };
  /** the "Arabic name" toggle next to the view tabs — OFF by default so the
   *  sheet keeps its width; ON reveals the ARABIC NAME column. */
  const toggleArabic = (v: boolean) => {
    setShowArabic(v);
    persistChrome(widths, hidden, v);
  };

  const cols = useMemo(
    () => ICP_COLS.filter((c) => !hidden.includes(c.key as string) && (showArabic || c.key !== 'arabic_name')),
    [hidden, showArabic],
  );

  // ---- derived sheet data -----------------------------------------------------
  const allCompanies = sheetId === ALL_SHEET;
  const sheetRecords = useMemo(
    () => (records ?? []).filter((r) => allCompanies || r.company_id === sheetId),
    [records, sheetId, allCompanies],
  );

  const stats = useMemo(() => {
    // Due = still pending or on hold — a row with an appointment already
    // booked, an ID printed / received, or cancelled is OUT of the due
    // workflow entirely (2027-01-05)
    const due = sheetRecords.filter((r) => !ICP_OUT_OF_DUE_STATUSES.includes(r.tracking_status));
    return {
      total: sheetRecords.length,
      expiring: due.filter((r) => { const d = icpDaysLeft(r.actual_icp_expiry_date); return d !== null && d >= 0 && d <= 5; }).length,
      pending: sheetRecords.filter((r) => r.tracking_status === 'pending').length,
      appointment: sheetRecords.filter((r) => r.tracking_status === 'appointment_taken').length,
      idPrinted: sheetRecords.filter((r) => r.tracking_status === 'id_printed').length,
      received: sheetRecords.filter((r) => r.tracking_status === 'emirates_id_received').length,
      expired: due.filter((r) => { const d = icpDaysLeft(r.actual_icp_expiry_date); return d !== null && d < 0; }).length,
    };
  }, [sheetRecords]);

  const rows = useMemo(() => {
    const q = search.trim().toLowerCase();
    let list = sheetRecords.filter((r) => {
      // Due views (Expiring Soon / Expired) count only pending + on-hold rows —
      // an appointment already booked, an ID printed / received or a
      // cancelled row is out of the due workflow (2027-01-05)
      if (view === 'expiring') {
        if (ICP_OUT_OF_DUE_STATUSES.includes(r.tracking_status)) return false;
        const d = icpDaysLeft(r.actual_icp_expiry_date);
        if (d === null || d < 0 || d > 5) return false;
      } else if (view === 'expired') {
        if (ICP_OUT_OF_DUE_STATUSES.includes(r.tracking_status)) return false;
        const d = icpDaysLeft(r.actual_icp_expiry_date);
        if (d === null || d >= 0) return false;
      } else if (view === 'completed') {
        // completed = ID card printed OR received (card in hand)
        if (!ICP_COMPLETED_STATUSES.includes(r.tracking_status)) return false;
      } else if (view !== 'all') {
        const map: Record<string, IcpTrackingStatus> = {
          pending: 'pending', appointment: 'appointment_taken',
        };
        if (r.tracking_status !== map[view]) return false;
      }
      if (!q) return true;
      return [
        r.employee_name, r.arabic_name, r.unified_number, r.nationality,
        r.profession, r.icp_status, r.icp_id, r.class, r.branch_name, r.company_name,
      ].some((v) => (v ?? '').toLowerCase().includes(q));
    });

    if (sort) {
      const dir = sort.dir === 'asc' ? 1 : -1;
      list = [...list].sort((a, b) => {
        const av = String((a as unknown as Record<string, unknown>)[sort.col] ?? '');
        const bv = String((b as unknown as Record<string, unknown>)[sort.col] ?? '');
        return av.localeCompare(bv, undefined, { numeric: true }) * dir;
      });
    } else {
      // PRD §5.2 default priority
      list = [...list].sort((a, b) => {
        const ba = icpSortBucket(a); const bb = icpSortBucket(b);
        if (ba !== bb) return ba - bb;
        const da = icpDaysLeft(a.actual_icp_expiry_date);
        const db = icpDaysLeft(b.actual_icp_expiry_date);
        if (da !== null && db !== null && da !== db) return da - db;
        if (da === null && db !== null) return 1;
        if (da !== null && db === null) return -1;
        return a.employee_name.localeCompare(b.employee_name);
      });
    }
    return list;
  }, [sheetRecords, search, view, sort]);

  // progressive rendering keeps 10k-row sheets smooth (PRD §8.5)
  useEffect(() => { setVisibleCount(CHUNK); }, [sheetId, search, view, sort]);
  useEffect(() => {
    const el = sentinelRef.current;
    if (!el) return;
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) {
        setVisibleCount((c) => Math.min(c + CHUNK, rows.length));
      }
    }, { rootMargin: '400px' });
    io.observe(el);
    return () => io.disconnect();
  }, [rows.length]);

  const countByCompany = useMemo(() => {
    const m = new Map<string, number>();
    (records ?? []).forEach((r) => m.set(r.company_id, (m.get(r.company_id) ?? 0) + 1));
    return m;
  }, [records]);

  // ---- saving ----------------------------------------------------------------
  const buildInput = (r: IcpTrackingRecord, patch: Record<string, unknown>): IcpRecordInput => ({
    id: r.id,
    company_id: r.company_id,
    employee_id: r.employee_id,
    employee_name: r.employee_name,
    arabic_name: r.arabic_name,
    unified_number: r.unified_number,
    profession: r.profession,
    nationality: r.nationality,
    actual_icp_expiry_date: r.actual_icp_expiry_date,
    icp_status: r.icp_status,
    branch_id: r.branch_id,
    class: r.class,
    tracking_status: r.tracking_status,
    appointment_date: r.appointment_date,
    iloe: r.iloe,
    whi: r.whi,
    icp_fee: r.icp_fee,
    fines: r.fines,
    icp_id: r.icp_id,
    total_expenses: r.total_expenses,
    expected_updated_at: r.updated_at,
    ...patch,
  });

  /** input that re-creates a deleted record (new id — the data layer stamps
   *  a fresh one; undo/redo bookkeeping swaps the snapshot to the new id). */
  const recreateInput = (r: IcpTrackingRecord): IcpRecordInput =>
    buildInput(r, { id: undefined, expected_updated_at: null });

  /** record one completed user action on the undo stack (clears redo). */
  const pushStep = useCallback((step: UndoStep) => {
    undoRef.current.push(step);
    if (undoRef.current.length > 40) undoRef.current.shift();
    redoRef.current = [];
  }, []);

  /** persist a field patch WITHOUT touching the undo stack (used by both the
   *  live edits and the undo/redo replayer). One atomic save per record.
   *
   *  2027-01-05 — two additions that kill the "row was changed by someone
   *  else" dead end:
   *   1. the SAVED row returned by the data layer is applied to the local
   *      records state IMMEDIATELY — the next cell edit on the same row
   *      (Excel-style Tab / Enter chains) always sees the fresh
   *      expected_updated_at, no matter when the realtime refetch lands;
   *   2. if a conflict still slips through (another window / user edited
   *      first), the edit is automatically RE-APPLIED on a freshly fetched
   *      row — a one-shot merge that keeps their changes to OTHER fields and
   *      never blocks the typist. */
  const saveFields = async (r: IcpTrackingRecord, patch: Record<string, unknown>): Promise<boolean> => {
    setSavingCell(true);
    const applySaved = (saved: IcpTrackingRecord) => {
      setRecords((prev) => (prev ? prev.map((x) => (x.id === saved.id ? saved : x)) : prev));
    };
    try {
      applySaved(await dataApi.saveIcpRecord(buildInput(r, patch)));
      return true;
    } catch (err) {
      if (!isIcpConcurrencyError(err)) {
        toast.error(err instanceof Error ? err.message : 'Could not save the change');
        return false;
      }
      // auto-recover: merge the same patch onto the freshest server row
      const fresh = (await dataApi.listIcpRecords().catch(() => null))?.find((x) => x.id === r.id) ?? null;
      if (!fresh) {
        toast.error('This record was deleted while you were editing');
        return false;
      }
      try {
        applySaved(await dataApi.saveIcpRecord(buildInput(fresh, patch)));
        toast.info('Merged with the latest saved version', {
          description: `${r.employee_name} — the row changed elsewhere meanwhile; your edit was applied on top of it.`,
        });
        return true;
      } catch (err2) {
        toast.error(err2 instanceof Error ? err2.message : 'Could not save the change');
        return false;
      }
    } finally {
      setSavingCell(false);
    }
  };

  /** commit one cell (inline editor / clear / paste). The change is captured
   *  for Ctrl+Z. */
  const commitCell = async (r: IcpTrackingRecord, field: string, value: unknown) => {
    // nationalities never keep the ICP listing's trailing status wording
    if (field === 'nationality' && typeof value === 'string') {
      value = cleanIcpNationality(value);
    }
    const prev = (r as unknown as Record<string, unknown>)[field];
    if (String(prev ?? '') === String(value ?? '')) return true;
    const ok = await saveFields(r, { [field]: value });
    if (ok) {
      pushStep({
        kind: 'cells',
        label: `${fieldLabel(field)} on ${r.employee_name}`,
        changes: [{ recordId: r.id, field, prev, next: value }],
      });
    }
    return ok;
  };

  /** status dropdown change — Appointment Taken without a date opens the
   *  mandatory booking dialog first (PRD §6.2) */
  const changeStatus = async (r: IcpTrackingRecord, next: IcpTrackingStatus) => {
    if (next === 'appointment_taken' && !r.appointment_date) {
      setBooking(r);
      setBookingDate(todayYMD());
      return;
    }
    await commitCell(r, 'tracking_status', next);
  };

  const bookAppointment = async () => {
    if (!booking) return;
    if (!bookingDate) { toast.error('Pick the appointment date'); return; }
    const ok = await saveFields(booking, { tracking_status: 'appointment_taken', appointment_date: bookingDate });
    if (!ok) return;
    pushStep({
      kind: 'cells',
      label: `appointment booked for ${booking.employee_name}`,
      changes: [
        { recordId: booking.id, field: 'tracking_status', prev: booking.tracking_status, next: 'appointment_taken' },
        { recordId: booking.id, field: 'appointment_date', prev: booking.appointment_date, next: bookingDate },
      ],
    });
    toast.success('Appointment booked', {
      description: `${booking.employee_name} — ${fmtDate(bookingDate)} · hourly reminders stopped.`,
    });
    setBooking(null);
  };

  /** the manual add / edit dialog finished — record what it did. */
  const handleRecordSaved = useCallback((before: IcpTrackingRecord | null, after: IcpTrackingRecord) => {
    if (!before) {
      pushStep({ kind: 'create', label: `record ${after.employee_name} added`, records: [after] });
      return;
    }
    const changes: CellChange[] = [];
    EDITABLE_FIELDS.forEach((f) => {
      const p = (before as unknown as Record<string, unknown>)[f];
      const n = (after as unknown as Record<string, unknown>)[f];
      if (String(p ?? '') !== String(n ?? '')) changes.push({ recordId: after.id, field: f, prev: p, next: n });
    });
    if (changes.length > 0) {
      pushStep({ kind: 'cells', label: `record ${after.employee_name} edited`, changes });
    }
  }, [pushStep]);

  // ---- undo / redo of ANY previous action --------------------------------------
  /** replay (or revert) one stack step against a freshly fetched list, so the
   *  optimistic-concurrency stamp is always current. */
  const applyStep = async (step: UndoStep, dir: 'undo' | 'redo'): Promise<boolean> => {
    const fresh = await dataApi.listIcpRecords().catch(() => [] as IcpTrackingRecord[]);
    const byId = new Map(fresh.map((r) => [r.id, r]));
    const back = dir === 'undo';

    // 1) field changes — one atomic save per record
    if (step.kind === 'cells' || step.kind === 'import') {
      const patches = new Map<string, Record<string, unknown>>();
      step.changes.forEach((c) => {
        const p = patches.get(c.recordId) ?? {};
        p[c.field] = back ? c.prev : c.next;
        patches.set(c.recordId, p);
      });
      let ok = true;
      for (const [rid, patch] of patches) {
        const rec = byId.get(rid);
        if (!rec) continue;
        if (!(await saveFields(rec, patch))) ok = false;
      }
      if (step.kind === 'cells') return ok;
      // imports also created rows — remove them on undo, re-create on redo
      if (back) {
        for (const r of step.created) await dataApi.deleteIcpRecord(r.id).catch(() => undefined);
        return ok;
      }
      const recreated: IcpTrackingRecord[] = [];
      for (const r of step.created) {
        try { recreated.push(await dataApi.saveIcpRecord(recreateInput(r))); } catch { /* keep going */ }
      }
      step.created = recreated;
      return ok || recreated.length > 0;
    }

    // 2) row lifecycle
    if (step.kind === 'create') {
      if (back) {
        for (const r of step.records) await dataApi.deleteIcpRecord(r.id).catch(() => undefined);
        return true;
      }
      const recreated: IcpTrackingRecord[] = [];
      for (const r of step.records) {
        try { recreated.push(await dataApi.saveIcpRecord(recreateInput(r))); } catch { /* keep going */ }
      }
      step.records = recreated;
      return recreated.length > 0;
    }
    // delete: undo re-creates the row(s), redo removes them again
    if (back) {
      const recreated: IcpTrackingRecord[] = [];
      for (const r of step.records) {
        try { recreated.push(await dataApi.saveIcpRecord(recreateInput(r))); } catch { /* keep going */ }
      }
      step.records = recreated;
      return recreated.length > 0;
    }
    for (const r of step.records) await dataApi.deleteIcpRecord(r.id).catch(() => undefined);
    return true;
  };

  const runUndoRedo = async (dir: 'undo' | 'redo') => {
    const stack = dir === 'undo' ? undoRef.current : redoRef.current;
    const step = stack.pop();
    if (!step) { toast.info(dir === 'undo' ? 'Nothing to undo' : 'Nothing to redo'); return; }
    setSavingCell(true);
    let ok = false;
    try {
      ok = await applyStep(step, dir);
    } finally {
      setSavingCell(false);
    }
    if (!ok) {
      stack.push(step); // failed — leave the history untouched
      return;
    }
    (dir === 'undo' ? redoRef.current : undoRef.current).push(step);
    toast.success(`${dir === 'undo' ? 'Undone' : 'Redone'} — ${step.label}`);
    // drop UI state that points at rows which no longer exist
    const fresh = await dataApi.listIcpRecords().catch(() => null);
    if (fresh) {
      const ids = new Set(fresh.map((r) => r.id));
      setEditor((e) => (e && !ids.has(e.rowId) ? null : e));
      setActive((a) => (a && !ids.has(a.rowId) ? null : a));
      setDeleteTarget((d) => (d && !ids.has(d.id) ? null : d));
    }
  };

  const confirmDelete = async () => {
    if (!deleteTarget || deleting) return;
    setDeleting(true);
    try {
      await dataApi.deleteIcpRecord(deleteTarget.id);
      pushStep({ kind: 'delete', label: `record ${deleteTarget.employee_name} deleted`, records: [deleteTarget] });
      toast.success('Record deleted', { description: `${deleteTarget.employee_name} — removed from the ${deleteTarget.company_name} sheet. Ctrl+Z restores it.` });
      setDeleteTarget(null);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not delete the record');
    } finally {
      setDeleting(false);
    }
  };

  // ---- import undo: diff the post-import list against the opening snapshot ----
  const prevImportModeRef = useRef<'paste' | 'excel' | null>(null);
  useEffect(() => {
    const wasOpen = prevImportModeRef.current !== null;
    const isOpen = importMode !== null;
    prevImportModeRef.current = importMode;
    if (isOpen) {
      if (!wasOpen) preImportRef.current = records ?? []; // snapshot on open
      return;
    }
    const before = preImportRef.current;
    if (!before || !wasOpen) return; // only diff on the close transition
    preImportRef.current = null;
    // the records state can still be the pre-import array at this instant
    // (the realtime reload is in flight) — ask the source of truth directly
    void (async () => {
      const fresh = await dataApi.listIcpRecords().catch(() => null);
      if (!fresh) return;
      const beforeMap = new Map(before.map((r) => [r.id, r]));
      const created = fresh.filter((r) => !beforeMap.has(r.id));
      const changes: CellChange[] = [];
      fresh.forEach((r) => {
        const b = beforeMap.get(r.id);
        if (!b) return;
        EDITABLE_FIELDS.forEach((f) => {
          const p = (b as unknown as Record<string, unknown>)[f];
          const n = (r as unknown as Record<string, unknown>)[f];
          if (String(p ?? '') !== String(n ?? '')) changes.push({ recordId: r.id, field: f, prev: p, next: n });
        });
      });
      if (created.length === 0 && changes.length === 0) return;
      pushStep({
        kind: 'import',
        label: `import — ${created.length} added, ${new Set(changes.map((c) => c.recordId)).size} updated`,
        created,
        changes,
      });
    })();
  }, [records, importMode, pushStep]);

  // ---- keyboard -----------------------------------------------------------------
  // Ctrl+Z / Ctrl+Y (window-level, so it works wherever focus sits) undoes ANY
  // previous action. Inside text inputs the browser's native text undo wins;
  // while a dialog is open the dialog owns the keyboard.
  const isNativeTarget = (t: EventTarget | null): boolean =>
    t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement || t instanceof HTMLSelectElement;

  // while the record's DEDICATED details page is open the sheet is hidden —
  // its undo/redo listener must stay quiet (the details page owns the keys)
  const viewingRecordId = useAppStore((s) => s.icpViewingRecordId);
  const dialogsOpen = importMode !== null || manualTarget !== null || viewingRecordId !== null
    || deleteTarget !== null || booking !== null;
  const undoRedoRef = useRef({ undo: () => void runUndoRedo('undo'), redo: () => void runUndoRedo('redo') });
  useEffect(() => {
    undoRedoRef.current = { undo: () => void runUndoRedo('undo'), redo: () => void runUndoRedo('redo') };
  });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      const k = e.key.toLowerCase();
      if (k !== 'z' && k !== 'y') return;
      if (isNativeTarget(e.target)) return;
      if (dialogsOpen) return;
      e.preventDefault();
      if (k === 'y' || (k === 'z' && e.shiftKey)) undoRedoRef.current.redo();
      else undoRedoRef.current.undo();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [dialogsOpen]);

  const onContainerKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (isNativeTarget(e.target)) return;
    const meta = e.ctrlKey || e.metaKey;
    const k = e.key.toLowerCase();
    // Ctrl+Z / Ctrl+Y are handled by the window-level listener above
    if (meta && k === 's') { e.preventDefault(); toast.success('All changes are saved', { description: 'Every cell edit saves instantly — no pending changes.' }); return; }
    if (meta && k === 'c' && active) {
      const rec = (records ?? []).find((r) => r.id === active.rowId);
      const v = rec ? String((rec as unknown as Record<string, unknown>)[active.colKey] ?? '') : '';
      void navigator.clipboard?.writeText(v);
      return;
    }
    if ((e.key === 'Delete' || e.key === 'Backspace') && active) {
      const col = ICP_COLS.find((c) => c.key === active.colKey);
      const rec = (records ?? []).find((r) => r.id === active.rowId);
      if (col?.edit && rec) { e.preventDefault(); void commitCell(rec, active.colKey, null); }
    }
  };

  const onContainerPaste = (e: React.ClipboardEvent<HTMLDivElement>) => {
    if (isNativeTarget(e.target) || !active) return;
    const col = ICP_COLS.find((c) => c.key === active.colKey);
    const rec = (records ?? []).find((r) => r.id === active.rowId);
    if (!col?.edit || !rec) return;
    e.preventDefault();
    const text = e.clipboardData.getData('text/plain').trim();
    let value: unknown = text;
    if (col.edit === 'number') {
      const n = Number(text.replace(/[, ]/g, ''));
      value = text === '' || Number.isNaN(n) ? null : n;
    }
    void commitCell(rec, active.colKey, value);
  };

  // ---- move editor (Enter down / Tab right) -----------------------------------
  const moveEditor = (rowId: string, colKey: string, dRow: number, dCol: number) => {
    const rIdx = rows.findIndex((r) => r.id === rowId);
    const cIdx = cols.findIndex((c) => c.key === colKey);
    const nextRow = rows[rIdx + dRow];
    let c = cIdx + dCol;
    let nextCol = cols[c];
    while (nextCol && !nextCol.edit && dCol !== 0) { c += dCol; nextCol = cols[c]; }
    if (nextRow && nextCol?.edit) setEditor({ rowId: nextRow.id, colKey: nextCol.key as string });
    else setEditor(null);
  };

  // ---- column resize -----------------------------------------------------------
  const startResize = (e: React.MouseEvent, colKey: string) => {
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const startW = colWidth(ICP_COLS.find((c) => c.key === colKey)!);
    const move = (ev: MouseEvent) => {
      setColWidth(colKey, Math.max(56, Math.round(startW + ev.clientX - startX)));
    };
    const up = () => {
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
    };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  };

  const toggleSort = (colKey: string) => {
    setSort((prev) => {
      if (!prev || prev.col !== colKey) return { col: colKey, dir: 'asc' };
      if (prev.dir === 'asc') return { col: colKey, dir: 'desc' };
      return null; // back to the PRD default priority
    });
  };

  const sheetLabel = allCompanies ? 'All Companies' : companies?.find((c) => c.id === sheetId)?.name ?? 'Sheet';

  // ===========================================================================
  return (
    <div className="space-y-5">
      {/* ---- dashboard cards (live values, current sheet scope) ---- */}
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4 xl:grid-cols-7">
        <StatCard label="Total Records" value={stats.total} icon={<Layers size={18} />} tone="brand" hint={sheetLabel} />
        <StatCard label="Expiring Soon (≤5d)" value={stats.expiring} icon={<TriangleAlert size={18} />} tone="rose" hint="Due & inside the alert window" />
        <StatCard label="Appointments Pending" value={stats.pending} icon={<Clock size={18} />} tone="amber" hint="Still waiting to book" />
        <StatCard label="Appointment Taken" value={stats.appointment} icon={<CalendarClock size={18} />} tone="cyan" hint="Out of due — reminders stopped" />
        <StatCard label="ID Printed" value={stats.idPrinted} icon={<PrinterCheck size={18} />} tone="teal" hint="Awaiting collection" />
        <StatCard label="Emirates ID Received" value={stats.received} icon={<CheckCircle2 size={18} />} tone="emerald" hint="Process finished" />
        <StatCard label="Expired / Overdue" value={stats.expired} icon={<TriangleAlert size={18} />} tone="rose" hint="Due & past expiry" />
      </div>

      {/* ---- view tabs + Arabic name toggle + search + actions ----
          STICKY: pinned just under the app header while the sheet scrolls,
          so search, filters and actions stay reachable at any scroll
          position (Excel-ribbon style) */}
      <div className="sticky top-16 z-30 -mx-1 flex flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded-xl border border-border/60 bg-card/95 px-3 py-2.5 shadow-lg shadow-black/10 backdrop-blur-xl">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <Tabs value={view} onValueChange={(v) => setView(v as ViewFilter)}>
            <TabsList className="flex-wrap">
              <TabsTrigger value="all">All</TabsTrigger>
              <TabsTrigger value="expiring">Expiring Soon</TabsTrigger>
              <TabsTrigger value="pending">Pending</TabsTrigger>
              <TabsTrigger value="appointment">Appointment Taken</TabsTrigger>
              <TabsTrigger value="completed">Completed</TabsTrigger>
              <TabsTrigger value="expired">Expired</TabsTrigger>
            </TabsList>
          </Tabs>
          <label
            className="flex cursor-pointer select-none items-center gap-2 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
            title="Show the ARABIC NAME column — off by default to keep the sheet compact"
          >
            <Switch checked={showArabic} onCheckedChange={toggleArabic} aria-label="Toggle the Arabic name column" />
            <span className="flex items-center gap-1"><Languages size={13} /> Arabic name</span>
          </label>
        </div>
        <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row sm:items-center">
          <div className="relative w-full sm:max-w-xs">
            <Search size={16} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search name, UID, nationality…"
              className="h-10 pl-9 pr-9"
            />
            {search && (
              <button type="button" onClick={() => setSearch('')} aria-label="Clear search" className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground">
                <X size={14} />
              </button>
            )}
          </div>

          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button className="h-10 gap-1.5" disabled={loading}>
                <Plus size={15} /> Add Record
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-64">
              <DropdownMenuLabel className="text-xs">Add to {sheetLabel}</DropdownMenuLabel>
              <DropdownMenuItem className="gap-2" onClick={() => setImportMode('paste')}>
                <FilePlus2 size={15} className="text-brand" /> Import from ICP (Bulk Paste)
              </DropdownMenuItem>
              <DropdownMenuItem className="gap-2" onClick={() => setImportMode('excel')}>
                <FileSpreadsheet size={15} className="text-brand" /> Import Excel File
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem className="gap-2" onClick={() => setManualTarget({ mode: 'create' })}>
                <Pencil size={15} className="text-brand" /> Add Manually
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>

          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="outline" className="h-10 gap-1.5">
                <Download size={15} /> Export
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem className="gap-2" onClick={() => exportIcpExcel(rows, sheetLabel, allCompanies)}>
                <FileSpreadsheet size={15} className="text-emerald-500" /> Excel (.xlsx)
              </DropdownMenuItem>
              <DropdownMenuItem className="gap-2" onClick={() => exportIcpPdf(rows, sheetLabel, allCompanies)}>
                <Download size={15} className="text-rose-500" /> PDF (landscape)
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      {/* ---- spreadsheet ---- */}
      {loading ? <SkeletonRows rows={6} /> : (companies ?? []).length === 0 ? (
        <EmptyState
          icon={<Sheet size={22} />}
          title="No companies yet"
          description="Companies (and therefore sheets) are created from the Employees form — Add / Edit Employee → Company → Add New Company…"
        />
      ) : (
        <div
          className="card-glow overflow-hidden rounded-xl border bg-card focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-brand/40"
          tabIndex={0}
          role="grid"
          aria-label="ICP expiry tracking spreadsheet"
          onKeyDown={onContainerKeyDown}
          onPaste={onContainerPaste}
        >
          <div className="overflow-x-auto">
            <Table className="border-border/60 table-fixed [&_td:not(:last-child)]:border-r [&_th:not(:last-child)]:border-r">
              <TableHeader>
                <TableRow className="hover:bg-transparent">
                  {allCompanies && (
                    <TableHead className="sticky left-0 z-20 w-[150px] bg-card px-3 py-2.5 text-xs uppercase tracking-wide text-muted-foreground">
                      COMPANY
                    </TableHead>
                  )}
                  {cols.map((col) => {
                    const isSticky = col.key === 'no' || col.key === 'employee_name';
                    const leftPad = allCompanies ? 150 : 0;
                    const stickyLeft = col.key === 'employee_name' ? leftPad + colWidth(ICP_COLS[0]) : leftPad;
                    return (
                      <TableHead
                        key={col.key as string}
                        style={{ width: colWidth(col), minWidth: colWidth(col), ...(isSticky ? { left: stickyLeft } : {}), ...(col.key === 'no' ? { maxWidth: colWidth(col) } : {}) }}
                        className={cn(
                          'group relative select-none whitespace-normal px-3 py-2.5 text-xs uppercase leading-snug tracking-wide text-muted-foreground',
                          (col.sortable || col.select) && 'cursor-pointer hover:text-foreground',
                          isSticky && 'sticky z-20 bg-card',
                          sort?.col === col.key && 'text-foreground',
                        )}
                        onClick={() => (col.sortable || col.select) && toggleSort(col.key as string)}
                        title={
                          col.key === 'calculated_expiry_date' ? 'Auto: actual ICP expiry − 5 calendar days'
                            : col.key === 'total_expenses' ? 'Auto: ILOE + WHI + ICP + FINES'
                              : undefined
                        }
                      >
                        <span className="flex min-w-0 flex-wrap items-center gap-x-1 gap-y-0.5 leading-snug">
                          <span className="[overflow-wrap:anywhere]">{col.label}</span>
                          {sort?.col === col.key && (
                            <span className="text-[9px]">{sort.dir === 'asc' ? '▲' : '▼'}</span>
                          )}
                        </span>
                        <span
                          role="separator"
                          aria-label={`Resize ${col.label}`}
                          onMouseDown={(e) => startResize(e, col.key as string)}
                          onClick={(e) => e.stopPropagation()}
                          className="absolute right-0 top-0 h-full w-1.5 cursor-col-resize select-none bg-transparent hover:bg-brand/40"
                        />
                      </TableHead>
                    );
                  })}
                  <TableHead className="sticky right-0 z-20 w-[120px] bg-card px-3 py-2.5 text-center text-xs uppercase tracking-wide text-muted-foreground">
                    Actions
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={cols.length + (allCompanies ? 2 : 1)} className="py-14 text-center text-sm text-muted-foreground">
                      {search || view !== 'all'
                        ? 'No records match the current filters.'
                        : 'This sheet is empty — use Add Record to import from ICP or add a worker manually.'}
                    </TableCell>
                  </TableRow>
                )}
                {rows.slice(0, visibleCount).map((r, i) => {
                  const tone = icpRowTone(r);
                  const days = icpDaysLeft(r.actual_icp_expiry_date);
                  // sticky columns must sit at the same offsets as their header
                  // cells — opaque bg-card so scrolled cells never show through
                  // (the row tone is re-applied on the inner wrapper)
                  const leftPad = allCompanies ? 150 : 0;
                  const stickyLeft = (key: string): number =>
                    key === 'employee_name' ? leftPad + colWidth(ICP_COLS[0]) : leftPad;
                  return (
                    <TableRow key={r.id} className={cn('group', tone.cls)}>
                      {allCompanies && (
                        <TableCell className="sticky left-0 z-10 bg-card p-0 align-middle">
                          <div className={cn('px-3 py-2 text-xs font-medium', tone.cls)}>
                            <span className="whitespace-normal leading-snug [overflow-wrap:anywhere]">{r.company_name}</span>
                          </div>
                        </TableCell>
                      )}
                      {cols.map((col) => {
                        const key = col.key as string;
                        const editing = editor?.rowId === r.id && editor.colKey === key;
                        const isActive = active?.rowId === r.id && active.colKey === key;
                        const value = (r as unknown as Record<string, unknown>)[col.key as string];
                        const isStickyCol = col.key === 'no' || col.key === 'employee_name';
                        // data folds exactly like the header — wrapped inside
                        // the cell, never bleeding into a neighbour (Excel-like)
                        const dataCls = cn(
                          'whitespace-normal leading-snug [overflow-wrap:anywhere]',
                          col.key === 'no' && 'text-muted-foreground tabular-nums',
                          col.key === 'employee_name' && 'font-medium',
                          col.key === 'unified_number' && 'font-mono tabular-nums',
                          col.key === 'actual_icp_expiry_date' && days !== null && days < 0 && 'font-semibold text-rose-600 dark:text-rose-400',
                          col.key === 'calculated_expiry_date' && 'text-muted-foreground',
                          (col.key === 'iloe' || col.key === 'whi' || col.key === 'icp_fee' || col.key === 'fines') && 'tabular-nums',
                        );
                        const content = col.key === 'no' ? (
                          i + 1
                        ) : col.key === 'tracking_status' ? (
                          <Select value={r.tracking_status} onValueChange={(v) => void changeStatus(r, v as IcpTrackingStatus)}>
                            <SelectTrigger
                              className="h-7 w-full border-transparent bg-transparent px-2 text-[11px] shadow-none hover:border-border dark:bg-transparent"
                              aria-label={`Status of ${r.employee_name}`}
                            >
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              {ICP_TRACKING_STATUSES.map((s) => (
                                <SelectItem key={s.id} value={s.id}>{s.label}</SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        ) : col.select === 'branch' ? (
                          <Select
                            value={r.branch_id ?? 'none'}
                            onValueChange={(v) => { void commitCell(r, 'branch_id', v === 'none' ? null : v); }}
                          >
                            <SelectTrigger
                              className="h-7 w-full border-transparent bg-transparent px-2 text-[11px] shadow-none hover:border-border dark:bg-transparent"
                              aria-label={`Branch of ${r.employee_name}`}
                            >
                              <SelectValue placeholder="—" />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="none">No branch</SelectItem>
                              {branches.map((b) => (
                                <SelectItem key={b.id} value={b.id}>{b.name}</SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        ) : editing ? (
                          <CellEditor
                            col={col}
                            value={value == null ? '' : String(value)}
                            saving={savingCell}
                            onCommit={(raw, move) => {
                              let v: unknown = raw;
                              if (col.edit === 'number') {
                                const n = Number(raw.replace(/[, ]/g, ''));
                                v = raw === '' || Number.isNaN(n) ? null : n;
                              } else if (raw === '') {
                                v = null;
                              }
                              void commitCell(r, key, v).then((ok) => {
                                if (ok && move) moveEditor(r.id, key, move[0], move[1]);
                                else setEditor(null);
                              });
                            }}
                            onCancel={() => setEditor(null)}
                          />
                        ) : col.key === 'arabic_name' ? (
                          <span dir="rtl" className="whitespace-normal leading-snug [overflow-wrap:anywhere]">{value == null ? '—' : String(value)}</span>
                        ) : col.key === 'total_expenses' ? (
                          icpTotal(r) == null
                            ? <span className="text-muted-foreground/70">—</span>
                            : <span className="font-medium tabular-nums">{icpTotal(r)}</span>
                        ) : col.edit === 'date' ? (
                          value == null ? <span className="text-muted-foreground/70">—</span> : fmtDate(String(value), 'dd MMM yy')
                        ) : value == null || value === '' ? (
                          <span className="text-muted-foreground/70">—</span>
                        ) : (
                          String(value)
                        );
                        return isStickyCol ? (
                          <TableCell
                            key={key}
                            style={{ left: stickyLeft(key) }}
                            onClick={() => {
                              setActive({ rowId: r.id, colKey: key });
                              if (col.edit) setEditor({ rowId: r.id, colKey: key });
                            }}
                            className={cn(
                              'sticky z-10 bg-card p-0 align-middle',
                              !!col.edit && 'cursor-text',
                              isActive && !editing && 'ring-1 ring-inset ring-brand/40',
                            )}
                          >
                            <div className={cn('px-3 py-2 text-xs', tone.cls, dataCls)}>{content}</div>
                          </TableCell>
                        ) : (
                          <TableCell
                            key={key}
                            onClick={() => {
                              setActive({ rowId: r.id, colKey: key });
                              if (col.edit) setEditor({ rowId: r.id, colKey: key });
                            }}
                            className={cn(
                              'px-3 py-2 align-middle text-xs',
                              dataCls,
                              isActive && !editing && 'ring-1 ring-inset ring-brand/40',
                              !!col.edit && 'cursor-text',
                            )}
                          >
                            {content}
                          </TableCell>
                        );
                      })}
                      <TableCell className="sticky right-0 z-10 bg-card p-0 align-middle">
                        <div className={cn('flex items-center justify-center gap-1.5 px-2 py-2', tone.cls)}>
                          <Button variant="ghost" size="icon" className="size-7" aria-label={`View ${r.employee_name}`} title="Open the full record file" onClick={() => useAppStore.getState().openIcpRecord(r.id)}>
                            <Eye size={14} />
                          </Button>
                          <Button variant="ghost" size="icon" className="size-7" aria-label={`Edit ${r.employee_name}`} title="Edit the full record" onClick={() => setManualTarget({ mode: 'edit', record: r })}>
                            <Pencil size={13} />
                          </Button>
                          <Button variant="ghost" size="icon" className="size-7 text-rose-500 hover:text-rose-600" aria-label={`Delete ${r.employee_name}`} title="Delete the record" onClick={() => setDeleteTarget(r)}>
                            <Trash2 size={13} />
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
          {rows.length > visibleCount && (
            <div ref={sentinelRef} className="flex items-center justify-center gap-2 border-t py-2 text-[11px] text-muted-foreground">
              <Loader2 size={12} className="animate-spin" /> Loading more rows… ({visibleCount} of {rows.length})
            </div>
          )}
        </div>
      )}

      {/* ---- colour legend (PRD §5.4) ---- */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 px-1 text-[11px] text-muted-foreground">
        <span className="font-medium uppercase tracking-wide">Legend:</span>
        <span className="flex items-center gap-1.5"><span className="size-3 rounded-sm bg-rose-500/20" /> Expired</span>
        <span className="flex items-center gap-1.5"><span className="size-3 rounded-sm bg-rose-500/10" /> ≤ 5 days (alert window)</span>
        <span className="flex items-center gap-1.5"><span className="size-3 rounded-sm bg-amber-400/[0.14]" /> 6–14 days</span>
        <span className="flex items-center gap-1.5"><span className="size-3 rounded-sm bg-sky-400/[0.13]" /> 15–30 days</span>
        <span className="flex items-center gap-1.5"><span className="size-3 rounded-sm bg-emerald-500/[0.09]" /> Appointment booked</span>
        <span className="flex items-center gap-1.5"><span className="size-3 rounded-sm bg-teal-500/[0.14]" /> ID printed</span>
        <span className="flex items-center gap-1.5"><span className="size-3 rounded-sm bg-emerald-500/[0.16]" /> Emirates ID received</span>
        <span className="flex items-center gap-1.5"><span className="size-3 rounded-sm bg-muted/40" /> No expiry date</span>
        <span className="ml-auto hidden items-center gap-1.5 md:flex">
          <History size={11} /> Click a cell to edit · Enter moves down · Tab right · Ctrl+Z undoes any action · Ctrl+S save
        </span>
      </div>

      {/* ---- columns visibility popover — deliberately ABOVE the sticky
          sheet-tab bar so it never hides behind it while scrolling ---- */}
      <div className="flex items-center justify-between">
        <Popover>
          <PopoverTrigger asChild>
            <Button variant="ghost" size="sm" className="gap-1.5 text-muted-foreground">
              <Columns3 size={14} /> Columns ({cols.length}/{ICP_COLS.length})
            </Button>
          </PopoverTrigger>
          <PopoverContent align="start" className="w-56 p-2">
            <p className="px-2 pb-1.5 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Show columns</p>
            <div className="max-h-72 overflow-y-auto">
              {ICP_COLS.map((col) => (
                <label key={col.key as string} className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-xs hover:bg-muted/60">
                  <Checkbox
                    checked={!hidden.includes(col.key as string)}
                    disabled={col.locked}
                    onCheckedChange={() => toggleCol(col.key as string)}
                  />
                  <span className={col.locked ? 'text-muted-foreground' : ''}>{col.label}</span>
                </label>
              ))}
            </div>
          </PopoverContent>
        </Popover>
        <p className="text-[11px] text-muted-foreground">
          {rows.length} row{rows.length === 1 ? '' : 's'} · sorted by {sort ? cols.find((c) => c.key === sort.col)?.label ?? sort.col : 'expiry priority (PRD default)'}
        </p>
      </div>

      {/* ---- mandatory appointment dialog (status → Appointment Taken) ---- */}
      <Dialog open={!!booking} onOpenChange={(o) => { if (!o) setBooking(null); }}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <CalendarClock size={16} className="text-brand" /> Appointment date required
            </DialogTitle>
            <DialogDescription>
              {booking && (
                <>Booking an appointment for <span className="font-medium text-foreground">{booking.employee_name}</span> (UID {booking.unified_number || '—'}). Hourly reminders stop as soon as the appointment is saved.</>
              )}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1.5">
              <label className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground" htmlFor="icp-appt-date">Appointment date *</label>
              <Input id="icp-appt-date" type="date" className="h-10" value={bookingDate} onChange={(e) => setBookingDate(e.target.value)} />
            </div>
            <div className="flex gap-2">
              <Button variant="outline" size="sm" onClick={() => setBookingDate(todayYMD())}>Today</Button>
              <Button variant="outline" size="sm" onClick={() => {
                const d = new Date(); d.setDate(d.getDate() + 1);
                setBookingDate(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`);
              }}>Tomorrow</Button>
            </div>
          </div>
          <DialogFooter className="gap-2">
            <Button variant="outline" onClick={() => setBooking(null)} disabled={savingCell}>Cancel</Button>
            <Button className="gap-1.5" onClick={() => void bookAppointment()} disabled={savingCell || !bookingDate}>
              {savingCell ? <Loader2 size={14} className="animate-spin" /> : <CalendarClock size={14} />}
              Book Appointment
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ---- import dialog ---- */}
      <IcpImportDialog
        open={importMode !== null}
        initialMode={importMode ?? 'paste'}
        companies={companies ?? []}
        records={records ?? []}
        defaultCompanyId={allCompanies ? companies?.[0]?.id ?? '' : sheetId}
        onClose={() => setImportMode(null)}
      />

      {/* ---- manual add / edit dialog ---- */}
      <IcpRecordDialog
        open={manualTarget !== null}
        mode={manualTarget?.mode ?? 'create'}
        record={manualTarget?.record ?? null}
        companies={companies ?? []}
        branches={branches}
        employees={employees.filter((e) => e.status === 'active')}
        defaultCompanyId={allCompanies ? companies?.[0]?.id ?? '' : sheetId}
        onClose={() => setManualTarget(null)}
        onSaved={handleRecordSaved}
      />

      {/* ---- delete confirm ---- */}
      <AlertDialog open={!!deleteTarget} onOpenChange={(o) => { if (!o) setDeleteTarget(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete this tracking record?</AlertDialogTitle>
            <AlertDialogDescription>
              {deleteTarget && (
                <>
                  <span className="font-medium text-foreground">{deleteTarget.employee_name}</span>
                  {' '}will be removed from the {deleteTarget.company_name} sheet, together with its appointment and change history. This cannot be undone.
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
              Delete record
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {isDemoMode && (
        <p className="px-1 text-[11px] text-muted-foreground/70">
          Demo mode — data lives in this browser. Supabase deployments get the same engine server-side (hourly cron + RPCs in <code className="font-mono">supabase/migrations/20261218_icp_tracking.sql</code>).
        </p>
      )}

      {/* ---- company SHEET tabs: All Companies + one per company ----
          STICKY at the viewport bottom — the workbook's sheet-tab bar stays
          on screen at every scroll position, exactly like Excel. It is the
          page's LAST laid-out element so nothing ever hides beneath it. */}
      {(companies ?? []).length > 0 && (
        <div className="sticky bottom-0 z-30 -mx-1 border-t border-border/60 bg-background/95 px-1 pt-2 pb-1 shadow-[0_-8px_24px_-12px_rgba(0,0,0,0.4)] backdrop-blur-xl">
          <div className="flex items-center justify-between px-1 pb-1.5">
            <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Company sheets</p>
            <p className="text-[11px] text-muted-foreground">
              {(records ?? []).length} record{(records ?? []).length === 1 ? '' : 's'} across {(companies ?? []).length + 1} sheet{(companies ?? []).length === 1 ? '' : 's'}
            </p>
          </div>
          <div className="flex items-end gap-1 overflow-x-auto pb-1">
            <SheetTab
              active={allCompanies}
              label="All Companies"
              icon={<Layers size={13} />}
              count={(records ?? []).length}
              onClick={() => setSheetId(ALL_SHEET)}
              title="Consolidated editable view — every record stays on its own company sheet"
            />
            {(companies ?? []).map((c) => (
              <SheetTab
                key={c.id}
                active={sheetId === c.id}
                label={c.name}
                icon={<FileSpreadsheet size={13} />}
                count={countByCompany.get(c.id) ?? 0}
                onClick={() => setSheetId(c.id)}
                title={`Open the ${c.name} sheet`}
              />
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Small building blocks
// ---------------------------------------------------------------------------

function SheetTab({ active, label, icon, count, onClick, title }: {
  active: boolean; label: string; icon: React.ReactNode; count: number; onClick: () => void; title: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-current={active ? 'page' : undefined}
      title={title}
      className={cn(
        'flex shrink-0 items-center gap-1.5 rounded-t-lg border border-b-0 px-3.5 py-2 text-xs font-medium transition-colors',
        active
          ? 'border-t-2 border-t-brand border-x-brand/30 bg-card text-brand'
          : 'border-border/60 bg-muted/50 text-muted-foreground hover:bg-muted hover:text-foreground',
      )}
    >
      <span className={active ? 'text-brand' : 'opacity-60'}>{icon}</span>
      <span className="max-w-[13rem] truncate">{label}</span>
      <span className={cn('rounded px-1.5 py-0.5 text-[10px] font-bold tabular-nums', active ? 'bg-brand/15 text-brand' : 'bg-muted text-muted-foreground')}>
        {count}
      </span>
    </button>
  );
}

/** the inline cell editor — Enter commits & moves down, Tab right, Escape cancels */
function CellEditor({ col, value, saving, onCommit, onCancel }: {
  col: IcpCol;
  value: string;
  saving: boolean;
  onCommit: (raw: string, move?: [number, number]) => void;
  onCancel: () => void;
}) {
  const ref = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  return (
    <input
      ref={ref}
      type={col.edit === 'date' ? 'date' : col.edit === 'number' ? 'number' : 'text'}
      defaultValue={value}
      disabled={saving}
      dir={col.key === 'arabic_name' ? 'rtl' : undefined}
      onBlur={(e) => onCommit(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') { e.preventDefault(); onCommit((e.target as HTMLInputElement).value, [1, 0]); }
        else if (e.key === 'Tab') { e.preventDefault(); onCommit((e.target as HTMLInputElement).value, [0, e.shiftKey ? -1 : 1]); }
        else if (e.key === 'Escape') { e.preventDefault(); onCancel(); }
      }}
      className={cn(
        'h-7 w-full rounded-sm border border-brand/50 bg-background px-1.5 text-xs shadow-inner outline-none',
        col.key === 'unified_number' && 'font-mono',
      )}
    />
  );
}
