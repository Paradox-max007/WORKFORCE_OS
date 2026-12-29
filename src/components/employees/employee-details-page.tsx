'use client';

// ============================================================================
// PULSE Workforce OS — Employee Details (dedicated page)
// ----------------------------------------------------------------------------
// Replaces the old employee details modal with a full page: profile header,
// Personal / Professional / Documents / Record sections, a monthly Track Record
// timesheet calendar, and a WhatsApp share flow that exports the track record
// (lifetime or chosen months) as a multi-page A4 PDF via html2canvas-pro.
// ============================================================================

import { AnimatePresence, motion } from 'framer-motion';
import {
  ArrowLeft, BadgeCheck, Banknote, Bell, Briefcase, CalendarCheck, ChevronLeft,
  ChevronRight, Clock3, CreditCard, Crown, Eye, FileDown, FileSignature, FileText,
  Gem, HardHat, HeartPulse, Loader2, MapPin, IdCard, MessageCircle, Pencil, Plane, Plus, Printer, RotateCcw, ShieldCheck, Stamp, Tent,
  Trash2, TriangleAlert, UserRound, X, type LucideIcon,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { toast } from 'sonner';
import {
  AnimatedCounter, BranchBadge, EmptyState, EmployeeStatusBadge, RatingStars, SectionTitle,
  SiteBadge, SkeletonRows,
} from '@/components/shared/primitives';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';
import { EmployeeDocViewer } from '@/components/employees/employee-doc-viewer';
import { dataApi } from '@/lib/data';
import {
  EMPLOYEE_DOC_KINDS, downloadEmployeeDoc, employeeDocUrl, listEmployeeDocs,
  type EmployeeDoc, type EmployeeDocKind,
} from '@/lib/files/employee-docs';
import { extractMedicalFitness } from '@/lib/files/medical-fitness';
import { fmtDate, fmtDateTime, fmtSar, fmtTimeAgo, initials } from '@/lib/format';
import { downloadEmployeeCv } from '@/lib/pdf';
import { exportTrackRecordPdf, trackRecordFilename } from '@/lib/pdf-trackrecord';
import {
  cancellationPaperUrl, getCancellationPaper, type CancellationPaper,
} from '@/lib/files/cancellation-paper';
import { getEmployeeSiteForDate, type SiteTimelineInput } from '@/lib/site-timeline';
import { cn } from '@/lib/utils';
import type {
  Attendance, CancellationRequestVM, CardType, DocumentStatus, EmployeeStatus, EmployeeVM,
  FineVM, PaymentType, SalaryEligibility, SiteTransfer, SiteWithCount, WarningVM,
} from '@/lib/types';
import { useAppStore } from '@/store/app-store';
import { useAuthStore } from '@/store/auth-store';
import { useSettingsStore } from '@/store/settings-store';
import { useRealtimeVersion } from '@/store/realtime';

// ---------------------------------------------------------------------------
// Month / range helpers (same patterns as the attendance module)
// ---------------------------------------------------------------------------
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'];
const MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const EASE: [number, number, number, number] = [0.22, 1, 0.36, 1];

const pad = (n: number): string => String(n).padStart(2, '0');
const ymd = (y: number, m: number, d: number): string => `${y}-${pad(m)}-${pad(d)}`;
const todayYMD = (): string => {
  const t = new Date();
  return ymd(t.getFullYear(), t.getMonth() + 1, t.getDate());
};
const isSunday = (date: string): boolean => new Date(`${date}T00:00:00`).getDay() === 0;
const daysInMonth = (y: number, m: number): number => new Date(y, m, 0).getDate();

interface MonthPoint { y: number; m: number }
const monthKeyOf = (p: MonthPoint): string => `${p.y}-${pad(p.m)}`;
const monthIndexOf = (p: MonthPoint): number => p.y * 12 + (p.m - 1);
const monthFromIndex = (i: number): MonthPoint => ({ y: Math.floor(i / 12), m: (i % 12) + 1 });
const monthOf = (iso: string): MonthPoint => {
  const d = iso.length === 10 ? new Date(`${iso}T00:00:00`) : new Date(iso);
  return { y: d.getFullYear(), m: d.getMonth() + 1 };
};
const currentMonthPoint = (): MonthPoint => {
  const t = new Date();
  return { y: t.getFullYear(), m: t.getMonth() + 1 };
};
const monthLabel = (p: MonthPoint): string => `${MONTH_NAMES[p.m - 1]} ${p.y}`;
const selectableYears = (): number[] => {
  const y = currentMonthPoint().y;
  return [y - 2, y - 1, y];
};
const fmtHours = (n: number): string => (Number.isInteger(n) ? String(n) : n.toFixed(1));
/** Decimal places to render a lifetime-hours figure with (0 / 1 / 2 — no trailing zeros). */
const hoursDecimalsFor = (n: number): 0 | 1 | 2 => {
  if (Number.isInteger(n)) return 0;
  return Math.round(n * 10) / 10 === n ? 1 : 2;
};

const STATUS_LABEL: Record<EmployeeStatus, string> = {
  active: 'Active',
  on_leave: 'On Leave',
  pending_deletion: 'Pending Deletion',
  cancelled: 'Cancelled',
  deleted: 'Deleted',
};

const SALARY_ROLE_LABELS: Record<string, string> = {
  standard: 'Standard',
  team_leader: 'Team Leader',
  supervisor: 'Supervisor',
};

/** "1, 2, 3, 5" → [1, 2, 3, 5] (validated, deduped, sorted) */
const parseMonthsInput = (raw: string): number[] => {
  const tokens = raw.split(/[,\s]+/).map((t) => t.trim()).filter(Boolean);
  const nums = tokens.map(Number).filter((n) => Number.isInteger(n) && n >= 1 && n <= 12);
  return [...new Set(nums)].sort((a, b) => a - b);
};

const invalidMonthTokens = (raw: string): string[] => {
  const tokens = raw.split(/[,\s]+/).map((t) => t.trim()).filter(Boolean);
  return tokens.filter((t) => {
    const n = Number(t);
    return !Number.isInteger(n) || n < 1 || n > 12;
  });
};

/** Track-record site filter value: the combined OVERALL view — every site of
 *  the month merged into one sheet (the default). */
const TR_SITE_ALL = '__all__';
/** Track-record site filter value: days the employee spent idle/unassigned. */
const TR_SITE_IDLE = '__idle__';

const totalsFor = (records: Attendance[]): { hours: number; absents: number } => {
  let hours = 0;
  let absents = 0;
  records.forEach((r) => {
    if (r.status === 'present' && r.hours != null) hours += r.hours;
    else if (r.status === 'absent') absents += 1;
  });
  return { hours: Math.round(hours * 100) / 100, absents };
};

const describeMonths = (points: MonthPoint[]): string => {
  if (points.length === 0) return '';
  if (points.length === 1) return monthLabel(points[0]);
  const sorted = [...points].sort((a, b) => monthIndexOf(a) - monthIndexOf(b));
  if (sorted.every((p) => p.y === sorted[0].y)) {
    return `${sorted.map((p) => MONTH_SHORT[p.m - 1]).join(', ')} ${sorted[0].y}`;
  }
  return `${monthLabel(sorted[0])} – ${monthLabel(sorted[sorted.length - 1])}`;
};

/** Lifetime range: first working month = join month, or the earliest month that
 *  has marked attendance (whichever is earlier — probed with a bounded look-back
 *  that never precedes the employee record). Last working month = the current
 *  month, or the updated_at month for deleted / pending-deletion / cancelled
 *  employees (cancelled = the month their cancellation was approved). */
async function computeLifetimeRange(emp: EmployeeVM): Promise<{ first: MonthPoint; last: MonthPoint }> {
  const current = currentMonthPoint();
  let last = current;
  if ((emp.status === 'deleted' || emp.status === 'pending_deletion' || emp.status === 'cancelled') && emp.updated_at) {
    const lu = monthOf(emp.updated_at);
    if (monthIndexOf(lu) < monthIndexOf(current)) last = lu;
  }
  const created = monthOf(emp.created_at);
  let first = emp.join_date ? monthOf(emp.join_date) : created;
  const floor = Math.max(monthIndexOf(created), monthIndexOf(first) - 6);
  for (let i = monthIndexOf(first) - 1; i >= floor; i--) {
    try {
      const rows = await dataApi.getMonthAttendance(monthKeyOf(monthFromIndex(i)));
      const hasMarks = rows.some((r) => r.employee_id === emp.id && r.status !== 'not_marked');
      if (!hasMarks) break;
      first = monthFromIndex(i);
    } catch {
      break;
    }
  }
  if (monthIndexOf(first) > monthIndexOf(last)) first = last;
  return { first, last };
}

const enumerateMonths = (first: MonthPoint, last: MonthPoint): MonthPoint[] => {
  const out: MonthPoint[] = [];
  for (let i = monthIndexOf(first); i <= monthIndexOf(last); i++) out.push(monthFromIndex(i));
  return out;
};

// ---------------------------------------------------------------------------
// Shared display pieces
// ---------------------------------------------------------------------------
function InfoRow({ label, value, mono = false }: { label: string; value: ReactNode; mono?: boolean }) {
  const text = typeof value === 'string' ? value : undefined;
  return (
    <div className="min-w-0">
      <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">{label}</p>
      <p className={cn('mt-0.5 truncate text-sm font-medium', mono && 'font-mono text-xs')} title={text}>
        {value ?? '—'}
      </p>
    </div>
  );
}

function DocStatusPill({ status }: { status: DocumentStatus | null }) {
  if (!status) return <span className="text-sm font-medium text-muted-foreground">—</span>;
  const map: Record<DocumentStatus, string> = {
    Valid: 'border-emerald-500/25 bg-emerald-500/10 text-emerald-500',
    Expired: 'border-rose-500/25 bg-rose-500/10 text-rose-500',
    'N/A': 'border-zinc-500/25 bg-zinc-500/10 text-zinc-400',
  };
  return (
    <span className={cn('inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium', map[status])}>
      {status}
    </span>
  );
}

function InfoCard({ index, icon, title, sub, children }: {
  index: number; icon: ReactNode; title: string; sub?: string; children: ReactNode;
}) {
  return (
    <motion.section
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.35, delay: 0.08 + index * 0.06, ease: EASE }}
      className="card-glow rounded-xl border bg-card p-5"
    >
      <SectionTitle icon={icon} title={title} sub={sub} />
      <div className="mt-4 grid gap-x-4 gap-y-4 sm:grid-cols-2">{children}</div>
    </motion.section>
  );
}

// ---------------------------------------------------------------------------
// Attached documents — the encrypted passport / visa / Emirates ID / contract
// / work permit / medical fitness files uploaded on the Add/Edit form.
// Preview opens the decrypted file in the in-app viewer; Print decrypts and
// sends it straight to the printer. The Medical Fitness slot also shows the
// dates read from the certificate: its issuance date defines the OFFICIAL
// joining date (issue + 1 day), the anchor of the 6-month salary increment.
// ---------------------------------------------------------------------------
const ATTACHED_DOC_META: Record<EmployeeDocKind, { icon: LucideIcon; cls: string }> = {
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

function AttachedDocsCard({ docs, busyKind, onOpen, onPrint, index, singleColumn, medicalFitness, medicalFitnessReading }: {
  docs: EmployeeDoc[] | null;
  busyKind: string | null;
  onOpen: (doc: EmployeeDoc) => void;
  onPrint: (doc: EmployeeDoc) => void;
  index: number;
  /** true when the card shares a row with the Cancellation Record card
   *  (cancelled employees) — the slots stack in one column instead of the
   *  two-per-row full-width strip */
  singleColumn?: boolean;
  /** issuance + official joining dates read from the stored medical fitness
   *  certificate (issue + 1 day — drives the 6-month salary increment) */
  medicalFitness?: { issuedDate: string; joinDate: string } | null;
  /** true while the stored certificate is being decrypted & read */
  medicalFitnessReading?: boolean;
}) {
  return (
    <InfoCard
      index={index}
      icon={<FileText size={16} />}
      title="Attached Documents"
      sub="Passport / visa / Emirates ID / contract / work permit / medical fitness — stored encrypted (AES-256)"
    >
      {/* two document slots per row on the full-width strip so all of them
          stay visible at a glance; a single column when the card sits beside
          the Cancellation Record (cancelled employees) */}
      <div className={cn('grid gap-2.5 sm:col-span-2', singleColumn ? 'grid-cols-1' : 'sm:grid-cols-2')}>
        {docs === null ? (
          <p className={cn('flex items-center gap-2 text-sm text-muted-foreground', !singleColumn && 'sm:col-span-2')}>
            <Loader2 size={14} className="animate-spin" /> Loading documents…
          </p>
        ) : (
          EMPLOYEE_DOC_KINDS.map(({ kind, label }) => {
            const doc = docs.find((d) => d.kind === kind);
            const meta = ATTACHED_DOC_META[kind];
            const Icon = meta.icon;
            const busy = busyKind === kind;
            return (
              <div
                key={kind}
                className={cn(
                  'flex flex-wrap items-center gap-2.5 rounded-xl border p-3',
                  doc ? 'border-border bg-background/40' : 'border-dashed border-border/70 bg-transparent',
                )}
              >
                <div className={cn('flex size-9 shrink-0 items-center justify-center rounded-lg', meta.cls)}>
                  {busy ? <Loader2 size={16} className="animate-spin" /> : <Icon size={16} />}
                </div>
                <div className="min-w-0 flex-1">
                  <p className="text-[13px] font-semibold">{label}</p>
                  <p className="truncate text-[11px] text-muted-foreground">
                    {doc
                      ? `${doc.name} · ${fmtDocSize(doc.size)}${doc.updatedAt ? ` · uploaded ${doc.updatedAt.slice(0, 10)}` : ''} · encrypted`
                      : 'Not uploaded'}
                  </p>
                  {/* Medical Fitness — the dates read from the certificate:
                      issuance defines the official joining date (issue + 1
                      day), the anchor of the 6-month salary increment */}
                  {kind === 'medical_fitness' && doc && (medicalFitnessReading ? (
                    <p className="mt-1 flex items-center gap-1.5 text-[11px] text-muted-foreground">
                      <Loader2 size={10} className="animate-spin" aria-hidden="true" /> Reading certificate dates…
                    </p>
                  ) : medicalFitness ? (
                    <p className="mt-1 text-[11px] leading-tight text-muted-foreground">
                      Issued <span className="font-semibold text-rose-500">{fmtDate(medicalFitness.issuedDate)}</span>
                      {' '}· official joining <span className="font-semibold text-rose-500">{fmtDate(medicalFitness.joinDate)}</span> (issue + 1 day)
                    </p>
                  ) : null)}
                </div>
                {doc && (
                  <div className="flex shrink-0 gap-1.5">
                    <Button
                      variant="outline" size="sm" className="h-8 gap-1.5"
                      onClick={() => onOpen(doc)}
                      disabled={busy}
                      aria-label={`Preview ${label}`}
                    >
                      <Eye size={13} /> Preview
                    </Button>
                    <Button
                      variant="outline" size="sm" className="h-8 gap-1.5"
                      onClick={() => onPrint(doc)}
                      disabled={busy}
                      aria-label={`Print ${label}`}
                    >
                      <Printer size={13} /> Print
                    </Button>
                  </div>
                )}
              </div>
            );
          })
        )}
        {/* NB: no col-span in single-column mode — a spanning item would
            force an implicit second column into the one-column grid */}
        <p className={cn('text-[11px] leading-tight text-muted-foreground', !singleColumn && 'sm:col-span-2')}>
          To upload, replace or delete a document use the <Pencil size={11} className="inline" aria-hidden /> Edit button
          at the top of this profile — changes are saved with the employee.
        </p>
      </div>
    </InfoCard>
  );
}

// ---------------------------------------------------------------------------
// Cancellation Record — the latest APPROVED cancellation request of a
// CANCELLED employee plus its signed paper (attached after approval on the
// Cancellation Requests page). Rendered BESIDE the Attached Documents card;
// view / download decrypts in memory only.
// ---------------------------------------------------------------------------
function CancellationRecordCard({ emp, record, isSuperAdmin, onOpenPaper, onDownloadPaper, index }: {
  emp: EmployeeVM;
  record: { req: CancellationRequestVM; paper: CancellationPaper | null };
  isSuperAdmin: boolean;
  onOpenPaper: () => void;
  onDownloadPaper: () => void;
  index: number;
}) {
  return (
    <InfoCard
      index={index}
      icon={<FileSignature size={16} />}
      title="Cancellation Record"
      sub="Approved cancellation & signed paper"
    >
      <InfoRow label="Reason" value={record.req.reason ?? '—'} />
      <InfoRow label="Requested By" value={record.req.requested_by_name ?? '—'} />
      <InfoRow label="Approved By" value={record.req.reviewed_by_name ?? '—'} />
      <InfoRow label="Cancelled On" value={fmtDate(record.req.reviewed_at ?? record.req.created_at)} />
      <div className="rounded-xl border bg-background/40 p-3.5 sm:col-span-2">
        {record.paper ? (
          <div className="flex flex-wrap items-center gap-3">
            <div className="flex min-w-0 flex-1 items-center gap-2.5">
              <div className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-rose-500/10 text-rose-500">
                <FileSignature size={16} aria-hidden="true" />
              </div>
              <div className="min-w-0">
                <p className="truncate text-sm font-medium">
                  Cancellation Paper ({record.paper.ext.toUpperCase()})
                </p>
                <p className="text-[11px] text-muted-foreground">
                  {fmtDocSize(record.paper.size) || 'encrypted'}
                  {record.paper.updatedAt ? ` · uploaded ${record.paper.updatedAt.slice(0, 10)}` : ''}
                  {' '}· encrypted
                </p>
              </div>
            </div>
            <div className="flex shrink-0 gap-2">
              <Button
                variant="outline" size="sm"
                onClick={onOpenPaper}
                aria-label={`View ${emp.full_name}'s cancellation paper`}
              >
                <Eye size={14} /> View
              </Button>
              <Button
                variant="outline" size="sm"
                onClick={onDownloadPaper}
                aria-label={`Download ${emp.full_name}'s cancellation paper`}
              >
                <FileDown size={14} /> Download
              </Button>
            </div>
          </div>
        ) : (
          <p className="text-sm italic text-muted-foreground">
            No cancellation paper attached yet
            {isSuperAdmin ? ' — attach it from the Cancellation Requests page.' : '.'}
          </p>
        )}
      </div>
    </InfoCard>
  );
}

// ---------------------------------------------------------------------------
// Notices & Fines — the second half of the split personal-information row.
// The employee's warnings + fines as a carousel (multiple entries → prev/next
// + dots); every slide hyperlinks to the matching tab of the Notifications Hub.
// ---------------------------------------------------------------------------
type NoticeItem =
  | ({ kind: 'warning' } & WarningVM)
  | ({ kind: 'fine' } & FineVM);

function NoticesCard({ notices, onOpen, index }: {
  notices: NoticeItem[] | null;
  onOpen: (kind: 'warning' | 'fine') => void;
  index: number;
}) {
  const [idx, setIdx] = useState(0);
  // clamp when the list shrinks (employee switched / notice removed)
  const safeIdx = notices ? Math.min(idx, Math.max(0, notices.length - 1)) : 0;
  const item = notices?.[safeIdx];

  return (
    <motion.section
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.35, delay: 0.08 + index * 0.06, ease: EASE }}
      className="card-glow rounded-xl border bg-card p-5"
    >
      <SectionTitle
        icon={<Bell size={16} />}
        title="Notices & Fines"
        sub={notices && notices.length > 1
          ? `${notices.length} entries — newest first, click one to open it in the Notifications Hub`
          : 'Warnings & fines issued to this employee — click to open it in the Notifications Hub'}
      />
      <div className="mt-4">
        {notices === null ? (
          <div className="space-y-2">
            <Skeleton className="h-24 rounded-xl" />
          </div>
        ) : !item ? (
          <div className="flex items-center gap-2.5 rounded-xl border border-dashed px-4 py-6 text-sm text-muted-foreground">
            <BadgeCheck size={17} className="shrink-0 text-emerald-500" />
            <span>No warnings or fines — clean record.</span>
          </div>
        ) : (
          <div className="space-y-3">
            <AnimatePresence mode="wait" initial={false}>
              <motion.button
                key={item.id}
                type="button"
                initial={{ opacity: 0, x: 18 }}
                animate={{ opacity: 1, x: 0 }}
                exit={{ opacity: 0, x: -18 }}
                transition={{ duration: 0.18, ease: EASE }}
                onClick={() => onOpen(item.kind)}
                className="block w-full rounded-xl border p-4 text-left transition-colors hover:border-brand/40 hover:bg-brand/[0.03]"
                title={`Open this ${item.kind} in the Notifications Hub`}
              >
                <div className="flex items-center justify-between gap-2">
                  {item.kind === 'warning' ? (
                    <span className="inline-flex items-center gap-1 rounded-full border border-amber-500/25 bg-amber-500/10 px-2 py-0.5 text-[11px] font-semibold text-amber-500">
                      <TriangleAlert size={11} /> Warning
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1 rounded-full border border-rose-500/25 bg-rose-500/10 px-2 py-0.5 text-[11px] font-semibold text-rose-500">
                      <Banknote size={11} /> Fine · {fmtSar(item.amount)}
                    </span>
                  )}
                  <span className="shrink-0 font-mono text-[11px] text-muted-foreground" title={fmtDateTime(item.created_at)}>
                    {fmtTimeAgo(item.created_at)}
                  </span>
                </div>
                <p className="mt-2 line-clamp-3 text-sm leading-relaxed">{item.reason}</p>
                <p className="mt-2 text-[11px] font-medium text-brand">
                  View in Notifications →
                </p>
              </motion.button>
            </AnimatePresence>
            {notices.length > 1 && (
              <div className="flex items-center justify-center gap-2">
                <Button
                  variant="outline" size="icon" className="size-7"
                  onClick={() => setIdx((safeIdx - 1 + notices.length) % notices.length)}
                  aria-label="Previous notice"
                >
                  <ChevronLeft size={14} />
                </Button>
                <div className="flex items-center gap-1.5">
                  {notices.map((n, i) => (
                    <button
                      key={n.id}
                      type="button"
                      onClick={() => setIdx(i)}
                      aria-label={`Show notice ${i + 1} of ${notices.length}`}
                      className={cn(
                        'size-1.5 rounded-full transition-colors',
                        i === safeIdx ? 'bg-brand' : 'bg-muted-foreground/30 hover:bg-muted-foreground/60',
                      )}
                    />
                  ))}
                </div>
                <Button
                  variant="outline" size="icon" className="size-7"
                  onClick={() => setIdx((safeIdx + 1) % notices.length)}
                  aria-label="Next notice"
                >
                  <ChevronRight size={14} />
                </Button>
                <span className="ml-1 text-[11px] tabular-nums text-muted-foreground">
                  {safeIdx + 1} / {notices.length}
                </span>
              </div>
            )}
          </div>
        )}
      </div>
    </motion.section>
  );
}

/**
 * Calendar-style month timesheet. Two variants:
 *  - themed (default): app tokens, used on the Track Record page section.
 *  - print: explicit white/black classes so the captured PDF looks the same in
 *    light & dark themes (html2canvas-pro captures the real computed colors).
 * Site-aware (themed only): pass `siteByDate` to tag each recorded day with the
 * site it belonged to (multi-site months), and `activeDates` to fade out the
 * days of the OTHER sites while a single site is selected.
 */
function MonthGrid({ year, month, records, print = false, siteByDate, activeDates }: {
  year: number; month: number; records: Attendance[]; print?: boolean;
  /** date → site name: shows a tiny site tag on recorded days */
  siteByDate?: Map<string, string | null>;
  /** site-filter mode: days OUTSIDE the set fade out; null = every day active */
  activeDates?: Set<string> | null;
}) {
  const today = todayYMD();
  const lead = new Date(year, month - 1, 1).getDay();
  const days = daysInMonth(year, month);
  const byDate = useMemo(() => {
    const m = new Map<string, Attendance>();
    records.forEach((r) => m.set(r.date, r));
    return m;
  }, [records]);

  return (
    <div className={cn('grid grid-cols-7', print ? 'gap-1' : 'gap-1.5')}>
      {WEEKDAYS.map((w) => (
        <div
          key={w}
          className={cn(
            'pb-1 text-center text-[11px] font-semibold uppercase tracking-wide',
            print
              ? (w === 'Sun' ? 'text-rose-600' : 'text-zinc-500')
              : (w === 'Sun' ? 'text-rose-500' : 'text-muted-foreground'),
          )}
        >
          {w}
        </div>
      ))}
      {Array.from({ length: lead }).map((_, i) => <div key={`lead-${i}`} />)}
      {Array.from({ length: days }).map((_, idx) => {
        const d = idx + 1;
        const date = ymd(year, month, d);
        const rec = byDate.get(date);
        const future = date > today;
        const sun = isSunday(date);
        // site context (themed multi-site view): a tag under the value, and
        // days of other sites fade out while a single site is selected
        const siteTag = siteByDate ? (siteByDate.get(date) || 'No Site') : null;
        const inactive = activeDates ? !activeDates.has(date) : false;
        const absent = rec?.status === 'absent';
        const hasHours = rec?.status === 'present' && rec.hours != null;
        const marker = rec?.status === 'present' && rec.hours == null ? rec.note ?? null : null;
        return (
          <div
            key={d}
            role="img"
            aria-label={`${date}${sun ? ', Sunday' : ''}${siteTag && !inactive ? `, at ${siteTag}` : ''}${future ? ', upcoming' : absent ? ', absent' : hasHours ? `, ${rec?.hours} hours worked` : marker ? `, marked ${marker}` : ', not marked'}${inactive ? ', other site' : ''}`}
            className={cn(
              'relative flex min-h-16 flex-col items-center justify-center rounded-lg border text-sm',
              print ? 'border-zinc-300 bg-white text-zinc-900' : 'border-border/60 bg-background/60',
              sun && (print ? 'border-rose-200 bg-rose-50' : 'border-rose-500/20 bg-rose-500/[0.04]'),
              future && 'opacity-40',
              inactive && 'opacity-30',
              date === today && (print ? 'ring-2 ring-zinc-500' : 'ring-2 ring-brand/50'),
              siteByDate && !print && 'pb-3.5',
            )}
          >
            <span className={cn('absolute left-1.5 top-1 text-[10px]', print ? 'text-zinc-500' : 'text-muted-foreground')}>
              {d}
            </span>
            {inactive ? (
              <span className="text-xs text-muted-foreground/50">—</span>
            ) : absent ? (
              <span className={cn('text-lg font-bold', print ? 'text-rose-600' : 'text-rose-500')}>A</span>
            ) : hasHours ? (
              <span className={cn('text-base font-semibold tabular-nums', print ? 'text-emerald-700' : 'text-emerald-500')}>
                {rec?.hours}h
              </span>
            ) : marker ? (
              <span className={cn('max-w-full truncate px-1 text-[11px] font-semibold', print ? 'text-violet-700' : 'text-brand')} title={marker}>
                {marker}
              </span>
            ) : (
              <span className={cn('text-xs', print ? 'text-zinc-400' : 'text-muted-foreground/50')}>—</span>
            )}
            {siteTag && rec && !inactive && (
              <span
                title={siteTag}
                className={cn(
                  'absolute bottom-0.5 left-0 right-0 truncate px-1 text-center text-[9px] font-medium',
                  print ? 'text-zinc-500' : 'text-muted-foreground/70',
                )}
              >
                {siteTag}
              </span>
            )}
          </div>
        );
      })}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Print preview blocks (explicit light colors — captured by html2canvas-pro)
// ---------------------------------------------------------------------------
function PrintHeaderBlock({ emp, points }: { emp: EmployeeVM; points: MonthPoint[] }) {
  return (
    <header className="rounded-lg border-2 border-zinc-300 bg-white p-4">
      <div className="flex items-center gap-3">
        <div className="h-10 w-1.5 shrink-0 rounded-full bg-violet-600" aria-hidden="true" />
        <div className="min-w-0">
          <p className="text-[10px] font-bold uppercase tracking-[0.18em] text-zinc-500">
            Pulse Workforce OS — Employee Track Record
          </p>
          <h2 className="truncate text-xl font-bold leading-tight text-zinc-900">{emp.full_name}</h2>
          <p className="truncate text-xs font-medium text-zinc-600">
            <span className="font-mono">{emp.employee_code}</span>
            {' · '}{emp.position ?? 'Team Member'}{' · '}{emp.company_name ?? '—'}
          </p>
        </div>
      </div>
      <div className="mt-3 grid grid-cols-2 gap-x-6 gap-y-1 border-t border-zinc-200 pt-2 text-[11px] leading-relaxed text-zinc-800 sm:grid-cols-3">
        <p><span className="font-semibold text-zinc-500">Branch:</span> {emp.branch_name ?? '—'}</p>
        <p><span className="font-semibold text-zinc-500">Site:</span> {emp.site_name ?? 'No Site Assigned'}</p>
        <p><span className="font-semibold text-zinc-500">Camp:</span> {emp.camp_name ?? '—'}{emp.camp_name ? ` (Block ${emp.camp_block ?? '—'}, Room ${emp.camp_room ?? '—'})` : ''}</p>
        <p><span className="font-semibold text-zinc-500">Nationality:</span> {emp.nationality ?? '—'}</p>
        <p><span className="font-semibold text-zinc-500">Rating:</span> {emp.rating.toFixed(1)} / 5.0</p>
        <p><span className="font-semibold text-zinc-500">Status:</span> {STATUS_LABEL[emp.status]}</p>
        <p><span className="font-semibold text-zinc-500">Generated:</span> {fmtDate(todayYMD())}</p>
      </div>
      {points.length > 0 && (
        <p className="mt-2 border-t border-zinc-200 pt-2 text-[11px] text-zinc-700">
          <span className="font-semibold text-zinc-500">Period:</span> {describeMonths(points)}
          {' — '}{points.length} month{points.length !== 1 ? 's' : ''}
        </p>
      )}
    </header>
  );
}

function PrintMonthCard({ emp, preview }: { emp: EmployeeVM; preview: MonthPreview }) {
  const totals = totalsFor(preview.records);
  return (
    <section className="break-inside-avoid rounded-lg border-2 border-zinc-300 bg-white p-4">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 border-b border-zinc-300 pb-2">
        <h3 className="text-sm font-bold tracking-wide text-zinc-900">
          {MONTH_NAMES[preview.point.m - 1].toUpperCase()} {preview.point.y}
          {' — '}{(emp.site_name ?? 'No Site Assigned').toUpperCase()}
        </h3>
        <span className="text-[10px] font-medium uppercase tracking-wide text-zinc-500">
          {emp.full_name} · {emp.employee_code}
        </span>
      </div>
      <div className="mt-3">
        <MonthGrid year={preview.point.y} month={preview.point.m} records={preview.records} print />
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-3 border-t border-zinc-200 pt-3">
        <span className="rounded-md border-2 border-emerald-700 bg-emerald-50 px-3 py-1.5 text-xs font-bold text-emerald-900">
          TOTAL HOURS: {fmtHours(totals.hours)}
        </span>
        <span className="rounded-md border-2 border-rose-700 bg-rose-50 px-3 py-1.5 text-xs font-bold text-rose-900">
          TOTAL ABSENT: {totals.absents}
        </span>
      </div>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Share via WhatsApp dialog (options → preview → PDF export)
// ---------------------------------------------------------------------------
interface MonthPreview { point: MonthPoint; records: Attendance[] }

function ShareDialogContent({ emp, onPreviewChange }: {
  emp: EmployeeVM;
  onPreviewChange: (hasPreview: boolean) => void;
}) {
  const [includeTrackRecord, setIncludeTrackRecord] = useState(true);
  const [shareMode, setShareMode] = useState<'lifetime' | 'specific'>('lifetime');
  const [specificYear, setSpecificYear] = useState(currentMonthPoint().y);
  const [monthsInput, setMonthsInput] = useState('');
  const [lifetimeRange, setLifetimeRange] = useState<{ first: MonthPoint; last: MonthPoint } | null>(null);
  const [previewMonths, setPreviewMonths] = useState<MonthPreview[] | null>(null);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [simpleBusy, setSimpleBusy] = useState(false);
  const [pdfBusy, setPdfBusy] = useState(false);
  const [waBusy, setWaBusy] = useState(false);
  const previewRef = useRef<HTMLDivElement>(null);
  const employeeId = emp.id;

  const parsedMonths = useMemo(() => parseMonthsInput(monthsInput), [monthsInput]);
  const invalidTokens = useMemo(() => invalidMonthTokens(monthsInput), [monthsInput]);
  const lifetimeCount = useMemo(() => (
    lifetimeRange ? monthIndexOf(lifetimeRange.last) - monthIndexOf(lifetimeRange.first) + 1 : 0
  ), [lifetimeRange]);

  // Live "first working month → last working month" helper text.
  useEffect(() => {
    if (!includeTrackRecord || shareMode !== 'lifetime') return;
    let cancelled = false;
    (async () => {
      const range = await computeLifetimeRange(emp);
      if (!cancelled) setLifetimeRange(range);
    })();
    return () => { cancelled = true; };
    // Deps are stable on purpose: the emp object identity changes on every realtime
    // refetch, but only the employee id matters here (join_date/updated_at are fixed
    // within a dialog session).
  }, [employeeId, includeTrackRecord, shareMode]);

  const buildPreview = async () => {
    let points: MonthPoint[];
    if (shareMode === 'specific') {
      if (parsedMonths.length === 0) {
        toast.error('No months selected', { description: 'Enter at least one month number (1–12), e.g. 1, 2, 3.' });
        return;
      }
      points = parsedMonths.map((m) => ({ y: specificYear, m }));
    } else {
      const range = lifetimeRange ?? await computeLifetimeRange(emp);
      points = enumerateMonths(range.first, range.last);
    }
    setPreviewBusy(true);
    try {
      const results = await Promise.all(
        points.map((p) => dataApi.getMonthAttendance(monthKeyOf(p)).catch(() => [] as Attendance[])),
      );
      const previews: MonthPreview[] = points.map((p, i) => ({
        point: p,
        records: results[i].filter((r) => r.employee_id === employeeId),
      }));
      setPreviewMonths(previews);
      onPreviewChange(true);
      toast.success(`Preview ready — ${previews.length} month${previews.length !== 1 ? 's' : ''}`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to build the preview');
    } finally {
      setPreviewBusy(false);
    }
  };

  /** Old simple flow: CV PDF + wa.me, no track record. */
  const simpleShare = () => {
    setSimpleBusy(true);
    try {
      downloadEmployeeCv(emp);
      const branchPart = emp.branch_name ? ` — ${emp.branch_name} Branch` : '';
      window.open(`https://wa.me/?text=${encodeURIComponent(`CV for ${emp.full_name} (${emp.employee_code})${branchPart} — PDF attached.`)}`, '_blank');
      toast.success('CV downloaded — WhatsApp opened');
    } finally {
      setSimpleBusy(false);
    }
  };

  const exportPreview = async (): Promise<boolean> => {
    const el = previewRef.current;
    if (!el) {
      toast.error('The preview is not ready yet');
      return false;
    }
    try {
      await exportTrackRecordPdf(el, trackRecordFilename(emp));
      return true;
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'PDF export failed');
      return false;
    }
  };

  const downloadPreview = async () => {
    setPdfBusy(true);
    const ok = await exportPreview();
    if (ok) toast.success('Track record PDF downloaded');
    setPdfBusy(false);
  };

  const sharePreview = async () => {
    setWaBusy(true);
    const summary = previewMonths ? describeMonths(previewMonths.map((p) => p.point)) : '';
    const branchPart = emp.branch_name ? ` — ${emp.branch_name} Branch` : '';
    const waUrl = `https://wa.me/?text=${encodeURIComponent(`Track record for ${emp.full_name} (${emp.employee_code})${branchPart} — ${summary}. PDF attached.`)}`;
    // opened synchronously inside the click so popup blockers allow it
    const win = window.open('', '_blank');
    const ok = await exportPreview();
    if (ok) {
      if (win) win.location.href = waUrl;
      else window.open(waUrl, '_blank');
      toast.success('Track record PDF downloaded — WhatsApp opened');
    } else if (win) {
      win.close();
    }
    setWaBusy(false);
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle className="flex items-center gap-2">
          <MessageCircle size={16} className="text-emerald-500" aria-hidden="true" />
          {previewMonths ? 'Track Record Preview' : 'Share via WhatsApp'}
        </DialogTitle>
        <DialogDescription>
          {previewMonths
            ? `${emp.full_name} — ${previewMonths.length} month${previewMonths.length !== 1 ? 's' : ''} (${describeMonths(previewMonths.map((p) => p.point))}). The PDF contains exactly what you see below.`
            : `Send ${emp.full_name}'s details — with or without a monthly track record PDF.`}
        </DialogDescription>
      </DialogHeader>

      {!previewMonths && (
        <div className="flex items-center justify-between gap-4 rounded-lg border bg-muted/30 p-3">
          <div>
            <Label htmlFor="include-track-record" className="text-sm">Include track record</Label>
            <p className="text-xs text-muted-foreground">Attach the monthly timesheet PDF to the share.</p>
          </div>
          <Switch
            id="include-track-record"
            checked={includeTrackRecord}
            onCheckedChange={setIncludeTrackRecord}
            aria-label="Include track record in the shared PDF"
          />
        </div>
      )}

      <AnimatePresence mode="wait" initial={false}>
        {previewMonths ? (
          <motion.div
            key="preview"
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -8 }}
            transition={{ duration: 0.25, ease: EASE }}
            className="space-y-4"
          >
            <div className="max-h-[60vh] overflow-y-auto rounded-lg border bg-muted/40 p-3">
              <div ref={previewRef} className="space-y-4 bg-white p-3 text-zinc-900 sm:p-5">
                <PrintHeaderBlock emp={emp} points={previewMonths.map((p) => p.point)} />
                {previewMonths.map((pv) => (
                  <PrintMonthCard key={monthKeyOf(pv.point)} emp={emp} preview={pv} />
                ))}
              </div>
            </div>
            <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
              <Button
                variant="ghost"
                onClick={() => { setPreviewMonths(null); onPreviewChange(false); }}
                disabled={pdfBusy || waBusy}
              >
                <ArrowLeft size={14} /> Back
              </Button>
              <Button variant="outline" onClick={downloadPreview} disabled={pdfBusy || waBusy}>
                {pdfBusy ? <Loader2 size={14} className="animate-spin" /> : <FileDown size={14} />} Download PDF
              </Button>
              <Button className="brand-gradient font-semibold text-white" onClick={sharePreview} disabled={pdfBusy || waBusy}>
                {waBusy ? <Loader2 size={14} className="animate-spin" /> : <MessageCircle size={14} />} Share via WhatsApp
              </Button>
            </div>
          </motion.div>
        ) : !includeTrackRecord ? (
          <motion.div
            key="cv-only"
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -8 }}
            transition={{ duration: 0.25, ease: EASE }}
            className="space-y-4"
          >
            <p className="rounded-lg border bg-muted/30 p-3 text-sm text-muted-foreground">
              Simple flow: shares the employee CV PDF only — no track record months are attached.
            </p>
            <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
              <Button
                variant="outline"
                onClick={() => { downloadEmployeeCv(emp); toast.success('CV PDF downloaded'); }}
                disabled={simpleBusy}
              >
                <FileDown size={14} /> Download CV
              </Button>
              <Button className="brand-gradient font-semibold text-white" onClick={simpleShare} disabled={simpleBusy}>
                {simpleBusy ? <Loader2 size={14} className="animate-spin" /> : <MessageCircle size={14} />} Share via WhatsApp
              </Button>
            </div>
          </motion.div>
        ) : (
          <motion.div
            key="options"
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -8 }}
            transition={{ duration: 0.25, ease: EASE }}
            className="space-y-4"
          >
            <Tabs value={shareMode} onValueChange={(v) => setShareMode(v as 'lifetime' | 'specific')}>
              <TabsList className="grid w-full grid-cols-2">
                <TabsTrigger value="lifetime">Lifetime</TabsTrigger>
                <TabsTrigger value="specific">Specific months</TabsTrigger>
              </TabsList>
            </Tabs>

            {shareMode === 'lifetime' ? (
              <div className="rounded-lg border bg-muted/30 p-3 text-sm">
                {lifetimeRange ? (
                  <p className="text-muted-foreground">
                    From <span className="font-semibold text-foreground">{monthLabel(lifetimeRange.first)}</span> to{' '}
                    <span className="font-semibold text-foreground">{monthLabel(lifetimeRange.last)}</span> —{' '}
                    <span className="font-semibold text-brand">{lifetimeCount} month{lifetimeCount !== 1 ? 's' : ''}</span>{' '}
                    will be included (first working month → last working month).
                  </p>
                ) : (
                  <p className="flex items-center gap-2 text-muted-foreground">
                    <Loader2 size={13} className="animate-spin" aria-hidden="true" /> Computing the first working month…
                  </p>
                )}
              </div>
            ) : (
              <div className="space-y-3">
                <div className="grid grid-cols-[104px_1fr] gap-3">
                  <div className="space-y-1.5">
                    <Label htmlFor="share-year">Year</Label>
                    <Select value={String(specificYear)} onValueChange={(v) => setSpecificYear(Number(v))}>
                      <SelectTrigger id="share-year" className="bg-card" aria-label="Year for the selected months">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {selectableYears().map((y) => (
                          <SelectItem key={y} value={String(y)}>{y}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="share-months">Months</Label>
                    <Input
                      id="share-months"
                      placeholder="e.g. 1, 2, 3, 5"
                      value={monthsInput}
                      onChange={(e) => setMonthsInput(e.target.value)}
                      aria-label="Month numbers to include, comma separated"
                    />
                  </div>
                </div>
                {invalidTokens.length > 0 && (
                  <p className="text-xs text-amber-600 dark:text-amber-400">
                    Ignoring: {invalidTokens.join(', ')} — only month numbers 1–12 are kept.
                  </p>
                )}
                {parsedMonths.length > 0 ? (
                  <div className="flex flex-wrap gap-1.5">
                    {parsedMonths.map((m) => (
                      <span
                        key={m}
                        className="inline-flex items-center gap-1 rounded-full border border-brand/25 bg-brand/10 px-2.5 py-1 text-xs font-medium text-brand"
                      >
                        {MONTH_SHORT[m - 1]} {specificYear}
                        <button
                          type="button"
                          aria-label={`Remove ${MONTH_SHORT[m - 1]} ${specificYear}`}
                          className="rounded-full p-0.5 transition-colors hover:bg-brand/20"
                          onClick={() => setMonthsInput(parsedMonths.filter((x) => x !== m).join(', '))}
                        >
                          <X size={11} />
                        </button>
                      </span>
                    ))}
                  </div>
                ) : (
                  <p className="text-xs text-muted-foreground">
                    Type month numbers separated by commas — each becomes one timesheet page.
                  </p>
                )}
              </div>
            )}

            <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
              <Button
                variant="outline"
                onClick={() => { downloadEmployeeCv(emp); toast.success('CV PDF downloaded'); }}
                disabled={previewBusy}
              >
                <FileDown size={14} /> Download CV
              </Button>
              <Button className="brand-gradient font-semibold text-white" onClick={buildPreview} disabled={previewBusy}>
                {previewBusy ? <Loader2 size={14} className="animate-spin" /> : <FileText size={14} />} Preview PDF
              </Button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </>
  );
}

// ---------------------------------------------------------------------------
// Payment Method editor — lives inside the Document Details card. Payment
// Type (Cash / Card) and, when Card, the Card Type (Lulu Card, C3 Card, …)
// with an inline "+ Add New Card Type…" option. Saves immediately through
// set_employee_payment_method; the Payroll page column + filters read the
// same fields.
// ---------------------------------------------------------------------------
function PaymentMethodEditor({ emp, onSaved }: {
  emp: EmployeeVM;
  onSaved: (patch: { payment_type: PaymentType | null; card_type_id: string | null; card_type_name: string | null }) => void;
}) {
  const [cardTypes, setCardTypes] = useState<CardType[] | null>(null);
  const [editing, setEditing] = useState(false);
  const [type, setType] = useState<'cash' | 'card' | null>(emp.payment_type);
  const [cardId, setCardId] = useState<string>(emp.card_type_id ?? 'none');
  const [newCardName, setNewCardName] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let cancelled = false;
    dataApi.listCardTypes()
      .then((rows) => { if (!cancelled) setCardTypes(rows); })
      .catch(() => { if (!cancelled) setCardTypes([]); });
    return () => { cancelled = true; };
  }, []);

  const startEdit = (): void => {
    setType(emp.payment_type);
    setCardId(emp.card_type_id ?? 'none');
    setNewCardName(null);
    setEditing(true);
  };

  const pickCard = (v: string): void => {
    if (v === '__add_new') { setNewCardName(''); return; }
    setNewCardName(null);
    setCardId(v);
  };

  const addCardInline = async (): Promise<void> => {
    if (!newCardName?.trim() || adding) return;
    setAdding(true);
    try {
      const created = await dataApi.createCardType(newCardName.trim());
      toast.success('Card type created', { description: created.name });
      setCardTypes((prev) => [...(prev ?? []), created].sort((a, b) => a.name.localeCompare(b.name)));
      setCardId(created.id);
      setNewCardName(null);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to create card type');
    } finally {
      setAdding(false);
    }
  };

  const save = async (): Promise<void> => {
    if (saving) return;
    if (type === 'card' && cardId === 'none') {
      toast.error('Select the card type first');
      return;
    }
    setSaving(true);
    try {
      const updated = await dataApi.setEmployeePaymentMethod(
        emp.id,
        type,
        type === 'card' ? cardId : null,
      );
      const name = type === 'card'
        ? (cardTypes ?? []).find((c) => c.id === cardId)?.name ?? null
        : null;
      toast.success('Payment method saved', {
        description: type === 'card'
          ? `${emp.full_name} is paid via ${name ?? 'card'}.`
          : type === 'cash'
            ? `${emp.full_name} is paid in cash.`
            : 'Payment method cleared.',
      });
      setEditing(false);
      onSaved({
        payment_type: updated.payment_type,
        card_type_id: updated.card_type_id,
        card_type_name: name,
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to save');
    } finally {
      setSaving(false);
    }
  };

  const currentCardName = emp.card_type_id
    ? (cardTypes ?? []).find((c) => c.id === emp.card_type_id)?.name ?? emp.card_type_name
    : emp.card_type_name;

  return (
    <div className="rounded-xl border border-brand/15 bg-brand/[0.03] p-3.5 sm:col-span-2">
      <div className="flex items-center justify-between gap-2">
        <p className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
          <CreditCard size={13} className="text-brand" /> Payment Method
          <span className="normal-case text-muted-foreground/70">— how this employee is paid (Payroll column &amp; filter)</span>
        </p>
        {!editing && (
          <Button variant="ghost" size="sm" className="h-7 px-2 text-xs text-muted-foreground hover:text-brand" onClick={startEdit}>
            <Pencil size={12} className="mr-1" /> Edit
          </Button>
        )}
      </div>

      {editing ? (
        <div className="mt-3 space-y-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label>Payment Type</Label>
              <Select
                value={type ?? 'none'}
                onValueChange={(v) => { setType(v === 'none' ? null : v as 'cash' | 'card'); }}
              >
                <SelectTrigger className="h-10 bg-card" aria-label="Payment type"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="none">Not set</SelectItem>
                  <SelectItem value="cash">Cash</SelectItem>
                  <SelectItem value="card">Card</SelectItem>
                </SelectContent>
              </Select>
            </div>
            {type === 'card' && (
              <div className="space-y-1.5">
                <Label>Card Type</Label>
                <Select value={cardId} onValueChange={pickCard}>
                  <SelectTrigger className="h-10 bg-card" aria-label="Card type"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="none">Select a card…</SelectItem>
                    {(cardTypes ?? []).map((c) => (
                      <SelectItem key={c.id} value={c.id}>{c.name}</SelectItem>
                    ))}
                    <SelectItem value="__add_new" className="text-brand">+ Add New Card Type…</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            )}
          </div>

          {type === 'card' && newCardName !== null && (
            <div className="flex items-end gap-2">
              <div className="flex-1 space-y-1.5">
                <Label>New Card Type</Label>
                <Input
                  value={newCardName}
                  onChange={(e) => setNewCardName(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void addCardInline(); } }}
                  placeholder="e.g. Emirates NBD Card"
                  className="h-10 bg-card"
                />
              </div>
              <Button type="button" onClick={() => { void addCardInline(); }} disabled={adding || newCardName.trim() === ''} className="brand-gradient h-10 font-semibold text-white">
                {adding ? <Loader2 size={14} className="mr-1 animate-spin" /> : <Plus size={14} className="mr-1" />} Add
              </Button>
            </div>
          )}

          <div className="flex justify-end gap-2 pt-0.5">
            <Button variant="outline" size="sm" onClick={() => setEditing(false)} disabled={saving}>Cancel</Button>
            <Button size="sm" onClick={() => { void save(); }} disabled={saving} className="brand-gradient font-semibold text-white">
              {saving ? <Loader2 size={13} className="mr-1 animate-spin" /> : <BadgeCheck size={13} className="mr-1" />}
              Save Payment Method
            </Button>
          </div>
        </div>
      ) : (
        <div className="mt-2.5 grid gap-3 sm:grid-cols-2">
          <div>
            <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Payment Type</p>
            {emp.payment_type === 'card' ? (
              <p className="mt-0.5 inline-flex items-center gap-1.5 text-sm font-semibold text-brand">
                <CreditCard size={14} /> Card
              </p>
            ) : emp.payment_type === 'cash' ? (
              <p className="mt-0.5 inline-flex items-center gap-1.5 text-sm font-semibold text-emerald-500">
                <Banknote size={14} /> Cash
              </p>
            ) : (
              <p className="mt-0.5 text-sm font-medium text-muted-foreground">— not set</p>
            )}
          </div>
          <div>
            <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Card Type</p>
            {emp.payment_type === 'card' ? (
              <p className="mt-0.5 text-sm font-semibold text-brand">{currentCardName ?? 'not selected'}</p>
            ) : (
              <p className="mt-0.5 text-sm text-muted-foreground">{emp.payment_type === 'cash' ? 'Paid in cash' : '—'}</p>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------
export function EmployeeDetailsPage() {
  const realtimeVersion = useRealtimeVersion(['employee', 'attendance', 'site', 'camp', 'warning', 'fine', 'cancellation_request']);
  const selectedEmployeeId = useAppStore((s) => s.selectedEmployeeId);
  const navigateToEmployees = useAppStore((s) => s.navigateToEmployees);
  const navigateToEmployeeForm = useAppStore((s) => s.navigateToEmployeeForm);
  const navigateToNotifications = useAppStore((s) => s.navigateToNotifications);
  const user = useAuthStore((s) => s.user);
  const isSuperAdmin = user?.role === 'super_admin';

  const [emp, setEmp] = useState<EmployeeVM | null>(null);
  const [loading, setLoading] = useState(true);
  // super-admin restore of an archived employee (cancelled or soft-deleted;
  // records are kept — a soft delete only hides them)
  const [restoreTarget, setRestoreTarget] = useState<EmployeeVM | null>(null);
  const [restoring, setRestoring] = useState(false);

  // delete lives HERE (not on the list): super admins soft-delete directly,
  // normal admins file a deletion request for review
  const [deleteTarget, setDeleteTarget] = useState<EmployeeVM | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [requestDeleteTarget, setRequestDeleteTarget] = useState<EmployeeVM | null>(null);
  const [requestReason, setRequestReason] = useState('');
  const [requesting, setRequesting] = useState(false);

  const initialPoint = currentMonthPoint();
  const [trYear, setTrYear] = useState(initialPoint.y);
  const [trMonth, setTrMonth] = useState(initialPoint.m);
  const [trLoading, setTrLoading] = useState(true);
  const [trRecords, setTrRecords] = useState<Attendance[] | null>(null);

  // Site context for the track-record calendar — which site did each day of
  // the viewed month belong to. Uses the SAME date-effective engine as the
  // attendance marking sheet (transfers + pre-marked-day rule + current-site
  // fallback — src/lib/site-timeline.ts), so the calendar and the sheet can
  // never disagree about where an employee worked.
  const [trSites, setTrSites] = useState<SiteWithCount[] | null>(null);
  const [trTransfers, setTrTransfers] = useState<SiteTransfer[] | null>(null);
  const [trSiteFilter, setTrSiteFilter] = useState<string>(TR_SITE_ALL);

  const [shareOpen, setShareOpen] = useState(false);
  const [sharePreviewActive, setSharePreviewActive] = useState(false);

  // Lifetime total hours shown in the Professional Information card
  // (opening balance + attendance-tracked hours, aggregated by the
  // get_employee_working_hours RPC — same source of truth as the Working
  // Hours report).
  const [hoursSummary, setHoursSummary] = useState<{ lifetime: number; opening: number; tracked: number } | null>(null);
  const [hoursFailed, setHoursFailed] = useState(false);

  // Salary eligibility (trade, role, hours progress, months milestone,
  // applicable rate) — Q = min(join + N months, H lifetime hours) where H/N
  // come from Site Settings → Salary Qualification (threshold_hours rides on
  // the eligibility payload itself).
  const [eligibility, setEligibility] = useState<SalaryEligibility | null>(null);
  const [eligibilityFailed, setEligibilityFailed] = useState(false);
  const qualMonths = useSettingsStore((s) => s.settings.salary_qualification_months);

  // Notices & fines card — the employee's warnings + fines, newest first
  const [notices, setNotices] = useState<NoticeItem[] | null>(null);

  // attached encrypted documents (passport / visa / Emirates ID / contract)
  const [empDocs, setEmpDocs] = useState<EmployeeDoc[] | null>(null);
  const [docBusyKind, setDocBusyKind] = useState<string | null>(null);
  const [docPreview, setDocPreview] = useState<{ name: string; ext: string; url: string } | null>(null);

  // the APPROVED cancellation request of a cancelled employee + its attached
  // paper (encrypted vault) — powers the Cancellation Record card that sits
  // BESIDE the Attached Documents card (cancelled employees only)
  const [cancelRecord, setCancelRecord] = useState<{ req: CancellationRequestVM; paper: CancellationPaper | null } | null>(null);
  /** true while the cancellation record is being resolved — keeps the
   *  side-by-side row (documents + cancellation record) from reflowing */
  const [cancelRecordLoading, setCancelRecordLoading] = useState(false);

  const trMonthKey = `${trYear}-${pad(trMonth)}`;

  // ---- resolve the employee ---------------------------------------------------
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const emps = await dataApi.listEmployees();
        let found = emps.find((e) => e.id === selectedEmployeeId) ?? null;
        if (!found) {
          // CANCELLED employees keep their full profile + every record —
          // resolve them from the archive so their history stays reachable
          try {
            const archived = await dataApi.listCancelledEmployees();
            found = archived.find((e) => e.id === selectedEmployeeId) ?? null;
          } catch { /* stays null → "not found" */ }
        }
        if (cancelled) return;
        setEmp(found);
      } catch (err) {
        if (!cancelled) toast.error(err instanceof Error ? err.message : 'Failed to load employee');
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [selectedEmployeeId, realtimeVersion]);

  // ---- attached encrypted documents (passport / visa / Emirates ID / contract
  //     / work permit / medical fitness) ----
  useEffect(() => {
    const employeeId = selectedEmployeeId;
    if (!employeeId) return;
    let cancelled = false;
    setEmpDocs(null);
    listEmployeeDocs(employeeId)
      .then((list) => { if (!cancelled) setEmpDocs(list); })
      .catch(() => { if (!cancelled) setEmpDocs([]); });
    return () => { cancelled = true; };
  }, [selectedEmployeeId]);

  // ---- medical fitness certificate — re-read the stored paper so the dates
  // it defines stay visible (and verifiable) on the profile: the issuance
  // date anchors the OFFICIAL joining date (issue + 1 day), which is what
  // the 6-month salary increment counts from. Decrypt + parse happen in
  // memory only, exactly like preview/print. ----
  const [medicalFitness, setMedicalFitness] = useState<{ issuedDate: string; joinDate: string } | null>(null);
  const [medicalFitnessReading, setMedicalFitnessReading] = useState(false);
  useEffect(() => {
    const doc = empDocs?.find((d) => d.kind === 'medical_fitness');
    if (!doc) { setMedicalFitness(null); setMedicalFitnessReading(false); return; }
    let cancelled = false;
    setMedicalFitnessReading(true);
    (async () => {
      try {
        const blob = await downloadEmployeeDoc(doc);
        const file = new File([blob], `medical-fitness.${doc.ext}`, { type: doc.mime || 'application/pdf' });
        const result = await extractMedicalFitness(file);
        if (!cancelled) {
          setMedicalFitness(result.issuedDate && result.joinDate
            ? { issuedDate: result.issuedDate, joinDate: result.joinDate }
            : null);
        }
      } catch {
        if (!cancelled) setMedicalFitness(null);
      } finally {
        if (!cancelled) setMedicalFitnessReading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [empDocs]);

  // ---- cancellation record & signed paper (cancelled employees) ---------------
  // The latest APPROVED cancellation request of this employee + the paper
  // attached to it (view / download in the Cancellation Record card).
  const empStatus = emp?.status;
  useEffect(() => {
    const employeeId = selectedEmployeeId;
    if (!employeeId || empStatus !== 'cancelled') { setCancelRecord(null); setCancelRecordLoading(false); return; }
    let cancelled = false;
    setCancelRecordLoading(true);
    dataApi.listCancellationRequests()
      .then(async (reqs) => {
        if (cancelled) return;
        const approved = reqs
          .filter((r) => r.employee_id === employeeId && r.status === 'approved')
          .sort((a, b) => (b.reviewed_at ?? b.created_at).localeCompare(a.reviewed_at ?? a.created_at));
        const req = approved[0] ?? null;
        if (!req) { setCancelRecord(null); setCancelRecordLoading(false); return; }
        const paper = await getCancellationPaper(req.id).catch(() => null);
        if (cancelled) return;
        setCancelRecord({ req, paper });
        setCancelRecordLoading(false);
      })
      .catch(() => {
        if (cancelled) return;
        setCancelRecord(null);
        setCancelRecordLoading(false);
      });
    return () => { cancelled = true; };
  }, [selectedEmployeeId, empStatus, realtimeVersion]);

  const closeDocPreview = () => {
    if (docPreview) URL.revokeObjectURL(docPreview.url);
    setDocPreview(null);
  };

  /** Preview — decrypt in memory and open the in-app viewer (PDF zoom / image). */
  const openAttachedDoc = async (doc: EmployeeDoc): Promise<void> => {
    setDocBusyKind(doc.kind);
    try {
      const { url } = await employeeDocUrl(doc);
      setDocPreview({ name: doc.name, ext: doc.ext, url });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'The document could not be opened.');
    } finally {
      setDocBusyKind(null);
    }
  };

  /** Cancellation paper — decrypt in memory and open the in-app viewer. */
  const openCancelPaper = async (): Promise<void> => {
    if (!cancelRecord?.paper || !emp) return;
    try {
      const { url } = await cancellationPaperUrl(cancelRecord.paper);
      setDocPreview({
        name: `Cancellation Paper — ${emp.full_name} (${emp.employee_code})`,
        ext: cancelRecord.paper.ext,
        url,
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'The paper could not be opened.');
    }
  };

  /** Cancellation paper — decrypt in memory and save with a readable name. */
  const downloadCancelPaper = async (): Promise<void> => {
    if (!cancelRecord?.paper || !emp) return;
    try {
      const { url, revoke } = await cancellationPaperUrl(cancelRecord.paper);
      const a = document.createElement('a');
      a.href = url;
      a.download = `Cancellation Paper — ${emp.full_name} (${emp.employee_code}).${cancelRecord.paper.ext}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(revoke, 30_000);
      toast.success('Cancellation paper downloaded');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Download failed.');
    }
  };

  /** Print — decrypt, then PDF via a hidden iframe / image via a print window. */
  const printAttachedDoc = async (doc: EmployeeDoc): Promise<void> => {
    setDocBusyKind(doc.kind);
    let url: string | null = null;
    try {
      const blob = await downloadEmployeeDoc(doc);
      url = URL.createObjectURL(blob);
      if (doc.ext.toLowerCase() === 'pdf') {
        const iframe = document.createElement('iframe');
        iframe.setAttribute('aria-hidden', 'true');
        iframe.style.position = 'fixed';
        iframe.style.right = '0';
        iframe.style.bottom = '0';
        iframe.style.width = '0';
        iframe.style.height = '0';
        iframe.style.border = '0';
        iframe.src = url;
        iframe.onload = () => {
          try {
            iframe.contentWindow?.focus();
            iframe.contentWindow?.print();
          } catch {
            toast.error('The browser refused the print dialog — open the preview and print from there.');
          }
          setTimeout(() => { iframe.remove(); if (url) URL.revokeObjectURL(url); }, 60_000);
        };
        document.body.appendChild(iframe);
      } else {
        const w = window.open('', '_blank', 'width=900,height=700');
        if (!w) {
          toast.error('The print window was blocked — allow popups for this site to print.');
          return;
        }
        const safe = doc.name.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
        w.document.write(
          `<!doctype html><html><head><title>${safe}</title>` +
          '<style>body{margin:0;display:flex;align-items:center;justify-content:center;min-height:100vh;background:#fff}' +
          'img{max-width:100%;max-height:100vh;object-fit:contain}</style></head>' +
          `<body><img src="${url}" alt="${safe}" onload="setTimeout(function(){window.focus();window.print();},200)"></body></html>`,
        );
        w.document.close();
        setTimeout(() => { if (url) URL.revokeObjectURL(url); }, 60_000);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'The document could not be printed.');
      if (url) URL.revokeObjectURL(url);
    } finally {
      setDocBusyKind(null);
    }
  };

  // ---- track record month ------------------------------------------------------
  useEffect(() => {
    const employeeId = selectedEmployeeId;
    if (!employeeId) return;
    let cancelled = false;
    dataApi.getMonthAttendance(trMonthKey)
      .then((rows) => {
        if (cancelled) return;
        setTrRecords(rows.filter((r) => r.employee_id === employeeId));
        setTrLoading(false);
      })
      .catch(() => {
        if (cancelled) return;
        setTrRecords([]);
        setTrLoading(false);
      });
    return () => { cancelled = true; };
  }, [selectedEmployeeId, trMonthKey, realtimeVersion]);

  // ---- sites + logged site moves (site attribution of the calendar) -----------
  useEffect(() => {
    let cancelled = false;
    Promise.all([
      dataApi.listSites().catch(() => [] as SiteWithCount[]),
      dataApi.listSiteTransfers().catch(() => [] as SiteTransfer[]),
    ]).then(([sts, trs]) => {
      if (!cancelled) {
        setTrSites(sts);
        setTrTransfers(trs);
      }
    });
    return () => { cancelled = true; };
  }, [realtimeVersion]);

  // ---- lifetime total hours -----------------------------------------------------
  useEffect(() => {
    const employeeId = selectedEmployeeId;
    if (!employeeId) return;
    let cancelled = false;
    setHoursSummary(null);
    setHoursFailed(false);
    dataApi.getEmployeeWorkingHours(employeeId)
      .then((report) => {
        if (cancelled) return;
        setHoursSummary({
          lifetime: report.lifetimeHours,
          opening: report.openingHours,
          tracked: report.trackedHours,
        });
      })
      .catch(() => {
        if (!cancelled) setHoursFailed(true);
      });
    return () => { cancelled = true; };
  }, [selectedEmployeeId, realtimeVersion]);

  // ---- salary eligibility (Professional Information card) ------------------------
  useEffect(() => {
    const employeeId = selectedEmployeeId;
    if (!employeeId) return;
    let cancelled = false;
    setEligibility(null);
    setEligibilityFailed(false);
    dataApi.getEmployeeSalaryEligibility(employeeId)
      .then((report) => { if (!cancelled) setEligibility(report); })
      .catch(() => { if (!cancelled) setEligibilityFailed(true); });
    return () => { cancelled = true; };
  }, [selectedEmployeeId, realtimeVersion]);

  // ---- notices & fines (second half of the personal-information row) -------------
  useEffect(() => {
    const employeeId = selectedEmployeeId;
    if (!employeeId) return;
    let cancelled = false;
    setNotices(null);
    Promise.all([dataApi.listWarnings(), dataApi.listFines()])
      .then(([warnings, fines]) => {
        if (cancelled) return;
        const items: NoticeItem[] = [
          ...warnings.filter((w) => w.employee_id === employeeId)
            .map((w) => ({ kind: 'warning' as const, ...w })),
          ...fines.filter((f) => f.employee_id === employeeId)
            .map((f) => ({ kind: 'fine' as const, ...f })),
        ].sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
        if (!cancelled) setNotices(items);
      })
      .catch(() => { if (!cancelled) setNotices([]); });
    return () => { cancelled = true; };
  }, [selectedEmployeeId, realtimeVersion]);

  // ---- track-record site attribution (per day of the viewed month) ------------
  const trSiteNameById = useMemo(
    () => new Map((trSites ?? []).map((s) => [s.id, s.name])),
    [trSites],
  );

  /** siteId per day of the viewed month (null = idle / unassigned) */
  const trSiteIdByDate = useMemo(() => {
    const map = new Map<string, string | null>();
    if (!emp) return map;
    const input: SiteTimelineInput = {
      transfers: trTransfers ?? [],
      records: trRecords ?? [],
      currentSiteId: emp.current_site_id,
    };
    const days = daysInMonth(trYear, trMonth);
    for (let d = 1; d <= days; d++) {
      const date = ymd(trYear, trMonth, d);
      map.set(date, getEmployeeSiteForDate(emp.id, date, input));
    }
    return map;
  }, [emp, trTransfers, trRecords, trYear, trMonth]);

  /** every site this employee actually has records at this month (day order,
   *  first appearance) — powers the site dropdown / the static site label.
   *  Placeholder not_marked rows render as "—" and never count as worked. */
  const trWorkedSites = useMemo(() => {
    const list: { id: string; name: string; hours: number }[] = [];
    const seen = new Map<string, { id: string; name: string; hours: number }>();
    for (const r of trRecords ?? []) {
      if (r.status === 'not_marked') continue;
      const key = trSiteIdByDate.get(r.date) ?? TR_SITE_IDLE;
      const name = key === TR_SITE_IDLE
        ? 'No Site (Idle)'
        : trSiteNameById.get(key) ?? 'Unassigned Site';
      const prev = seen.get(key);
      if (prev) {
        if (r.status === 'present' && r.hours != null) prev.hours += r.hours;
        continue;
      }
      const entry = { id: key, name, hours: r.status === 'present' && r.hours != null ? r.hours : 0 };
      seen.set(key, entry);
      list.push(entry);
    }
    return list;
  }, [trRecords, trSiteIdByDate, trSiteNameById]);

  /** the selected site filter, healed back to the combined view when the month
   *  changes and the employee has no records at the previously selected site */
  const trEffectiveSiteFilter = useMemo(
    () => (trSiteFilter !== TR_SITE_ALL && trWorkedSites.some((s) => s.id === trSiteFilter)
      ? trSiteFilter
      : TR_SITE_ALL),
    [trSiteFilter, trWorkedSites],
  );

  /** the viewed month's records narrowed to the selected site (all when overall) */
  const trVisibleRecords = useMemo(() => {
    const all = trRecords ?? [];
    if (trEffectiveSiteFilter === TR_SITE_ALL) return all;
    return all.filter((r) => (trSiteIdByDate.get(r.date) ?? TR_SITE_IDLE) === trEffectiveSiteFilter);
  }, [trRecords, trEffectiveSiteFilter, trSiteIdByDate]);

  /** days belonging to the selected site — null = every day (overall view) */
  const trActiveDates = useMemo(() => {
    if (trEffectiveSiteFilter === TR_SITE_ALL) return null;
    const set = new Set<string>();
    trSiteIdByDate.forEach((sid, date) => {
      if ((sid ?? TR_SITE_IDLE) === trEffectiveSiteFilter) set.add(date);
    });
    return set;
  }, [trEffectiveSiteFilter, trSiteIdByDate]);

  /** date → site NAME, for the per-day site tags of the multi-site overall view */
  const trSiteNameByDate = useMemo(() => {
    const map = new Map<string, string | null>();
    trSiteIdByDate.forEach((sid, date) => {
      map.set(date, sid ? trSiteNameById.get(sid) ?? null : null);
    });
    return map;
  }, [trSiteIdByDate, trSiteNameById]);

  /** static site label for single-site months — the dropdown only appears at 2+ */
  const trSingleSiteName = useMemo(() => {
    if (trWorkedSites.length === 1) return trWorkedSites[0].name;
    if (trWorkedSites.length > 1) return null;
    // no records this month — the day-1 site (or their assigned site) labels the sheet
    const day1Site = trSiteIdByDate.get(ymd(trYear, trMonth, 1)) ?? null;
    if (day1Site) return trSiteNameById.get(day1Site) ?? null;
    return emp?.site_name ?? 'No Site Assigned';
  }, [trWorkedSites, trSiteIdByDate, trSiteNameById, emp, trYear, trMonth]);

  /** name of the selected site filter (null = overall view) */
  const trFilterSiteName = trEffectiveSiteFilter === TR_SITE_ALL
    ? null
    : trWorkedSites.find((s) => s.id === trEffectiveSiteFilter)?.name ?? null;

  const trTotals = useMemo(() => totalsFor(trVisibleRecords), [trVisibleRecords]);

  // ---- loading ------------------------------------------------------------------
  if (loading) {
    return (
      <div className="mx-auto max-w-6xl">
        <Skeleton className="mb-4 h-9 w-44 rounded-lg" />
        <Skeleton className="mb-4 h-44 rounded-xl" />
        <SkeletonRows rows={4} />
      </div>
    );
  }

  // ---- not found ------------------------------------------------------------------
  if (!emp) {
    return (
      <motion.div
        initial={{ opacity: 0, y: 12 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.35, ease: EASE }}
        className="mx-auto max-w-6xl"
      >
        <EmptyState
          icon={<UserRound size={22} />}
          title="Employee not found"
          description="This employee may have been removed, or the link is out of date."
          action={
            <Button variant="outline" onClick={() => navigateToEmployees()} aria-label="Back to employees list">
              <ArrowLeft size={14} className="mr-1" /> Back to Employees
            </Button>
          }
        />
      </motion.div>
    );
  }

  return (
    <motion.div
      initial={{ opacity: 0, y: 16 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.4, ease: EASE }}
      className="mx-auto max-w-6xl space-y-4"
    >
      {/* Back */}
      <Button variant="outline" size="sm" onClick={() => navigateToEmployees()} aria-label="Back to employees list">
        <ArrowLeft size={15} /> Employees
      </Button>

      {/* ============================ Profile header ============================ */}
      <section className="card-glow rounded-xl border bg-card p-5 md:p-6">
        <div className="flex flex-col gap-5 lg:flex-row lg:items-center lg:justify-between">
          <div className="flex flex-col items-center gap-4 text-center sm:flex-row sm:items-start sm:text-left">
            <div className="flex size-20 shrink-0 items-center justify-center overflow-hidden rounded-2xl bg-brand/15 text-xl font-bold text-brand ring-1 ring-brand/20 md:size-24">
              {emp.photo ? (
                <img src={emp.photo} alt={`${emp.full_name}'s photo`} className="size-full object-cover" />
              ) : initials(emp.full_name)}
            </div>
            <div className="min-w-0">
              <h1 className="flex flex-wrap items-center justify-center gap-2 text-xl font-semibold tracking-tight sm:justify-start md:text-2xl">
                {emp.full_name}
                {emp.is_team_leader && (
                  <span
                    title="Team Leader"
                    className="inline-flex items-center gap-1 rounded-full border border-amber-500/25 bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium text-amber-600 dark:text-amber-400"
                  >
                    <Crown size={11} className="fill-amber-400 text-amber-400" /> Team Leader
                  </span>
                )}
                {!!emp.is_site_supervisor && (
                  <span
                    title={`Supervisor of ${emp.supervisor_site_name ?? 'a site'}`}
                    className="inline-flex items-center gap-1 rounded-full border border-sky-500/25 bg-sky-500/10 px-2 py-0.5 text-[11px] font-medium text-sky-600 dark:text-sky-400"
                  >
                    <ShieldCheck size={11} /> Supervisor
                  </span>
                )}
              </h1>
              <div className="mt-1.5 flex flex-wrap items-center justify-center gap-2 sm:justify-start">
                <span className="font-mono text-xs text-muted-foreground">{emp.employee_code}</span>
                <EmployeeStatusBadge status={emp.status} />
              </div>
              <p className="mt-1.5 text-sm text-muted-foreground">
                {[emp.position ?? 'Team Member', emp.company_name, emp.nationality].filter(Boolean).join(' · ')}
              </p>
              <div className="mt-2 flex flex-wrap items-center justify-center gap-2 sm:justify-start">
                <BranchBadge name={emp.branch_name} detailed />
                <SiteBadge name={emp.site_name} />
                {emp.camp_name ? (
                  <span className="inline-flex items-center gap-1 rounded-full border border-amber-500/25 bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium text-amber-600 dark:text-amber-400">
                    <Tent size={11} className="inline" aria-hidden="true" /> {emp.camp_name}
                    {emp.camp_block && <> · Block {emp.camp_block}</>}
                    {emp.camp_room && <> · Room {emp.camp_room}</>}
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 rounded-full border bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
                    <Tent size={11} className="inline" aria-hidden="true" /> No camp
                  </span>
                )}
              </div>
              <div className="mt-2 flex justify-center sm:justify-start">
                <RatingStars rating={emp.rating} size={15} />
              </div>
            </div>
          </div>
          <div className="flex flex-wrap items-center justify-center gap-2 lg:flex-col lg:items-stretch xl:flex-row xl:items-center">
            {(emp.status === 'cancelled' || emp.status === 'deleted') ? (
              // archived (cancelled or soft-deleted) — restore instead of edit
              // (super admin only); the profile + every record below stays
              // fully readable, and a soft-deleted employee's records were
              // only HIDDEN — restore brings every one of them back
              isSuperAdmin && (
                <Button
                  variant="outline" size="sm"
                  onClick={() => setRestoreTarget(emp)}
                  aria-label={`Restore ${emp.full_name}`}
                  className="border-emerald-500/40 text-emerald-600 hover:bg-emerald-500/10 hover:text-emerald-600 dark:text-emerald-400"
                >
                  <RotateCcw size={14} /> Restore to Active
                </Button>
              )
            ) : (
              <Button
                variant="outline"
                size="sm"
                onClick={() => navigateToEmployeeForm('edit', emp.id, 'employee_details')}
                aria-label={`Edit ${emp.full_name}`}
              >
                <Pencil size={14} /> Edit
              </Button>
            )}
            <Button
              variant="outline"
              size="sm"
              onClick={() => { downloadEmployeeCv(emp); toast.success('CV PDF downloaded'); }}
              aria-label={`Download ${emp.full_name}'s CV`}
            >
              <FileDown size={14} /> Download CV
            </Button>
            <Button
              size="sm"
              className="brand-gradient font-semibold text-white"
              onClick={() => { setSharePreviewActive(false); setShareOpen(true); }}
              aria-label={`Share ${emp.full_name}'s details via WhatsApp`}
            >
              <MessageCircle size={14} /> Share via WhatsApp
            </Button>
            {/* delete lives HERE on the details page (hidden once archived or
                while a deletion request is already pending): super admins
                soft-delete directly, normal admins file a request for review */}
            {emp.status !== 'cancelled' && emp.status !== 'deleted' && emp.status !== 'pending_deletion' && (
              isSuperAdmin ? (
                <Button
                  variant="outline" size="sm"
                  onClick={() => setDeleteTarget(emp)}
                  aria-label={`Delete ${emp.full_name}`}
                  className="border-rose-500/40 text-rose-600 hover:bg-rose-500/10 hover:text-rose-600 dark:text-rose-400"
                >
                  <Trash2 size={14} /> Delete
                </Button>
              ) : (
                <Button
                  variant="outline" size="sm"
                  onClick={() => { setRequestDeleteTarget(emp); setRequestReason(''); }}
                  aria-label={`Request deletion of ${emp.full_name}`}
                  className="border-rose-500/40 text-rose-600 hover:bg-rose-500/10 hover:text-rose-600 dark:text-rose-400"
                >
                  <Trash2 size={14} /> Request Deletion
                </Button>
              )
            )}
          </div>
        </div>
      </section>

      {/* ============================ Detail sections ============================
          Two columns to manage space (desktop): the LEFT column stacks the
          personal cards (Personal Information over Notices & Fines, then the
          passport / ID documents); the RIGHT column carries the tall
          Professional Information card with the record metadata below it. */}
      <div className="grid gap-4 lg:grid-cols-2 lg:items-start">
        {/* ---- left column: personal stack ---- */}
        <div className="space-y-4">
          <InfoCard index={0} icon={<UserRound size={16} />} title="Personal Information" sub="Contact & background">
            <InfoRow label="Nationality" value={emp.nationality ?? '—'} />
            <InfoRow label="Date of Birth" value={fmtDate(emp.date_of_birth)} />
            <InfoRow label="Phone" value={emp.phone ?? '—'} />
            <InfoRow label="Email" value={emp.email ?? '—'} />
            <InfoRow label="Emergency Contact" value={emp.emergency_contact ?? '—'} />
            <div className="sm:col-span-2">
              <InfoRow label="Home Country Address" value={emp.address ?? '—'} />
            </div>
          </InfoCard>

          {/* the personal-information box split in two — this half lists the
              employee's notices & fines (carousel when there are several) */}
          <NoticesCard
            index={1}
            notices={notices}
            onOpen={(kind) => navigateToNotifications(kind === 'warning' ? 'warnings' : 'fines')}
          />

          <InfoCard index={2} icon={<FileText size={16} />} title="Document Details" sub="Passport, ID & payment">
            <InfoRow label="Passport Number" value={emp.passport_number ?? '—'} mono />
            <InfoRow label="Passport Status" value={<DocStatusPill status={emp.passport_status} />} />
            <InfoRow label="ID Number" value={emp.id_number ?? '—'} mono />
            <InfoRow label="ID Status" value={<DocStatusPill status={emp.id_status} />} />
            {/* payment method — cash / card (+ card type), shown in Payroll */}
            <PaymentMethodEditor
              emp={emp}
              onSaved={(patch) => setEmp((prev) => (prev ? { ...prev, ...patch } : prev))}
            />
          </InfoCard>
        </div>

        {/* ---- right column: professional stack ---- */}
        <div className="space-y-4">
        <InfoCard index={3} icon={<Briefcase size={16} />} title="Professional Information" sub="Employment & assignment">
          <div className="sm:col-span-2">
            <InfoRow
              label="Total Hours"
              value={hoursSummary ? (
                <span
                  className="inline-flex items-center gap-1 font-semibold text-brand"
                  title={`Lifetime working hours = historical balance (${fmtHours(hoursSummary.opening)}) + attendance-tracked hours (${fmtHours(hoursSummary.tracked)})`}
                >
                  <Clock3 size={14} className="inline" aria-hidden="true" />
                  <AnimatedCounter value={hoursSummary.lifetime} decimals={hoursDecimalsFor(hoursSummary.lifetime)} />
                  <span className="text-xs font-medium text-muted-foreground">hrs</span>
                </span>
              ) : hoursFailed ? (
                <span title="Total hours unavailable">—</span>
              ) : (
                <span className="inline-flex items-center gap-1.5 text-sm text-muted-foreground">
                  <Loader2 size={13} className="animate-spin" aria-hidden="true" /> Loading…
                </span>
              )}
            />
          </div>
          <InfoRow label="Position" value={emp.position ?? '—'} />
          <InfoRow label="Trade" value={eligibility ? (eligibility.trade_name ?? 'No trade assigned') : (emp.trade_name ?? '—')} />
          <InfoRow label="Salary Role" value={
            <span>{SALARY_ROLE_LABELS[eligibility?.salary_role ?? emp.salary_role ?? 'standard']}</span>
          } />
          <InfoRow label="Join Date" value={fmtDate(emp.join_date)} />
          <InfoRow label="Company" value={emp.company_name ?? '—'} />
          <InfoRow label="Branch" value={<BranchBadge name={emp.branch_name} detailed />} />
          <InfoRow label="Site" value={<SiteBadge name={emp.site_name} />} />
          <InfoRow
            label="Accommodation"
            value={emp.camp_name
              ? (
                <span className="inline-flex items-center gap-1 text-sm font-medium text-amber-600 dark:text-amber-400">
                  <Tent size={13} className="inline" aria-hidden="true" />
                  {emp.camp_name} — Block {emp.camp_block ?? '—'}, Room {emp.camp_room ?? '—'}
                </span>
              )
              : 'No camp assigned'}
          />
          <InfoRow
            label="Team Leader"
            value={emp.is_team_leader
              ? (
                <span className="inline-flex items-center gap-1 text-sm font-medium text-amber-600 dark:text-amber-400">
                  <Crown size={13} className="inline fill-amber-400 text-amber-400" aria-hidden="true" />
                  Yes — of {emp.leader_site_name ?? 'a site'}
                </span>
                )
              : 'No'}
          />
          <InfoRow
            label="Supervisor"
            value={!!emp.is_site_supervisor
              ? (
                <span className="inline-flex items-center gap-1 text-sm font-medium text-sky-600 dark:text-sky-400">
                  <ShieldCheck size={13} className="inline" aria-hidden="true" />
                  Yes — of {emp.supervisor_site_name ?? 'a site'}
                </span>
                )
              : 'No'}
          />
          {/* ---- salary eligibility (spec section 6) ---- */}
          <div className="sm:col-span-2">
            {eligibility ? (
              <div className="space-y-3 rounded-xl border border-brand/15 bg-brand/[0.04] p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                    <Clock3 size={12} className="text-brand" /> Salary eligibility — experienced rate at {eligibility.threshold_hours.toLocaleString()} hours or {qualMonths} months
                  </p>
                  {eligibility.qualified ? (
                    <span
                      className="inline-flex items-center gap-1 rounded-full border border-emerald-500/25 bg-emerald-500/10 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-500"
                      title={`Qualified via ${eligibility.qualification_reason === 'six_months' ? `${qualMonths} calendar months of employment` : eligibility.qualification_reason === 'thousand_hours' ? `${eligibility.threshold_hours.toLocaleString()} lifetime working hours` : `opening balance of ${eligibility.threshold_hours.toLocaleString()}+ hours`} on ${fmtDate(eligibility.qualification_date ?? '')}`}
                    >
                      <Crown size={11} /> Qualified
                      {eligibility.qualification_date && <> · {fmtDate(eligibility.qualification_date)}</>}
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1 rounded-full border border-amber-500/25 bg-amber-500/10 px-2.5 py-0.5 text-[11px] font-semibold text-amber-600 dark:text-amber-400">
                      Not yet qualified
                    </span>
                  )}
                </div>

                {/* Medical Fitness paper linkage — the joining date that
                    feeds this six-month milestone is DEFINED by the paper
                    (issue + 1 day); flag any drift between the two */}
                {medicalFitness && (
                  <p
                    className={cn(
                      'flex flex-wrap items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-[11px] leading-snug',
                      emp.join_date === medicalFitness.joinDate
                        ? 'border-emerald-500/25 bg-emerald-500/[0.06] text-emerald-700 dark:text-emerald-400'
                        : 'border-amber-500/25 bg-amber-500/[0.08] text-amber-700 dark:text-amber-400',
                    )}
                  >
                    <HeartPulse size={12} className="shrink-0" aria-hidden="true" />
                    {emp.join_date === medicalFitness.joinDate ? (
                      <>
                        Official joining date <strong className="font-semibold">{fmtDate(medicalFitness.joinDate)}</strong>
                        — certified by the medical fitness paper (issued {fmtDate(medicalFitness.issuedDate)} + 1 day). The six-month milestone counts from it.
                      </>
                    ) : (
                      <>
                        Medical paper issued <strong className="font-semibold">{fmtDate(medicalFitness.issuedDate)}</strong> →
                        official joining <strong className="font-semibold">{fmtDate(medicalFitness.joinDate)}</strong>, but the profile
                        joining date is {fmtDate(emp.join_date)} — re-attach the Medical Fitness document (Edit) to realign the increment.
                      </>
                    )}
                  </p>
                )}

                {/* 1,000-hour milestone — always visible, even after six-month
                    eligibility (independent milestone) */}
                <div>
                  <div className="mb-1 flex items-baseline justify-between text-xs">
                    <span className="font-medium">
                      {fmtHours(eligibility.lifetime_hours)} / {eligibility.threshold_hours} lifetime hours
                    </span>
                    <span className="text-muted-foreground">
                      {eligibility.hours_to_threshold > 0
                        ? `${Math.round(eligibility.progress_percent)}% · ${fmtHours(eligibility.hours_to_threshold)} h remaining`
                        : 'Milestone reached'}
                    </span>
                  </div>
                  <div
                    className="h-2 overflow-hidden rounded-full bg-muted"
                    role="progressbar"
                    aria-valuenow={Math.round(eligibility.progress_percent)}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-label={`${eligibility.threshold_hours.toLocaleString()}-hour milestone progress`}
                  >
                    <div
                      className={cn('h-full rounded-full transition-all duration-700', eligibility.hours_to_threshold > 0 ? 'brand-gradient' : 'bg-emerald-500')}
                      style={{ width: `${Math.min(100, Math.max(0, eligibility.progress_percent))}%` }}
                    />
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-3 text-xs sm:grid-cols-4">
                  <div>
                    <p className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">{qualMonths}-month milestone</p>
                    <p className="mt-0.5 font-medium">
                      {eligibility.six_month_date
                        ? (eligibility.as_of >= eligibility.six_month_date
                          ? <span className="text-emerald-500">Reached · {fmtDate(eligibility.six_month_date)}</span>
                          : <span title={`Due ${fmtDate(eligibility.six_month_date)}`}>Due {fmtDate(eligibility.six_month_date)}</span>)
                        : '—'}
                    </p>
                  </div>
                  <div>
                    <p className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">Hours milestone</p>
                    <p className="mt-0.5 font-medium">
                      {eligibility.threshold_date
                        ? <span className="text-emerald-500">Reached · {fmtDate(eligibility.threshold_date)}</span>
                        : `${fmtHours(eligibility.hours_to_threshold)} h to go`}
                    </p>
                  </div>
                  <div>
                    <p className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">Applicable rate</p>
                    <p className="mt-0.5 font-medium">
                      {eligibility.current_rate != null
                        ? <span className={cn('font-semibold', eligibility.has_custom_rate ? 'text-teal-600 dark:text-teal-400' : 'text-brand')}>
                            AED {eligibility.current_rate.toFixed(2)}/hour
                            {eligibility.has_custom_rate && (
                              <span className="ml-1.5 inline-flex items-center gap-0.5 rounded-full border border-teal-500/30 bg-teal-500/10 px-1.5 py-0.5 align-middle text-[9px] font-semibold uppercase tracking-wide text-teal-600 dark:text-teal-400">
                                <Gem size={9} className="inline" /> custom rate
                              </span>
                            )}
                          </span>
                        : <span className="text-amber-600 dark:text-amber-400" title="Assign a trade with configured rates to price this employee's hours.">
                            {eligibility.trade_id ? 'Rate not configured' : 'No trade assigned'}
                          </span>}
                    </p>
                  </div>
                  <div>
                    <p className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">Qualified via</p>
                    <p className="mt-0.5 font-medium">
                      {eligibility.qualified
                        ? (eligibility.qualification_reason === 'six_months'
                          ? `${qualMonths} months employment`
                          : eligibility.qualification_reason === 'thousand_hours'
                            ? `${eligibility.threshold_hours.toLocaleString()} hours`
                            : 'Opening balance')
                        : '—'}
                    </p>
                  </div>
                </div>
              </div>
            ) : eligibilityFailed ? (
              <p className="rounded-xl border bg-muted/30 p-3 text-xs text-muted-foreground" title="Requires the Salary Sheet or Employees permission">
                Salary eligibility is not available for this account.
              </p>
            ) : (
              <div className="flex items-center gap-2 rounded-xl border bg-muted/20 p-3 text-xs text-muted-foreground">
                <Loader2 size={13} className="animate-spin" aria-hidden="true" /> Loading salary eligibility…
              </div>
            )}
          </div>

        </InfoCard>

          <InfoCard index={4} icon={<Clock3 size={16} />} title="Record Information" sub="Audit metadata">
            <InfoRow label="Employee Code" value={emp.employee_code} mono />
            <InfoRow label="Performance Rating" value={<RatingStars rating={emp.rating} size={13} />} />
            <InfoRow label="Created" value={fmtDateTime(emp.created_at)} />
            <InfoRow label="Last Updated" value={fmtDateTime(emp.updated_at)} />
          </InfoCard>
        </div>
      </div>

      {/* =============== Attached documents (+ cancellation record) ===============
          CANCELLED employees: the encrypted documents card and the Cancellation
          Record card share one row — documents on the left, the approved
          cancellation (with its signed paper) on the right — instead of
          stacking them. Every other employee keeps the full-width strip.
          View / download decrypts in memory only. */}
      {emp.status === 'cancelled' ? (
        <div className="grid gap-4 lg:grid-cols-2 lg:items-start">
          <AttachedDocsCard
            index={5}
            docs={empDocs}
            busyKind={docBusyKind}
            onOpen={(doc) => void openAttachedDoc(doc)}
            onPrint={(doc) => void printAttachedDoc(doc)}
            medicalFitness={medicalFitness}
            medicalFitnessReading={medicalFitnessReading}
            singleColumn
          />
          {cancelRecord ? (
            <CancellationRecordCard
              index={6}
              emp={emp}
              record={cancelRecord}
              isSuperAdmin={isSuperAdmin}
              onOpenPaper={() => void openCancelPaper()}
              onDownloadPaper={() => void downloadCancelPaper()}
            />
          ) : cancelRecordLoading ? (
            <InfoCard
              index={6}
              icon={<FileSignature size={16} />}
              title="Cancellation Record"
              sub="Approved cancellation & signed paper"
            >
              <div className="space-y-2.5 sm:col-span-2" aria-label="Loading cancellation record">
                <Skeleton className="h-9 rounded-lg" />
                <Skeleton className="h-9 rounded-lg" />
                <Skeleton className="h-9 rounded-lg" />
                <Skeleton className="h-[74px] rounded-xl" />
              </div>
            </InfoCard>
          ) : (
            <InfoCard
              index={6}
              icon={<FileSignature size={16} />}
              title="Cancellation Record"
              sub="Approved cancellation & signed paper"
            >
              <p className="text-sm italic text-muted-foreground sm:col-span-2">
                No approved cancellation request found for this employee.
              </p>
            </InfoCard>
          )}
        </div>
      ) : (
        /* encrypted passport / visa / Emirates ID / contract / work permit /
           medical fitness files — FULL-WIDTH strip below the two info
           columns: two document slots per row, preview & print */
        <AttachedDocsCard
          index={5}
          docs={empDocs}
          busyKind={docBusyKind}
          onOpen={(doc) => void openAttachedDoc(doc)}
          onPrint={(doc) => void printAttachedDoc(doc)}
          medicalFitness={medicalFitness}
          medicalFitnessReading={medicalFitnessReading}
        />
      )}

      {/* ============================ Track record ============================ */}
      <section className="card-glow rounded-xl border bg-card p-5 md:p-6">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <SectionTitle
            icon={<CalendarCheck size={16} />}
            title="Track Record"
            sub="Monthly timesheet — hours worked per day, per site"
          />
          <div className="flex flex-wrap items-center justify-end gap-2">
            {trLoading && <Loader2 size={14} className="animate-spin text-brand" aria-label="Loading attendance" />}
            {/* Site scope of the sheet: a static label when the employee only
                worked at one site this month, a dropdown of every worked site
                (+ the combined overall record) when there are several */}
            {trLoading || trSites === null || trTransfers === null ? (
              <Skeleton className="h-9 w-40 rounded-lg" aria-label="Loading sites" />
            ) : trWorkedSites.length > 1 ? (
              <Select value={trEffectiveSiteFilter} onValueChange={setTrSiteFilter}>
                <SelectTrigger className="h-9 w-56 bg-card" aria-label="Track record site">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={TR_SITE_ALL}>All Sites — Overall</SelectItem>
                  {trWorkedSites.map((s) => (
                    <SelectItem key={s.id} value={s.id}>
                      {s.name}{s.hours > 0 ? ` · ${fmtHours(Math.round(s.hours * 10) / 10)}h` : ''}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : (
              <span
                title="Site this employee worked at in the selected month"
                className="inline-flex h-9 max-w-[240px] items-center gap-1.5 rounded-lg border bg-card px-3 text-sm font-medium"
              >
                <MapPin size={13} className="shrink-0 text-brand" aria-hidden="true" />
                <span className="truncate">{trSingleSiteName}</span>
              </span>
            )}
            <Select
              value={MONTH_NAMES[trMonth - 1]}
              onValueChange={(m) => {
                setTrLoading(true);
                setTrSiteFilter(TR_SITE_ALL); // the site list is per month
                setTrMonth(MONTH_NAMES.indexOf(m) + 1);
              }}
            >
              <SelectTrigger className="h-9 w-32 bg-card" aria-label="Track record month">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {MONTH_NAMES.map((m) => (
                  <SelectItem key={m} value={m}>{m}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select
              value={String(trYear)}
              onValueChange={(y) => {
                setTrLoading(true);
                setTrSiteFilter(TR_SITE_ALL); // the site list is per month
                setTrYear(Number(y));
              }}
            >
              <SelectTrigger className="h-9 w-20 bg-card" aria-label="Track record year">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {selectableYears().map((y) => (
                  <SelectItem key={y} value={String(y)}>{y}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>

        <div className="mt-4">
          {trLoading ? (
            <div className="grid grid-cols-7 gap-1.5" aria-label="Loading timesheet">
              {Array.from({ length: 35 }).map((_, i) => (
                <Skeleton key={i} className="min-h-16 rounded-lg" />
              ))}
            </div>
          ) : (
            <AnimatePresence mode="wait">
              <motion.div
                key={`${trMonthKey}|${trEffectiveSiteFilter}`}
                initial={{ opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -8 }}
                transition={{ duration: 0.25, ease: EASE }}
              >
                <MonthGrid
                  year={trYear}
                  month={trMonth}
                  records={trVisibleRecords}
                  siteByDate={trWorkedSites.length > 1 && trEffectiveSiteFilter === TR_SITE_ALL ? trSiteNameByDate : undefined}
                  activeDates={trActiveDates}
                />
                <div className="mt-4 flex flex-wrap items-center gap-3 border-t pt-4">
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/25 bg-emerald-500/10 px-4 py-1.5 text-sm font-semibold text-emerald-500">
                    {trFilterSiteName ? `${trFilterSiteName} — Hours: ` : 'Total Hours: '}
                    <AnimatedCounter value={trTotals.hours} decimals={Number.isInteger(trTotals.hours) ? 0 : 1} />
                  </span>
                  <span
                    className={cn(
                      'inline-flex items-center gap-1.5 rounded-full border px-4 py-1.5 text-sm font-semibold',
                      trTotals.absents > 0
                        ? 'border-rose-500/25 bg-rose-500/10 text-rose-500'
                        : 'border-border bg-muted text-muted-foreground',
                    )}
                  >
                    {trFilterSiteName ? `${trFilterSiteName} — Absent: ` : 'Total Absent: '}
                    <AnimatedCounter value={trTotals.absents} />
                  </span>
                  <span className="ml-auto hidden text-[11px] text-muted-foreground sm:block">
                    {trWorkedSites.length > 1
                      ? (trEffectiveSiteFilter === TR_SITE_ALL
                        ? 'A = Absent · — = Not marked · site under each day'
                        : 'A = Absent · faded days = other sites')
                      : 'A = Absent · — = Not marked'}
                  </span>
                </div>
              </motion.div>
            </AnimatePresence>
          )}
        </div>
      </section>

      {/* ============================ Share dialog ============================ */}
      <Dialog open={shareOpen} onOpenChange={setShareOpen}>
        <DialogContent className={cn('sm:max-w-lg', sharePreviewActive && 'sm:max-w-3xl')}>
          <ShareDialogContent emp={emp} onPreviewChange={setSharePreviewActive} />
        </DialogContent>
      </Dialog>

      {/* ====================== Restore archived employee ======================
          Works for CANCELLED and SOFT-DELETED employees alike — nothing is
          ever erased, restore reactivates the profile and unhides records. */}
      <AlertDialog open={!!restoreTarget} onOpenChange={(o) => { if (!o) setRestoreTarget(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Restore Employee?</AlertDialogTitle>
            <AlertDialogDescription>
              <strong>{restoreTarget?.full_name}</strong> will return to the active roster with all
              their past records (attendance, salary, advances, uniforms…). Assign a site and camp
              again from Edit afterwards.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={restoring}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={restoring}
              className="bg-emerald-600 text-white hover:bg-emerald-600/90"
              onClick={async (ev) => {
                // keep the dialog open until the API answers (default closes it)
                ev.preventDefault();
                if (!restoreTarget) return;
                setRestoring(true);
                try {
                  await dataApi.restoreEmployee(restoreTarget.id);
                  toast.success('Employee restored', {
                    description: `${restoreTarget.full_name} is back on the active roster — assign a site/camp from Edit.`,
                  });
                  setRestoreTarget(null);
                } catch (err) {
                  toast.error(err instanceof Error ? err.message : 'Restore failed');
                } finally {
                  setRestoring(false);
                }
              }}
            >
              {restoring ? <Loader2 size={15} className="animate-spin" /> : <RotateCcw size={15} />}
              Restore
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* ====================== Delete employee (super admin — SOFT delete) ======================
          Nothing is permanently erased: the employee leaves every list and their
          records are hidden from view, but every row stays in the database and
          a super admin can restore them from the Employees archive at any time. */}
      <AlertDialog open={!!deleteTarget} onOpenChange={(o) => { if (!o) setDeleteTarget(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete Employee?</AlertDialogTitle>
            <AlertDialogDescription>
              <strong>{deleteTarget?.full_name}</strong> will be removed from every list and their
              attendance, warnings, fines, requests and uniform records hidden from view. This is a
              soft delete — <strong>nothing is permanently erased from the database</strong>, and a
              super admin can restore them later from the Employees page (status filter →
              Cancelled / Deleted).
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={deleting}
              className="bg-rose-600 text-white hover:bg-rose-600/90"
              onClick={async (ev) => {
                // keep the dialog open until the API answers (default closes it)
                ev.preventDefault();
                if (!deleteTarget) return;
                setDeleting(true);
                try {
                  await dataApi.deleteEmployeeCascade(deleteTarget.id);
                  toast.success('Employee deleted', {
                    description: `${deleteTarget.full_name} was removed from view — their records are kept in the database and can be restored.`,
                  });
                  setDeleteTarget(null);
                } catch (err) {
                  toast.error(err instanceof Error ? err.message : 'Delete failed');
                } finally {
                  setDeleting(false);
                }
              }}
            >
              {deleting ? <Loader2 size={15} className="animate-spin" /> : <Trash2 size={15} />}
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* ====================== Request deletion (admin) ======================
          Normal admins never delete directly — their request moves the employee
          to "Pending Deletion" until a super admin approves or rejects it. */}
      <Dialog open={!!requestDeleteTarget} onOpenChange={(o) => { if (!o) setRequestDeleteTarget(null); }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Request Employee Deletion</DialogTitle>
            <DialogDescription>
              <strong>{requestDeleteTarget?.full_name}</strong> will be marked as “Pending Deletion”
              until a super admin approves or rejects the request. Nothing is erased — approval
              archives the employee and every record stays in the database.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            <Label>Reason</Label>
            <Textarea
              value={requestReason}
              onChange={(e) => setRequestReason(e.target.value)}
              placeholder="Why should this employee be removed?"
              rows={3}
            />
          </div>
          <div className="flex justify-end gap-2 pt-1">
            <Button variant="outline" disabled={requesting} onClick={() => setRequestDeleteTarget(null)}>Cancel</Button>
            <Button
              className="bg-rose-600 font-semibold text-white hover:bg-rose-600/90"
              disabled={requesting}
              onClick={async () => {
                if (!requestDeleteTarget) return;
                setRequesting(true);
                try {
                  await dataApi.requestEmployeeDeletion(requestDeleteTarget.id, requestReason.trim() || null);
                  toast.success('Deletion requested', { description: 'A super admin will review this request.' });
                  setRequestDeleteTarget(null);
                  setRequestReason('');
                } catch (err) {
                  toast.error(err instanceof Error ? err.message : 'Request failed');
                } finally {
                  setRequesting(false);
                }
              }}
            >
              {requesting ? <Loader2 size={14} className="mr-1 animate-spin" /> : null}
              Submit Request
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      {/* decrypted document preview (PDF zoom viewer / image lightbox) */}
      {docPreview && (
        <EmployeeDocViewer
          name={docPreview.name}
          ext={docPreview.ext}
          url={docPreview.url}
          onClose={closeDocPreview}
        />
      )}
    </motion.div>
  );
}
