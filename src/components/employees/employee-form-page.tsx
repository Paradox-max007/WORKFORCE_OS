'use client';

// ============================================================================
// PULSE Workforce OS — Dedicated Add / Edit Employee page
// ----------------------------------------------------------------------------
// Replaces the old cramped modal:
//  • full-width sectioned layout (no clustered/overlaid camp fields)
//  • manual Employee ID — leave blank to auto-generate, type one to use it
//  • Team Leader toggle that can be switched ON and OFF again
//  • Back button returns to where you came from (list or details page)
//  • creating an employee navigates to the Employee Management page
// ============================================================================

import { useEffect, useMemo, useRef, useState } from 'react';
import { motion } from 'framer-motion';
import { toast } from 'sonner';
import {
  ArrowLeft, Building2, Clock, CreditCard, Crown, Eye, FileSignature, GitBranch,
  HardHat, HeartPulse, IdCard, ImagePlus, Loader2, Plane, Plus, Save, Stamp, Tent,
  Trash2, Undo2, Upload, UserRound, Wrench, type LucideIcon,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Skeleton } from '@/components/ui/skeleton';
import { NationalitySelect } from '@/components/shared/nationality-select';
import { PhoneInput } from '@/components/shared/phone-input';
import { EmployeeBulkUploadDialog } from '@/components/employees/employee-bulk-upload-dialog';
import { RatingStars } from '@/components/shared/primitives';
import { EmployeeDocViewer } from '@/components/employees/employee-doc-viewer';
import { aiProxyHeaders } from '@/lib/ai/client';
import { assertSafeUpload } from '@/lib/file-guard';
import { dataApi, isDemoMode } from '@/lib/data';
import { db as demoDb } from '@/lib/data/demo-store';
import {
  EMPLOYEE_DOC_ACCEPT, EMPLOYEE_DOC_KINDS, MAX_EMPLOYEE_DOC_SIZE, deleteEmployeeDoc,
  docKindLabel, employeeDocUrl, listEmployeeDocs, uploadEmployeeDoc,
  type EmployeeDoc, type EmployeeDocKind,
} from '@/lib/files/employee-docs';
import {
  extractDocumentFields, passportStatusFromExpiry,
  type DocExtractAiOptions, type ExtractedDocFields,
} from '@/lib/files/doc-extract';
import { extractMedicalFitness } from '@/lib/files/medical-fitness';
import { fmtDate, initials } from '@/lib/format';
import { cn } from '@/lib/utils';
import {
  EXPERIENCE_TIERS, SALARY_ROLES, type BranchWithCount, type CampWithCount, type CardType, type Company,
  type DocumentStatus, type EmployeeInput, type EmployeeVM, type ExperienceTier,
  type PaymentType, type SalaryRole, type SiteWithCount, type Trade, type TradeRateInput,
} from '@/lib/types';
import { useAppStore } from '@/store/app-store';
import { useAuthStore } from '@/store/auth-store';
import { useSettingsStore } from '@/store/settings-store';

const EMPTY_FORM: EmployeeInput = {
  full_name: '', employee_code: null, nationality: null, date_of_birth: null,
  phone: null, email: null, address: null, emergency_contact: null,
  position: null, join_date: null, company_name: null,
  passport_number: null, passport_status: null, id_number: null, id_status: null,
  current_site_id: null, camp_id: null, camp_block: null, camp_room: null,
  photo: null, is_team_leader: false, team_leader_site_id: null,
  trade_id: null, salary_role: 'standard',
};

const DOC_STATUSES: { value: DocumentStatus; label: string; cls: string }[] = [
  { value: 'Valid', label: 'Valid', cls: 'text-emerald-500' },
  { value: 'Expired', label: 'Expired', cls: 'text-rose-500' },
  { value: 'N/A', label: 'N/A', cls: 'text-zinc-400' },
];

const nullify = (v: string | null | undefined): string | null => (v && v.trim() !== '' ? v.trim() : null);

// ---------------------------------------------------------------------------
// Inline trade creation dialog (spec §7): create a trade WITH its six rate
// cells without leaving the employee form — the new trade is selected
// automatically on save.
// ---------------------------------------------------------------------------
function NewTradeDialog({ open, onOpenChange, onCreated, branches, defaultBranchId, isSuperAdmin }: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  onCreated: (trade: Trade) => void;
  /** branches the viewer may own trades in (granted branches for a normal
   *  admin; every branch for a super admin) */
  branches: BranchWithCount[];
  /** pre-selection (the employee form's current branch pick) */
  defaultBranchId: string | null;
  isSuperAdmin: boolean;
}) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [branchId, setBranchId] = useState<string>('__shared__');
  const [rates, setRates] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);

  // pick up the form's branch every time the dialog opens
  useEffect(() => {
    if (open) {
      const fromForm = defaultBranchId && branches.some((b) => b.id === defaultBranchId)
        ? defaultBranchId
        : null;
      setBranchId(fromForm ?? (isSuperAdmin ? '__shared__' : branches[0]?.id ?? '__shared__'));
    }
  }, [open, defaultBranchId, branches, isSuperAdmin]);

  const cellKey = (role: SalaryRole, tier: ExperienceTier): string => `${role}:${tier}`;
  const filled = Object.values(rates).filter((v) => v.trim() !== '' && Number.isFinite(Number(v)) && Number(v) >= 0).length;
  const allSix = filled >= 6;
  /** null = the shared All-Branches book (super admin only) */
  const ownerBranchId = branchId === '__shared__' ? null : branchId;

  const submit = async (): Promise<void> => {
    if (!name.trim()) { toast.error('Trade name is required'); return; }
    if (!isSuperAdmin && ownerBranchId === null) {
      toast.error('Pick one of your granted branches for this trade');
      return;
    }
    if (!allSix) {
      toast.error('Configure all six rate cells', {
        description: '3 salary roles × 2 experience tiers — a trade without rates cannot price salary.',
      });
      return;
    }
    setSaving(true);
    try {
      const payload: TradeRateInput[] = SALARY_ROLES.flatMap((role) =>
        EXPERIENCE_TIERS.map((tier) => ({
          salary_role: role.value,
          experience_tier: tier.value,
          hourly_rate: Number(rates[cellKey(role.value, tier.value)]),
        })));
      const trade = await dataApi.createTrade({
        name: name.trim(), description: description.trim() || null,
        branch_id: ownerBranchId, is_active: true, rates: payload,
      });
      toast.success('Trade created & selected', {
        description: ownerBranchId === null
          ? `${trade.name} joins the shared All-Branches book.`
          : `${trade.name} joins the ${branches.find((b) => b.id === ownerBranchId)?.name ?? 'selected'} branch book.`,
      });
      setName(''); setDescription(''); setRates({});
      onOpenChange(false);
      onCreated(trade);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to create trade');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(v) => { if (!saving) onOpenChange(v); }}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><Wrench size={16} className="text-brand" /> Add New Trade</DialogTitle>
          <DialogDescription>
            All six rate cells (3 salary roles × 2 experience tiers) must be configured — the new
            trade is selected automatically once saved.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-2">
              <Label>Trade Name *</Label>
              <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Scaffolder" className="h-11" />
            </div>
            <div className="space-y-2">
              <Label>Branch *</Label>
              <Select value={branchId} onValueChange={setBranchId}>
                <SelectTrigger className="h-11 bg-card" aria-label="Owning branch"><SelectValue /></SelectTrigger>
                <SelectContent>
                  {isSuperAdmin && (
                    <SelectItem value="__shared__">All Branches (shared)</SelectItem>
                  )}
                  {branches.map((b) => (
                    <SelectItem key={b.id} value={b.id}>{b.name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
          <div className="space-y-2">
            <Label>Description</Label>
            <Input value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Optional" className="h-11" />
          </div>
          <div className="overflow-hidden rounded-xl border">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b bg-muted/40">
                  <th className="px-3 py-2 text-left text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">Role / Tier</th>
                  {EXPERIENCE_TIERS.map((t) => (
                    <th key={t.value} className="px-3 py-2 text-right text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">{t.label}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {SALARY_ROLES.map((role) => (
                  <tr key={role.value} className="border-b last:border-0">
                    <td className="px-3 py-2 text-xs font-medium">{role.label}</td>
                    {EXPERIENCE_TIERS.map((tier) => (
                      <td key={tier.value} className="px-3 py-2">
                        <Input
                          type="number" min={0} step="0.25" inputMode="decimal"
                          className="h-9 bg-card text-right font-mono" placeholder="AED/h"
                          value={rates[cellKey(role.value, tier.value)] ?? ''}
                          onChange={(e) => setRates({ ...rates, [cellKey(role.value, tier.value)]: e.target.value })}
                          aria-label={`${role.label} ${tier.label} rate`}
                        />
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className={cn('text-xs', allSix ? 'text-emerald-500' : 'text-muted-foreground')}>
            {allSix ? 'All rate cells configured.' : `${filled}/6 rate cells configured.`}
          </p>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={saving}>Cancel</Button>
          <Button onClick={submit} disabled={saving} className="brand-gradient font-semibold text-white">
            {saving ? <Loader2 size={15} className="mr-1 animate-spin" /> : <Plus size={15} className="mr-1" />}
            Save & Select
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// client-side photo compression (max 300px, JPEG 0.8) — same as before
function compressPhoto(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const img = new window.Image();
      img.onload = () => {
        const scale = Math.min(1, 300 / Math.max(img.width, img.height));
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(img.width * scale);
        canvas.height = Math.round(img.height * scale);
        const ctx = canvas.getContext('2d');
        if (!ctx) return reject(new Error('Canvas unavailable'));
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL('image/jpeg', 0.8));
      };
      img.onerror = () => reject(new Error('Invalid image'));
      img.src = reader.result as string;
    };
    reader.onerror = () => reject(new Error('Failed to read file'));
    reader.readAsDataURL(file);
  });
}

/** One titled card section of the form. */
function FormSection({ icon, title, hint, children, className }: {
  icon: React.ReactNode;
  title: string;
  hint?: string;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <motion.section
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.35, ease: [0.22, 1, 0.36, 1] }}
      className={cn('card-glow rounded-2xl border bg-card p-5 md:p-6', className)}
    >
      <div className="mb-4 flex items-center gap-2.5">
        <span className="flex size-8 items-center justify-center rounded-lg bg-brand/10 text-brand">{icon}</span>
        <div>
          <h2 className="text-sm font-semibold">{title}</h2>
          {hint && <p className="text-[11px] text-muted-foreground">{hint}</p>}
        </div>
      </div>
      {children}
    </motion.section>
  );
}

// ---------------------------------------------------------------------------
// One attached-document slot (Passport / Visa / Emirates ID / Contract /
// Work Permit / Medical Fitness) — upload & auto-fill, preview, replace and
// remove. Changes are staged; the encrypted vault is written when the employee
// form saves.
// ---------------------------------------------------------------------------
const DOC_SLOT_META: Record<EmployeeDocKind, { icon: LucideIcon; cls: string }> = {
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

function DocSlotCard({
  kind, hint, existing, stagedFile, markedRemoved, extracting, filledLabels,
  onPick, onRemoveStaged, onMarkRemoved, onUndoRemove, onPreview,
}: {
  kind: EmployeeDocKind;
  hint: string;
  existing: EmployeeDoc | undefined;
  stagedFile: File | null;
  markedRemoved: boolean;
  extracting: boolean;
  filledLabels: string[] | undefined;
  onPick: (file: File) => void;
  onRemoveStaged: () => void;
  onMarkRemoved: () => void;
  onUndoRemove: () => void;
  onPreview: () => void;
}) {
  const meta = DOC_SLOT_META[kind];
  const inputRef = useRef<HTMLInputElement>(null);
  const Icon = meta.icon;
  const hasDoc = !!stagedFile || (!!existing && !markedRemoved);

  return (
    <div
      className={cn(
        'flex flex-col gap-2.5 rounded-xl border p-3.5',
        hasDoc ? 'border-border bg-card' : 'border-dashed border-border/80 bg-card/50',
        markedRemoved && 'opacity-70',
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
          if (f) onPick(f);
        }}
      />
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <div className={cn('flex size-9 shrink-0 items-center justify-center rounded-lg', meta.cls)}>
            <Icon size={17} />
          </div>
          <div className="min-w-0">
            <p className="text-[13px] font-semibold">{docKindLabel(kind)}</p>
            <p className="text-[10.5px] leading-tight text-muted-foreground">{hint}</p>
          </div>
        </div>
        {extracting && <Loader2 size={14} className="mt-1 shrink-0 animate-spin text-brand" />}
      </div>

      {extracting ? (
        <p className="rounded-lg border border-brand/20 bg-brand/5 px-2.5 py-2 text-[11px] text-muted-foreground">
          Reading the document — filling in what it recognises…
        </p>
      ) : stagedFile ? (
        <div className="min-w-0 rounded-lg border border-emerald-500/25 bg-emerald-500/[0.06] px-2.5 py-2">
          <p className="truncate text-[11px] font-medium" title={stagedFile.name}>{stagedFile.name}</p>
          <p className="text-[10.5px] text-muted-foreground">
            {fmtDocSize(stagedFile.size)} · new upload{existing ? ' — replaces the current file on save' : ''}
          </p>
        </div>
      ) : existing ? (
        markedRemoved ? (
          <div className="rounded-lg border border-rose-500/25 bg-rose-500/[0.06] px-2.5 py-2">
            <p className="text-[11px] font-medium text-rose-500">Removed — deleted when you save</p>
          </div>
        ) : (
          <div className="min-w-0 rounded-lg border border-border/70 bg-background/60 px-2.5 py-2">
            <p className="truncate text-[11px] font-medium" title={existing.name}>{existing.name}</p>
            <p className="text-[10.5px] text-muted-foreground">
              {fmtDocSize(existing.size)} · encrypted · {existing.updatedAt ? existing.updatedAt.slice(0, 10) : ''}
            </p>
          </div>
        )
      ) : (
        <p className="text-[10.5px] text-muted-foreground">Not attached yet — optional.</p>
      )}

      {filledLabels && filledLabels.length > 0 && (
        <p className="text-[10.5px] leading-tight text-emerald-600 dark:text-emerald-400">
          Auto-filled: {filledLabels.join(', ')}
        </p>
      )}

      <div className="mt-auto flex flex-wrap gap-1.5">
        {!markedRemoved && (
          <Button
            type="button" size="sm" variant="outline" className="h-7 gap-1 px-2 text-[11px]"
            onClick={() => inputRef.current?.click()}
            disabled={extracting}
          >
            <Upload size={12} /> {hasDoc ? 'Replace' : 'Upload'}
          </Button>
        )}
        {hasDoc && !markedRemoved && (
          <Button
            type="button" size="sm" variant="outline" className="h-7 gap-1 px-2 text-[11px]"
            onClick={onPreview}
            disabled={extracting}
          >
            <Eye size={12} /> Preview
          </Button>
        )}
        {stagedFile && (
          <Button
            type="button" size="sm" variant="outline" className="h-7 gap-1 px-2 text-[11px]"
            onClick={onRemoveStaged}
            disabled={extracting}
          >
            <Undo2 size={12} /> Unstage
          </Button>
        )}
        {existing && !stagedFile && !markedRemoved && (
          <Button
            type="button" size="sm" variant="outline"
            className="h-7 gap-1 px-2 text-[11px] hover:border-rose-500/40 hover:bg-rose-500/10 hover:text-rose-500"
            onClick={onMarkRemoved}
            disabled={extracting}
          >
            <Trash2 size={12} /> Remove
          </Button>
        )}
        {markedRemoved && (
          <Button
            type="button" size="sm" variant="outline" className="h-7 gap-1 px-2 text-[11px]"
            onClick={onUndoRemove}
          >
            <Undo2 size={12} /> Undo
          </Button>
        )}
      </div>
    </div>
  );
}

export function EmployeeFormPage() {
  const mode = useAppStore((s) => s.employeeFormMode);
  const employeeId = useAppStore((s) => s.employeeFormId);
  const returnTo = useAppStore((s) => s.employeeFormReturnTo);
  const navigateToEmployees = useAppStore((s) => s.navigateToEmployees);
  const navigateToEmployeeDetails = useAppStore((s) => s.navigateToEmployeeDetails);
  const user = useAuthStore((s) => s.user);
  const isSuperAdmin = user?.role === 'super_admin';

  const isEdit = mode === 'edit' && !!employeeId;

  const [form, setForm] = useState<EmployeeInput>(EMPTY_FORM);
  const [existingCode, setExistingCode] = useState<string | null>(null);
  // historical opening balance as raw text ('' = blank) — parsed at submit so
  // half-typed decimals never break the form state
  const [openingHours, setOpeningHours] = useState('');
  // trades for the dropdown + inline creation dialog
  const [trades, setTrades] = useState<(Trade & { current_rates: unknown[] })[]>([]);
  const [tradeDialogOpen, setTradeDialogOpen] = useState(false);
  const [loading, setLoading] = useState(isEdit);
  const [saving, setSaving] = useState(false);
  const [allEmployees, setAllEmployees] = useState<EmployeeVM[]>([]);
  const [sites, setSites] = useState<SiteWithCount[] | null>(null);
  // branch-wise assignment — super admins pick ANY branch (then only its sites
  // are offered); normal admins are limited to THEIR granted branches, so an
  // employee they add always lands in their assigned branch
  const [branches, setBranches] = useState<BranchWithCount[] | null>(null);
  const [branchSel, setBranchSel] = useState<string>('all');
  const [assignedSiteIds, setAssignedSiteIds] = useState<Set<string> | null>(null);
  const [camps, setCamps] = useState<CampWithCount[] | null>(null);
  const [companies, setCompanies] = useState<Company[]>([]);
  const [newSiteName, setNewSiteName] = useState<string | null>(null);
  const [addingSite, setAddingSite] = useState(false);
  const [newCompanyName, setNewCompanyName] = useState<string | null>(null);
  const [addingCompany, setAddingCompany] = useState(false);
  // ---- payment method (Documents section — same editor as the details page) --
  const [cardTypes, setCardTypes] = useState<CardType[]>([]);
  const [paymentType, setPaymentType] = useState<PaymentType | null>(null);
  const [cardTypeId, setCardTypeId] = useState<string>('none');
  const [newCardName, setNewCardName] = useState<string | null>(null);
  const [addingCard, setAddingCard] = useState(false);
  /** payment values loaded from the employee being edited — the form only
   *  saves the payment method back when the user actually changes them */
  const initialPayment = useRef<{ type: PaymentType | null; cardId: string | null }>({ type: null, cardId: null });
  const fileInputRef = useRef<HTMLInputElement>(null);

  // ---- attached document files (passport / visa / Emirates ID / contract /
  //  work permit / medical fitness) ----------------------------------------
  // Changes are STAGED here and written to the encrypted vault only when the
  // employee saves — canceling the form leaves the vault untouched.
  const [existingDocs, setExistingDocs] = useState<Partial<Record<EmployeeDocKind, EmployeeDoc>>>({});
  const [docSlots, setDocSlots] = useState<Record<EmployeeDocKind, { file: File | null; remove: boolean }>>({
    passport: { file: null, remove: false },
    visa: { file: null, remove: false },
    emirates_id: { file: null, remove: false },
    contract: { file: null, remove: false },
    work_permit: { file: null, remove: false },
    medical_fitness: { file: null, remove: false },
  });
  /** the slot currently being read for auto-fill (spinner) */
  const [docBusy, setDocBusy] = useState<EmployeeDocKind | null>(null);
  /** per-slot labels of the fields the auto-fill populated */
  const [docFilled, setDocFilled] = useState<Partial<Record<EmployeeDocKind, string[]>>>({});
  const [docPreview, setDocPreview] = useState<{ name: string; ext: string; url: string } | null>(null);

  const settings = useSettingsStore((s) => s.settings);

  // ---- bulk upload (Excel / CSV / JSON) — offered on the Add page ------
  const [bulkOpen, setBulkOpen] = useState(false);

  // ---- load reference data (+ the employee being edited) ----------------------
  // Runs ONCE per mount: re-fetching on realtime changes would wipe the user's
  // in-progress form. The page remounts on every visit (view key changes), so
  // data is always fresh when the form opens.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [emps, sts, cps, trs, cmps, cards, brs] = await Promise.all([
          dataApi.listEmployees(),
          dataApi.listSites(),
          dataApi.listCamps(),
          dataApi.listTrades().catch(() => []),
          dataApi.listCompanies().catch(() => [] as Company[]),
          dataApi.listCardTypes().catch(() => [] as CardType[]),
          // branches: every branch for super admins, only the GRANTED ones for
          // normal admins
          dataApi.listBranches().catch(() => [] as BranchWithCount[]),
        ]);
        if (cancelled) return;
        setAllEmployees(emps);
        setSites(sts);
        setCamps(cps);
        setTrades(trs);
        setCompanies(cmps);
        setCardTypes(cards);
        setBranches(brs);
        // normal admins: a NEW employee defaults to their first granted branch,
        // and their directly assigned sites (Site Access) join the scope
        if (!isSuperAdmin) {
          if (!isEdit) setBranchSel(brs[0]?.id ?? 'all');
          try {
            const ids = await dataApi.getSiteAssignments((user as { id: string }).id);
            if (!cancelled) setAssignedSiteIds(new Set(ids));
          } catch {
            if (!cancelled) setAssignedSiteIds(new Set());
          }
        }
        if (isEdit && employeeId) {
          const emp = emps.find((e) => e.id === employeeId);
          if (!emp) {
            toast.error('Employee not found');
            navigateToEmployees();
            return;
          }
          // preselect the employee's branch — the EXPLICIT saved pick first,
          // then the branch that owns the current site (super admin); a
          // normal admin starts from their own granted branches
          const empBranch = emp.branch_id
            ?? sts.find((s) => s.id === emp.current_site_id)?.branch_id
            ?? null;
          if (isSuperAdmin) {
            setBranchSel(empBranch ?? 'all');
          } else {
            setBranchSel(
              empBranch && brs.some((b) => b.id === empBranch)
                ? empBranch
                : brs[0]?.id ?? 'all',
            );
          }
          setExistingCode(emp.employee_code);
          setOpeningHours(emp.opening_hours ? String(emp.opening_hours) : '');
          setPaymentType(emp.payment_type);
          setCardTypeId(emp.card_type_id ?? 'none');
          initialPayment.current = { type: emp.payment_type, cardId: emp.card_type_id ?? null };
          setForm({
            full_name: emp.full_name,
            employee_code: null,
            nationality: emp.nationality,
            date_of_birth: emp.date_of_birth,
            phone: emp.phone,
            email: emp.email,
            address: emp.address,
            emergency_contact: emp.emergency_contact,
            position: emp.position,
            join_date: emp.join_date,
            company_name: emp.company_name,
            passport_number: emp.passport_number,
            passport_status: emp.passport_status,
            id_number: emp.id_number,
            id_status: emp.id_status,
            current_site_id: emp.current_site_id,
            camp_id: emp.camp_id,
            camp_block: emp.camp_block,
            camp_room: emp.camp_room,
            photo: emp.photo,
            is_team_leader: emp.is_team_leader,
            team_leader_site_id: emp.team_leader_site_id,
            trade_id: emp.trade_id ?? null,
            salary_role: emp.salary_role ?? 'standard',
          });
          // existing encrypted documents (passport / visa / Emirates ID /
          // contract) — best effort: a vault/listing failure just leaves the
          // slots empty
          listEmployeeDocs(employeeId)
            .then((docs) => {
              if (cancelled) return;
              const byKind: Partial<Record<EmployeeDocKind, EmployeeDoc>> = {};
              docs.forEach((d) => { byKind[d.kind] = d; });
              setExistingDocs(byKind);
            })
            .catch(() => { /* slots simply show as empty */ });
        }
      } catch (err) {
        if (!cancelled) toast.error(err instanceof Error ? err.message : 'Failed to load');
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, []);

  const activeSites = useMemo(() => (sites ?? []).filter((s) => s.is_active), [sites]);
  const activeCamps = useMemo(() => (camps ?? []).filter((c) => c.is_active), [camps]);
  // branch-owned trade books: the shared All-Branches book fits everyone; a
  // branch-specific trade is offered only when its branch is the one picked
  // above (the employee joins that branch's site — the books never mix)
  const branchNameOfId = useMemo(
    () => new Map((branches ?? []).map((b) => [b.id, b.name] as const)),
    [branches],
  );
  const activeTrades = useMemo(() => {
    const inScope = trades.filter((t) =>
      t.is_active && (t.branch_id === null || (branchSel !== 'all' && t.branch_id === branchSel)));
    // keep the employee's STORED trade selectable while editing (a stored
    // trade is never silently dropped — it keeps pricing until changed)
    if (mode === 'edit' && form.trade_id) {
      const stored = trades.find((t) => t.id === form.trade_id);
      if (stored && !inScope.some((t) => t.id === stored.id)) inScope.unshift(stored);
    }
    return inScope;
  }, [trades, branchSel, mode, form.trade_id]);
  /** dropdown label — branch books carry their branch so the same trade name
   *  from different books stays unambiguous */
  const tradeLabel = (t: Trade): string =>
    t.branch_id === null || t.branch_id === branchSel
      ? t.name
      : `${t.name} · ${branchNameOfId.get(t.branch_id) ?? 'another branch'}`;

  // EFFECTIVE site scope for normal admins: the sites of their granted
  // branches PLUS any directly assigned sites (Admin Management → Site
  // Access). null = unrestricted (super admin). A normal admin can therefore
  // only place employees inside their own branch.
  const effectiveSiteIds = useMemo<Set<string> | null>(() => {
    if (isSuperAdmin) return null;
    const set = new Set(assignedSiteIds ?? []);
    const granted = new Set((branches ?? []).map((b) => b.id));
    (sites ?? []).forEach((s) => {
      if (s.branch_id && granted.has(s.branch_id)) set.add(s.id);
    });
    return set;
  }, [isSuperAdmin, assignedSiteIds, branches, sites]);

  // sites offered in the form — narrowed by the branch pick and by the
  // admin's effective scope; the employee's current/lead sites always stay
  // selectable while editing (never silently drop a stored value)
  const branchSiteOptions = useMemo(() => {
    let list = activeSites;
    if (branchSel !== 'all') list = list.filter((s) => (s.branch_id ?? null) === branchSel);
    if (effectiveSiteIds) list = list.filter((s) => effectiveSiteIds.has(s.id));
    const keep = (id: string | null) => {
      if (!id || list.some((s) => s.id === id)) return;
      const found = (sites ?? []).find((s) => s.id === id);
      if (found) list = [found, ...list];
    };
    keep(form.current_site_id);
    keep(form.team_leader_site_id);
    return list;
  }, [activeSites, branchSel, effectiveSiteIds, sites, form.current_site_id, form.team_leader_site_id]);

  // bulk upload scope — the same effective sites the manual form offers
  // (granted branches + directly assigned sites for normal admins)
  const bulkSites = useMemo(() => {
    let list = activeSites;
    if (effectiveSiteIds) list = list.filter((s) => effectiveSiteIds.has(s.id));
    return list;
  }, [activeSites, effectiveSiteIds]);

  // manual Employee IDs in a bulk file must never collide with the roster
  const bulkCodes = useMemo(
    () => allEmployees.map((e) => e.employee_code.toLowerCase()),
    [allEmployees],
  );

  // ---- navigation ---------------------------------------------------------------
  const goBack = () => {
    if (returnTo === 'employee_details' && employeeId) navigateToEmployeeDetails(employeeId);
    else navigateToEmployees();
  };

  // ---- inline new site ------------------------------------------------------------
  const pickSite = (v: string) => {
    if (v === '__add_new') {
      setNewSiteName('');
      return;
    }
    setNewSiteName(null);
    setForm((f) => ({ ...f, current_site_id: v === 'none' ? null : v }));
  };
  // ---- inline new company (companies live in their own table) ----------------
  const pickCompany = (v: string) => {
    if (v === '__add_new') {
      setNewCompanyName('');
      return;
    }
    setNewCompanyName(null);
    setForm((f) => ({ ...f, company_name: v === 'none' ? null : v }));
  };

  const addCompanyInline = async () => {
    if (!newCompanyName?.trim()) return;
    setAddingCompany(true);
    try {
      const company = await dataApi.createCompany(newCompanyName.trim());
      toast.success('Company created', { description: company.name });
      setCompanies((prev) => [...prev, company]);
      setForm((f) => ({ ...f, company_name: company.name }));
      setNewCompanyName(null);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to create company');
    } finally {
      setAddingCompany(false);
    }
  };

  const addSiteInline = async () => {
    if (!newSiteName?.trim()) return;
    setAddingSite(true);
    try {
      // a branch is selected → the new site joins that branch, so a normal
      // admin's inline sites stay inside their own branch
      const site = await dataApi.createSite(
        newSiteName.trim(), null, null, null,
        branchSel !== 'all' ? branchSel : null,
      );
      toast.success('Site created', { description: site.name });
      setForm((f) => ({ ...f, current_site_id: site.id }));
      setNewSiteName(null);
      // refresh counts for the site select
      setSites(await dataApi.listSites());
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to create site');
    } finally {
      setAddingSite(false);
    }
  };

  // ---- inline new card type (card types live in their own table) ------------
  const pickCardType = (v: string) => {
    if (v === '__add_new') {
      setNewCardName('');
      return;
    }
    setNewCardName(null);
    setCardTypeId(v);
  };

  const addCardTypeInline = async () => {
    if (!newCardName?.trim()) return;
    setAddingCard(true);
    try {
      const cardType = await dataApi.createCardType(newCardName.trim());
      toast.success('Card type created', { description: cardType.name });
      setCardTypes((prev) => [...prev, cardType].sort((a, b) => a.name.localeCompare(b.name)));
      setCardTypeId(cardType.id);
      setNewCardName(null);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to create card type');
    } finally {
      setAddingCard(false);
    }
  };

  // ---- photo ----------------------------------------------------------------------
  const handlePhoto = async (file: File | undefined) => {
    if (!file) return;
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) {
      toast.error('Only JPEG, PNG or WebP images are allowed');
      return;
    }
    if (file.size > 10 * 1024 * 1024) {
      toast.error('Image is too large (max 10MB)');
      return;
    }
    try {
      // virus / malware screening — the content must match the image signature
      await assertSafeUpload(file, { kind: 'image', maxBytes: 10 * 1024 * 1024, expectedExts: ['jpg', 'jpeg', 'png', 'webp'] });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'The file did not pass the security scan');
      return;
    }
    try {
      const photo = await compressPhoto(file);
      setForm((f) => ({ ...f, photo }));
    } catch {
      toast.error('Failed to process image');
    }
  };

  // ---- attached document files (encrypted vault + auto-fill) --------------------
  /** AI connection for reading documents — the org-wide one from Site Settings
   *  (demo mode carries the raw key from the local demo store). */
  const docAiOptions = (): DocExtractAiOptions => ({
    enabled: settings.ai_enabled
      && settings.ai_api_key_masked !== ''
      && !!settings.ai_base_url
      && !!settings.ai_model,
    baseUrl: settings.ai_base_url,
    model: settings.ai_model,
    ...(isDemoMode ? { apiKey: demoDb.siteSettings.ai_api_key } : {}),
  });

  /** Merge extracted fields into the form — only EMPTY fields are filled so a
   *  re-upload never clobbers what the admin already typed. Returns the labels
   *  that were actually applied (for the toast + slot chip). An Emirates ID
   *  upload drives id_status, passport/visa/contract drive passport_status; a
   *  work permit or medical fitness paper carries no status pill of its own. */
  const applyExtractedFields = (fields: ExtractedDocFields, kind: EmployeeDocKind): string[] => {
    const labels: string[] = [];
    const next = { ...form };
    const put = (key: keyof EmployeeInput, value: string | null, label: string): void => {
      if (!value) return;
      const current = next[key] as unknown;
      if (typeof current === 'string' && current.trim() !== '') return;
      (next as unknown as Record<string, unknown>)[key] = value;
      labels.push(label);
    };
    put('full_name', fields.full_name, 'full name');
    put('nationality', fields.nationality, 'nationality');
    put('date_of_birth', fields.date_of_birth, 'date of birth');
    put('passport_number', fields.passport_number, 'passport number');
    put('id_number', fields.id_number, 'ID number');
    put('position', fields.position, 'position');
    put('join_date', fields.join_date, 'join date');
    const status = passportStatusFromExpiry(fields.passport_expiry);
    if (status) {
      if (kind === 'emirates_id') {
        if (!next.id_status) {
          next.id_status = status;
          labels.push('ID status');
        }
      } else if (kind !== 'work_permit' && kind !== 'medical_fitness' && !next.passport_status) {
        next.passport_status = status;
        labels.push('passport status');
      }
    }
    if (labels.length > 0) setForm(next);
    return labels;
  };

  const handleDocPick = async (kind: EmployeeDocKind, file: File | undefined): Promise<void> => {
    if (!file) return;
    const ext = (/\.([a-z0-9]+)$/i.exec(file.name.trim())?.[1] ?? '').toLowerCase();
    if (!['pdf', 'jpg', 'jpeg', 'png', 'webp'].includes(ext)) {
      toast.error('Only PDF, JPG, PNG or WebP files can be attached');
      return;
    }
    if (file.size > MAX_EMPLOYEE_DOC_SIZE) {
      toast.error(`File is too large (${(file.size / 1024 / 1024).toFixed(1)} MB) — the limit is 15 MB`);
      return;
    }
    // virus / malware screening — real signature verification + active-content
    // checks (macro-free for Excel-style payloads, script-free PDFs, true images)
    try {
      await assertSafeUpload(file, {
        kind: ext === 'pdf' ? 'pdf' : 'image',
        maxBytes: MAX_EMPLOYEE_DOC_SIZE,
        expectedExts: ['pdf', 'jpg', 'jpeg', 'png', 'webp'],
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'The file did not pass the security scan');
      return;
    }
    // stage the file; applied to the encrypted vault on Save
    setDocSlots((s) => ({ ...s, [kind]: { file, remove: false } }));
    setDocBusy(kind);
    try {
      const headers = await aiProxyHeaders();
      const ai = docAiOptions();
      // Medical Fitness papers are read TWICE: the generic reader fills the
      // identity fields it recognises (name / nationality / position /
      // passport), and the dedicated reader pulls the ISSUANCE DATE — the
      // official joining date is the very next day after the paper was
      // issued, and the 6-month salary increment counts from that date, so
      // it deliberately OVERRIDES whatever join date was typed before.
      const [result, medical] = await Promise.all([
        extractDocumentFields(file, ai, headers),
        kind === 'medical_fitness' ? extractMedicalFitness(file, ai, headers) : Promise.resolve(null),
      ]);
      const labels = applyExtractedFields(result.fields, kind);
      if (medical) {
        if (medical.issuedDate && medical.joinDate) {
          setForm((f) => ({ ...f, join_date: medical.joinDate }));
          labels.push('official join date');
          setDocFilled((f) => ({ ...f, [kind]: labels }));
          toast.success('Medical Fitness certificate read', {
            description: `Issued ${fmtDate(medical.issuedDate)} — official joining date set to ${fmtDate(medical.joinDate)} (issue + 1 day). The 6-month salary increment counts from the official joining date.`,
          });
        } else {
          setDocFilled((f) => ({ ...f, [kind]: labels }));
          toast.warning('Medical Fitness attached — issuance date not recognised', {
            description: medical.note
              ?? 'Set the Join Date manually to the day after the paper\u2019s issue date — it anchors the 6-month salary increment.',
          });
        }
      } else {
        setDocFilled((f) => ({ ...f, [kind]: labels }));
        if (labels.length > 0) {
          toast.success(`${docKindLabel(kind)} attached — auto-filled ${labels.join(', ')}`, {
            description: result.note ?? 'Review the filled fields and complete the rest.',
          });
        } else {
          toast.info(`${docKindLabel(kind)} attached`, {
            description: result.note ?? 'No new fields could be read from this document.',
          });
        }
      }
    } catch (err) {
      toast.warning(`${docKindLabel(kind)} attached, but the auto-fill failed`, {
        description: err instanceof Error ? err.message : undefined,
      });
    } finally {
      setDocBusy(null);
    }
  };

  /** Preview one slot — the staged file directly, or the stored document
   *  decrypted on the fly. */
  const openDocPreview = async (kind: EmployeeDocKind): Promise<void> => {
    const slot = docSlots[kind];
    try {
      if (slot.file) {
        const ext = (/\.([a-z0-9]+)$/i.exec(slot.file.name.trim())?.[1] ?? '').toLowerCase();
        setDocPreview({
          name: `${docKindLabel(kind)} (new upload, ${ext.toUpperCase()})`,
          ext,
          url: URL.createObjectURL(slot.file),
        });
        return;
      }
      const doc = existingDocs[kind];
      if (!doc || slot.remove) return;
      const { url } = await employeeDocUrl(doc);
      setDocPreview({ name: doc.name, ext: doc.ext, url });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'The document could not be opened.');
    }
  };

  const closeDocPreview = () => {
    if (docPreview) URL.revokeObjectURL(docPreview.url);
    setDocPreview(null);
  };

  /** Write the staged document changes to the encrypted vault (after the
   *  employee row itself saved). Each operation reports its own failure. */
  const applyDocChanges = async (empId: string): Promise<void> => {
    const failures: string[] = [];
    const jobs: Promise<void>[] = [];
    for (const { kind } of EMPLOYEE_DOC_KINDS) {
      const slot = docSlots[kind];
      const existing = existingDocs[kind];
      if (slot.remove && existing && !slot.file) {
        jobs.push(deleteEmployeeDoc(existing).catch((e: Error) => {
          failures.push(`${docKindLabel(kind)} removal — ${e.message}`);
        }));
      }
      if (slot.file) {
        jobs.push(uploadEmployeeDoc(empId, kind, slot.file).catch((e: Error) => {
          failures.push(`${docKindLabel(kind)} upload — ${e.message}`);
        }));
      }
    }
    if (jobs.length > 0) await Promise.all(jobs);
    if (failures.length > 0) {
      toast.warning('Some documents could not be saved', { description: failures.join(' · ') });
    }
  };

  // ---- submit ------------------------------------------------------------------------
  const submit = async () => {
    if (!form.full_name.trim()) {
      toast.error('Full name is required');
      window.scrollTo({ top: 0, behavior: 'smooth' });
      return;
    }
    const manualCode = (form.employee_code ?? '').trim();
    if (manualCode) {
      const dup = allEmployees.find((e) => e.employee_code.toLowerCase() === manualCode.toLowerCase());
      if (dup) {
        toast.error(`Employee ID "${manualCode}" is already taken by ${dup.full_name}`, {
          description: 'Use another ID or leave it blank to auto-generate.',
        });
        return;
      }
    }
    if (form.is_team_leader && form.team_leader_site_id) {
      const conflict = allEmployees.find(
        (e) => e.is_team_leader && e.team_leader_site_id === form.team_leader_site_id
          && e.status !== 'deleted' && e.id !== employeeId,
      );
      if (conflict) {
        toast.error(`Another employee (${conflict.full_name}) is already the team leader of this site`);
        return;
      }
    }

    // historical opening balance — optional, decimal, never negative
    const openingText = openingHours.trim();
    let parsedOpening: number | null = null;
    if (openingText !== '') {
      parsedOpening = Number(openingText);
      if (!Number.isFinite(parsedOpening) || parsedOpening < 0) {
        toast.error('Previous working hours must be a number of 0 or more (decimals allowed, e.g. 2000 or 1860.5)');
        return;
      }
      if (parsedOpening > 9999999999.99) {
        toast.error('Previous working hours are unrealistically large');
        return;
      }
    } else if (isEdit && editingEmployee) {
      // blank on edit → keep the stored balance (type 0 to reset it to zero)
      parsedOpening = editingEmployee.opening_hours ?? 0;
    }

    // payment method — card requires a card type; validated before any save
    const nextCardId = paymentType === 'card' ? (cardTypeId !== 'none' ? cardTypeId : null) : null;
    if (paymentType === 'card' && !nextCardId) {
      toast.error('Select the card type first (or create one with “Add New”)');
      return;
    }

    setSaving(true);
    const payload: EmployeeInput = {
      ...form,
      opening_hours: parsedOpening,
      // the picked branch is SAVED on the employee profile (it also narrows
      // the site list above). "All branches" (super admin) keeps whatever
      // branch the employee already has — the site's branch then shows.
      branch_id: branchSel !== 'all'
        ? branchSel
        : isEdit
          ? editingEmployee?.branch_id ?? null
          : null,
      full_name: form.full_name.trim(),
      employee_code: isEdit ? undefined : (manualCode || null),
      nationality: nullify(form.nationality),
      phone: nullify(form.phone),
      email: nullify(form.email),
      address: nullify(form.address),
      emergency_contact: nullify(form.emergency_contact),
      position: nullify(form.position),
      company_name: nullify(form.company_name),
      passport_number: nullify(form.passport_number),
      id_number: nullify(form.id_number),
      camp_block: form.camp_id ? nullify(form.camp_block) : null,
      camp_room: form.camp_id ? nullify(form.camp_room) : null,
    };
    try {
      if (isEdit && employeeId) {
        const updated = await dataApi.updateEmployee(employeeId, payload);
        // payment method — saved through its own audited setter, only when the
        // user changed the values that were loaded from the employee
        const paymentChanged = paymentType !== initialPayment.current.type
          || (paymentType === 'card' && nextCardId !== initialPayment.current.cardId);
        if (paymentChanged) {
          await dataApi.setEmployeePaymentMethod(employeeId, paymentType, nextCardId);
        }
        // staged passport / visa / Emirates ID / contract files → encrypted vault
        await applyDocChanges(employeeId);
        toast.success('Employee updated', {
          description: `${updated.full_name} saved.${paymentChanged ? ' Payment method updated.' : ''}`,
        });
        // back to where we came from (details page keeps context)
        if (returnTo === 'employee_details') navigateToEmployeeDetails(employeeId);
        else navigateToEmployees();
      } else {
        const created = await dataApi.createEmployee(payload);
        // a brand-new employee can be born with its payment method set
        if (paymentType) {
          try {
            await dataApi.setEmployeePaymentMethod(created.id, paymentType, nextCardId);
          } catch (err) {
            toast.warning('Employee created, but the payment method failed', {
              description: err instanceof Error ? err.message : 'Set it later on the Employee Details page.',
            });
          }
        }
        // uploaded passport / visa / Emirates ID / contract files → encrypted vault
        await applyDocChanges(created.id);
        toast.success('Employee created', { description: `${created.full_name} — ID ${created.employee_code}` });
        // fresh employee → straight to the Employee Management page
        navigateToEmployees();
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Save failed');
    } finally {
      setSaving(false);
    }
  };

  const editingEmployee = isEdit ? allEmployees.find((e) => e.id === employeeId) : null;

  // ------------------------------------------------------------------------------------
  return (
    <div className="mx-auto max-w-6xl">
      {/* header + back */}
      <div className="mb-6 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center gap-3">
          <Button variant="outline" size="icon" className="size-10 shrink-0" onClick={goBack} aria-label="Back">
            <ArrowLeft size={17} />
          </Button>
          <motion.div initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }}>
            <h1 className="text-xl font-semibold tracking-tight md:text-2xl">
              {isEdit ? 'Edit Employee' : 'Add New Employee'}
            </h1>
            <p className="mt-0.5 text-sm text-muted-foreground">
              {isEdit
                ? `${existingCode ?? ''} — update any detail; the Employee ID stays fixed.`
                : 'Leave the Employee ID blank to auto-generate one, or type your own.'}
            </p>
          </motion.div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {/* adding a whole crew at once? import an Excel / CSV / JSON file */}
          {!isEdit && (
            <Button
              variant="outline"
              onClick={() => setBulkOpen(true)}
              disabled={loading}
              data-testid="form-bulk-upload-button"
              title="Add many employees at once from an Excel, CSV or JSON file"
            >
              <Upload size={15} className="mr-1.5 text-brand" /> Bulk Upload
            </Button>
          )}
          <Button onClick={submit} disabled={saving || loading} className="brand-gradient font-semibold text-white shadow-lg shadow-[var(--glow)] transition-transform active:scale-[0.98]">
            {saving ? <Loader2 size={16} className="mr-1.5 animate-spin" /> : <Save size={16} className="mr-1.5" />}
            {isEdit ? 'Save Changes' : 'Create Employee'}
          </Button>
        </div>
      </div>

      {loading ? (
        <div className="grid gap-5 lg:grid-cols-2">
          {[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-64 rounded-2xl" />)}
        </div>
      ) : (
        <div className="grid items-start gap-5 lg:grid-cols-2">
          {/* ---------------- Identity ---------------- */}
          <FormSection icon={<UserRound size={16} />} title="Identity" hint="Name, Employee ID, nationality & photo" className="lg:col-start-1 lg:row-start-1">
            <div className="flex items-center gap-4">
              <span className="flex size-20 shrink-0 items-center justify-center overflow-hidden rounded-2xl border-2 border-dashed border-border bg-muted text-xs font-bold text-brand">
                {form.photo ? <img src={form.photo} alt="Preview" className="size-full object-cover" /> : initials(form.full_name || 'New') || <ImagePlus size={20} />}
              </span>
              <div className="space-y-2">
                <p className="text-sm font-medium">Photo</p>
                <p className="text-xs text-muted-foreground">JPEG/PNG/WebP up to 10MB. Auto-compressed to 300px.</p>
                <div className="flex gap-2">
                  <Button type="button" variant="outline" size="sm" onClick={() => fileInputRef.current?.click()}>Choose File</Button>
                  {form.photo && (
                    <Button type="button" variant="outline" size="sm" onClick={() => setForm((f) => ({ ...f, photo: null }))}>Remove</Button>
                  )}
                </div>
                <input ref={fileInputRef} type="file" accept="image/jpeg,image/png,image/webp" className="hidden" onChange={(e) => handlePhoto(e.target.files?.[0] ?? undefined)} />
              </div>
            </div>

            <div className="mt-4 grid gap-4">
              <div className="space-y-2">
                <Label>Full Name *</Label>
                <Input
                  value={form.full_name}
                  onChange={(e) => setForm((f) => ({ ...f, full_name: e.target.value }))}
                  placeholder="e.g. Rajesh Kumar"
                  className="h-11"
                  autoFocus={!isEdit}
                />
              </div>
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="space-y-2">
                  <Label>{isEdit ? 'Employee ID (fixed)' : 'Employee ID (optional)'}</Label>
                  {isEdit ? (
                    <Input value={existingCode ?? '—'} readOnly disabled className="h-11 font-mono" />
                  ) : (
                    <Input
                      value={form.employee_code ?? ''}
                      onChange={(e) => setForm((f) => ({ ...f, employee_code: e.target.value }))}
                      placeholder="Auto-generated if left blank"
                      className="h-11 font-mono"
                    />
                  )}
                  <p className="text-[11px] text-muted-foreground">
                    {isEdit
                      ? 'IDs are permanent once assigned.'
                      : 'Type a custom ID to use it (must be unique), or leave blank for auto-generation (PUL-YYYY-NNN).'}
                  </p>
                </div>
                <div className="space-y-2">
                  <Label>Nationality</Label>
                  <NationalitySelect value={form.nationality} onChange={(v) => setForm((f) => ({ ...f, nationality: v }))} />
                </div>
              </div>
            </div>
          </FormSection>

          {/* ---------------- Personal ---------------- */}
          <FormSection icon={<HeartPulse size={16} />} title="Personal & Contact" hint="Birth date, phones and home-country address" className="lg:col-start-2 lg:row-start-1">
            <div className="grid gap-4">
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="space-y-2">
                  <Label>Date of Birth</Label>
                  <Input type="date" value={form.date_of_birth ?? ''} onChange={(e) => setForm((f) => ({ ...f, date_of_birth: e.target.value || null }))} className="h-11" />
                </div>
                <div className="space-y-2">
                  <Label>Phone</Label>
                  <PhoneInput
                    value={form.phone}
                    onChange={(v) => setForm((f) => ({ ...f, phone: v }))}
                    placeholder="5xx xxx xxxx"
                  />
                </div>
                <div className="space-y-2">
                  <Label>Email</Label>
                  <Input type="email" value={form.email ?? ''} onChange={(e) => setForm((f) => ({ ...f, email: e.target.value }))} className="h-11" />
                </div>
                <div className="space-y-2">
                  <Label>Emergency Contact</Label>
                  <PhoneInput
                    value={form.emergency_contact}
                    onChange={(v) => setForm((f) => ({ ...f, emergency_contact: v }))}
                    placeholder="5xx xxx xxxx"
                    ariaLabel="Emergency contact number"
                    codeAriaLabel="Emergency contact country code"
                  />
                </div>
              </div>
              <div className="space-y-2">
                <Label>Home Country Address</Label>
                <Textarea
                  value={form.address ?? ''}
                  onChange={(e) => setForm((f) => ({ ...f, address: e.target.value }))}
                  placeholder="Home country address as per passport / official documents (house, street, city, country)"
                  rows={2}
                />
                <p className="text-[11px] text-muted-foreground">As printed in the passport / official documents — not the accommodation address.</p>
              </div>
            </div>
          </FormSection>

          {/* ---------------- Work & Accommodation ---------------- */}
          <FormSection icon={<Building2 size={16} />} title="Work & Accommodation" hint="Trade, site, camp with block & room" className="lg:col-start-1 lg:row-start-2">
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-2">
                <Label>Trade</Label>
                <Select
                  value={form.trade_id ?? 'none'}
                  onValueChange={(v) => {
                    if (v === '__add_new') { setTradeDialogOpen(true); return; }
                    setForm((f) => ({ ...f, trade_id: v === 'none' ? null : v }));
                  }}
                >
                  <SelectTrigger className="h-11 bg-card" aria-label="Trade"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="none">No trade assigned</SelectItem>
                    {activeTrades.map((t) => (
                      <SelectItem key={t.id} value={t.id}>{tradeLabel(t)}</SelectItem>
                    ))}
                    <SelectItem value="__add_new" className="text-brand">+ Add New Trade…</SelectItem>
                  </SelectContent>
                </Select>
                {branchSel === 'all' ? (
                  <p className="text-[11px] text-muted-foreground">
                    Showing the shared All-Branches trades — pick a branch above to also see that
                    branch&apos;s own trade books and rates.
                  </p>
                ) : (
                  <p className="text-[11px] text-muted-foreground">
                    Shared trades plus {branchNameOfId.get(branchSel) ?? 'this branch'}&apos;s own books — a branch trade only prices employees of its branch.
                  </p>
                )}
                {mode === 'edit' && (
                  <p className="text-[11px] text-muted-foreground">
                    Changing the trade or salary role takes effect today — earlier work keeps its
                    original classification for accurate historical payroll.
                  </p>
                )}
              </div>
              <div className="space-y-2">
                <Label>Salary Role</Label>
                <Select
                  value={form.salary_role ?? 'standard'}
                  onValueChange={(v) => setForm((f) => ({ ...f, salary_role: v as SalaryRole }))}
                >
                  <SelectTrigger className="h-11 bg-card" aria-label="Salary role"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {SALARY_ROLES.map((r) => (
                      <SelectItem key={r.value} value={r.value}>{r.label}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <p className="text-[11px] text-muted-foreground">
                  Rate category inside the trade (Standard / Team Leader / Supervisor).
                </p>
              </div>
              <div className="space-y-2">
                <Label>Position as per Visa</Label>
                <Input value={form.position ?? ''} onChange={(e) => setForm((f) => ({ ...f, position: e.target.value }))} placeholder="e.g. Electrician, Plumber" className="h-11" />
                <p className="text-[11px] text-muted-foreground">The job title printed on the employee&apos;s visa.</p>
              </div>
              <div className="space-y-2">
                <Label>Join Date</Label>
                <Input type="date" value={form.join_date ?? ''} onChange={(e) => setForm((f) => ({ ...f, join_date: e.target.value || null }))} className="h-11" />
                <p className="text-[11px] text-muted-foreground">
                  Official joining = medical fitness paper issue date + 1 day — filled automatically when the Medical
                  Fitness certificate is attached below; the 6-month salary increment counts from it.
                </p>
              </div>
              <div className="space-y-2">
                <Label>Company Name</Label>
                <Select value={form.company_name ?? 'none'} onValueChange={pickCompany}>
                  <SelectTrigger className="h-11 bg-card" aria-label="Company name"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="none">No company</SelectItem>
                    {companies.map((c) => (
                      <SelectItem key={c.id} value={c.name}>{c.name}</SelectItem>
                    ))}
                    {/* legacy company name not yet in the company table */}
                    {form.company_name && !companies.some((c) => c.name === form.company_name) && (
                      <SelectItem value={form.company_name}>{form.company_name}</SelectItem>
                    )}
                    <SelectItem value="__add_new" className="text-brand">+ Add New Company…</SelectItem>
                  </SelectContent>
                </Select>
                <p className="text-[11px] text-muted-foreground">Companies are managed in their own list — use “Add New” to create one on the fly.</p>
              </div>
              <div className="space-y-2">
                <Label className="flex items-center gap-1.5">
                  <GitBranch size={13} className="text-brand" /> Branch
                </Label>
                <Select
                  value={branchSel}
                  onValueChange={setBranchSel}
                  disabled={!isSuperAdmin && (branches ?? []).length === 0}
                >
                  <SelectTrigger className="h-11 bg-card" aria-label="Branch"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {isSuperAdmin && <SelectItem value="all">All branches</SelectItem>}
                    {(branches ?? []).map((b) => (
                      <SelectItem key={b.id} value={b.id}>
                        {b.name}{!b.is_active ? ' (inactive)' : ''}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <p className="text-[11px] text-muted-foreground">
                  {isSuperAdmin
                    ? 'Saved as the employee\u2019s branch — it also narrows the site list. “All branches” keeps the branch of the site you pick.'
                    : (branches ?? []).length > 0
                      ? 'Saved as the employee\u2019s branch — pick from your assigned branches.'
                      : 'No branch access yet — pick from your directly assigned sites below.'}
                </p>
              </div>
              <div className="space-y-2">
                <Label>Current Working Site</Label>
                <Select value={form.current_site_id ?? 'none'} onValueChange={pickSite}>
                  <SelectTrigger className="h-11 bg-card"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="none">No site assigned (Idle)</SelectItem>
                    {branchSiteOptions.map((s) => (
                      <SelectItem key={s.id} value={s.id}>{s.name}</SelectItem>
                    ))}
                    <SelectItem value="__add_new" className="text-brand">+ Add New Site…</SelectItem>
                  </SelectContent>
                </Select>
                {mode === 'edit' && (
                  <p className="text-[11px] text-muted-foreground">
                    Changing the site records a transfer effective today — the attendance sheet keeps the employee at the
                    bottom of the old site's crew (faded) with the new site shown across the moved days.
                  </p>
                )}
              </div>
              {newSiteName !== null && (
                <div className="flex items-end gap-2 sm:col-span-2">
                  <div className="flex-1 space-y-2">
                    <Label>New Site Name</Label>
                    <Input value={newSiteName} onChange={(e) => setNewSiteName(e.target.value)} placeholder="e.g. NPC – Umm Al Quwain" className="h-11" />
                  </div>
                  <Button type="button" onClick={addSiteInline} disabled={addingSite} className="brand-gradient text-white">
                    {addingSite ? <Loader2 size={14} className="mr-1 animate-spin" /> : <Plus size={14} className="mr-1" />} Add
                  </Button>
                </div>
              )}
              {newCompanyName !== null && (
                <div className="flex items-end gap-2 sm:col-span-2">
                  <div className="flex-1 space-y-2">
                    <Label>New Company Name</Label>
                    <Input
                      value={newCompanyName}
                      onChange={(e) => setNewCompanyName(e.target.value)}
                      onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void addCompanyInline(); } }}
                      placeholder="e.g. Arabian Shield Manpower"
                      className="h-11"
                    />
                  </div>
                  <Button type="button" onClick={() => { void addCompanyInline(); }} disabled={addingCompany} className="brand-gradient text-white">
                    {addingCompany ? <Loader2 size={14} className="mr-1 animate-spin" /> : <Plus size={14} className="mr-1" />} Add
                  </Button>
                </div>
              )}
            </div>

            {/* camp on its own full-width row; block + room share the row
                below — nothing can crowd or overlap at any breakpoint */}
            <div className="mt-4 rounded-xl border border-amber-500/20 bg-amber-500/[0.04] p-4">
              <Label className="flex items-center gap-1.5 text-amber-600 dark:text-amber-400">
                <Tent size={13} /> Accommodation Camp
              </Label>
              <div className="mt-2 space-y-3">
                <Select
                  value={form.camp_id ?? 'none'}
                  onValueChange={(v) => {
                    setForm((f) => ({
                      ...f,
                      camp_id: v === 'none' ? null : v,
                      // switching camp clears stale room details
                      ...(v === 'none' && { camp_block: null, camp_room: null }),
                    }));
                  }}
                >
                  <SelectTrigger className="h-11 w-full bg-card" aria-label="Accommodation camp"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="none">No camp assigned</SelectItem>
                    {activeCamps.map((c) => (
                      <SelectItem key={c.id} value={c.id}>
                        {c.name}{c.employee_count != null ? ` (${c.employee_count})` : ''}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <div className="grid grid-cols-2 gap-3">
                  <Input
                    value={form.camp_block ?? ''}
                    onChange={(e) => setForm((f) => ({ ...f, camp_block: e.target.value }))}
                    disabled={!form.camp_id}
                    placeholder={form.camp_id ? 'Block no. (e.g. B)' : 'Block — pick a camp first'}
                    className="h-11 disabled:opacity-50"
                    aria-label="Camp block number"
                  />
                  <Input
                    value={form.camp_room ?? ''}
                    onChange={(e) => setForm((f) => ({ ...f, camp_room: e.target.value }))}
                    disabled={!form.camp_id}
                    placeholder={form.camp_id ? 'Room no. (e.g. 204)' : 'Room — pick a camp first'}
                    className="h-11 disabled:opacity-50"
                    aria-label="Camp room number"
                  />
                </div>
              </div>
              <p className="mt-2 text-[11px] text-muted-foreground">
                Where the employee stays — camp, block and room number. One employee belongs to exactly one camp; change it anytime here or from the Camps page.
              </p>
            </div>

            {/* team leader — toggle ON and OFF freely */}
            <div className="mt-4 rounded-xl border border-border/60 bg-muted/40 p-4">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <p className="flex items-center gap-1.5 text-sm font-medium">
                    <Crown size={14} className="fill-amber-400 text-amber-400" /> Team Leader
                  </p>
                  <p className="text-xs text-muted-foreground">Only one leader per site — toggle on or off anytime.</p>
                </div>
                <Switch
                  checked={!!form.is_team_leader}
                  onCheckedChange={(v) => setForm((f) => ({ ...f, is_team_leader: v, ...(v ? {} : { team_leader_site_id: null }) }))}
                  aria-label="Team leader"
                />
              </div>
              {form.is_team_leader && (
                <div className="mt-3 space-y-2">
                  <Label>Lead Site</Label>
                  <Select
                    value={form.team_leader_site_id ?? 'none'}
                    onValueChange={(v) => setForm((f) => ({ ...f, team_leader_site_id: v === 'none' ? null : v }))}
                  >
                    <SelectTrigger className="h-11 bg-card"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="none">No specific site</SelectItem>
                      {branchSiteOptions.map((s) => (
                        <SelectItem key={s.id} value={s.id}>{s.name}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              )}
            </div>
          </FormSection>

          {/* ------------- Historical Working Hours + Documents -------------
              Both cards share ONE wrapper pinned to the RIGHT column (row 2),
              so Documents stacks directly under Historical Working Hours with
              the normal card gap. The tall Work & Accommodation card on the
              left can no longer stretch this grid row and push Documents down.
              Below lg everything stays a single column in the same DOM order. */}
          <div className="grid gap-5 lg:col-start-2 lg:row-start-2">
            {/* ---------------- Historical Working Hours ---------------- */}
            <FormSection
              icon={<Clock size={16} />}
              title="Historical Working Hours"
              hint="For employees who worked before PULSE started tracking attendance"
            >
              <div className="space-y-2">
                <Label htmlFor="opening-hours">
                  Previous Total Working Hours <span className="text-muted-foreground/60">(opening balance)</span>
                </Label>
                <div className="relative">
                  <Input
                    id="opening-hours"
                    type="number"
                    inputMode="decimal"
                    min={0}
                    step="any"
                    value={openingHours}
                    onChange={(e) => setOpeningHours(e.target.value)}
                    disabled={isEdit && !isSuperAdmin}
                    placeholder="Enter previous hours, e.g. 2000"
                    className="h-11 pr-12"
                  />
                  <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-xs text-muted-foreground">
                    hrs
                  </span>
                </div>
                <p className="text-[11px] text-muted-foreground">
                  Optional — leave blank for new employees. Added to attendance-recorded hours for the
                  lifetime total on the Working Hours page; it is never spread across months or sites.
                </p>
                <div className="flex items-center gap-2 rounded-lg border border-brand/15 bg-brand/5 px-3 py-2 text-[11px] text-muted-foreground">
                  <Clock size={12} className="shrink-0 text-brand" />
                  <span>
                    Lifetime hours = opening balance + attendance-recorded hours.
                    {isEdit && !isSuperAdmin && ' Only super admins can adjust this balance.'}
                    {isEdit && isSuperAdmin && ' Blank keeps the current balance; type 0 to reset it.'}
                  </span>
                </div>
              </div>
            </FormSection>

            {/* ---------------- Documents ----------------
                Directly below Historical Working Hours inside the same
                right-column wrapper — tight stack, no stretched-grid void. */}
            <FormSection
              icon={<IdCard size={16} />}
              title="Documents"
              hint="Passport, ID, attached files & payment method"
            >
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="space-y-2">
                  <Label>Passport Number</Label>
                  <Input value={form.passport_number ?? ''} onChange={(e) => setForm((f) => ({ ...f, passport_number: e.target.value }))} placeholder="P1234567" className="h-11" />
                </div>
                <div className="space-y-2">
                  <Label>Passport Status</Label>
                  <Select value={form.passport_status ?? 'none'} onValueChange={(v) => setForm((f) => ({ ...f, passport_status: v === 'none' ? null : v as DocumentStatus }))}>
                    <SelectTrigger className="h-11 bg-card"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="none">Not set</SelectItem>
                      {DOC_STATUSES.map((d) => (
                        <SelectItem key={d.value} value={d.value} className={d.cls}>{d.label}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-2">
                  <Label>ID Number</Label>
                  <Input value={form.id_number ?? ''} onChange={(e) => setForm((f) => ({ ...f, id_number: e.target.value }))} placeholder="UAE-IQ-20260001" className="h-11" />
                </div>
                <div className="space-y-2">
                  <Label>ID Status</Label>
                  <Select value={form.id_status ?? 'none'} onValueChange={(v) => setForm((f) => ({ ...f, id_status: v === 'none' ? null : v as DocumentStatus }))}>
                    <SelectTrigger className="h-11 bg-card"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="none">Not set</SelectItem>
                      {DOC_STATUSES.map((d) => (
                        <SelectItem key={d.value} value={d.value} className={d.cls}>{d.label}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                {isEdit && editingEmployee && (
                  <div className="space-y-2 sm:col-span-2">
                    <Label>Performance Rating</Label>
                    <div className="flex h-11 items-center gap-2 rounded-xl border bg-muted/40 px-3">
                      <RatingStars rating={editingEmployee.rating} />
                      <span className="text-xs text-muted-foreground">Auto-calculated from attendance</span>
                    </div>
                  </div>
                )}
              </div>

              {/* ---- attached document FILES (encrypted vault + auto-fill) ----
                  Upload the passport / visa / Emirates ID / contract / work
                  permit / medical fitness certificate BEFORE filling the
                  form: recognised fields auto-fill, the medical paper's
                  issue date sets the official joining date (issue + 1 day,
                  the anchor of the 6-month salary increment), and the files
                  are stored AES-encrypted on save. */}
              <div className="mt-5 rounded-xl border border-brand/15 bg-brand/[0.03] p-3.5">
                <p className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                  <Upload size={13} className="text-brand" /> Attach &amp; auto-fill from documents
                  <span className="normal-case text-muted-foreground/70">— stored encrypted (AES-256-GCM), visible on the profile</span>
                </p>
                <div className="mt-3 grid gap-3 sm:grid-cols-2">
                  {EMPLOYEE_DOC_KINDS.map(({ kind, hint }) => (
                    <DocSlotCard
                      key={kind}
                      kind={kind}
                      hint={hint}
                      existing={existingDocs[kind]}
                      stagedFile={docSlots[kind].file}
                      markedRemoved={docSlots[kind].remove}
                      extracting={docBusy === kind}
                      filledLabels={docFilled[kind]}
                      onPick={(f) => void handleDocPick(kind, f)}
                      onRemoveStaged={() => setDocSlots((s) => ({ ...s, [kind]: { file: null, remove: false } }))}
                      onMarkRemoved={() => setDocSlots((s) => ({ ...s, [kind]: { file: null, remove: true } }))}
                      onUndoRemove={() => setDocSlots((s) => ({ ...s, [kind]: { file: null, remove: false } }))}
                      onPreview={() => void openDocPreview(kind)}
                    />
                  ))}
                </div>
                {!(settings.ai_enabled && settings.ai_api_key_masked !== '') && (
                  <p className="mt-2.5 text-[10.5px] leading-tight text-muted-foreground">
                    Tip: configure the AI connection (Site Settings → AI Bot) to auto-read scanned images too — PDFs
                    with text and passport MRZ lines are already read offline.
                  </p>
                )}
              </div>

              {/* payment method — cash / card (+ card type). Same editor as the
                  Employee Details page: saved through its own audited setter,
                  shown as the Payment Method column in Payroll */}
              <div className="mt-5 rounded-xl border border-brand/15 bg-brand/[0.03] p-3.5">
                <p className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                  <CreditCard size={13} className="text-brand" /> Payment Method
                  <span className="normal-case text-muted-foreground/70">— how the salary is paid (Payroll column &amp; filter)</span>
                </p>
                <div className="mt-3 grid gap-4 sm:grid-cols-2">
                  <div className="space-y-2">
                    <Label>Payment Type</Label>
                    <Select
                      value={paymentType ?? 'none'}
                      onValueChange={(v) => {
                        const next = v === 'none' ? null : v as PaymentType;
                        setPaymentType(next);
                        if (next !== 'card') setNewCardName(null);
                      }}
                    >
                      <SelectTrigger className="h-11 bg-card" aria-label="Payment type"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="none">Not set</SelectItem>
                        <SelectItem value="cash">Cash</SelectItem>
                        <SelectItem value="card">Card</SelectItem>
                      </SelectContent>
                    </Select>
                    <p className="text-[11px] text-muted-foreground">Choose Card to pick the payroll card below.</p>
                  </div>
                  {paymentType === 'card' && (
                    <div className="space-y-2">
                      <Label>Card Type</Label>
                      <Select value={cardTypeId} onValueChange={pickCardType}>
                        <SelectTrigger className="h-11 bg-card" aria-label="Card type"><SelectValue /></SelectTrigger>
                        <SelectContent>
                          <SelectItem value="none">Select a card…</SelectItem>
                          {cardTypes.map((c) => (
                            <SelectItem key={c.id} value={c.id}>{c.name}</SelectItem>
                          ))}
                          <SelectItem value="__add_new" className="text-brand">+ Add New Card Type…</SelectItem>
                        </SelectContent>
                      </Select>
                      <p className="text-[11px] text-muted-foreground">Card types are managed in their own list — use “Add New” to create one on the fly.</p>
                    </div>
                  )}
                </div>
                {paymentType === 'card' && newCardName !== null && (
                  <div className="mt-3 flex items-end gap-2">
                    <div className="flex-1 space-y-2">
                      <Label>New Card Type</Label>
                      <Input
                        value={newCardName}
                        onChange={(e) => setNewCardName(e.target.value)}
                        onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void addCardTypeInline(); } }}
                        placeholder="e.g. Emirates NBD Card"
                        className="h-11 bg-card"
                      />
                    </div>
                    <Button type="button" onClick={() => { void addCardTypeInline(); }} disabled={addingCard || newCardName.trim() === ''} className="brand-gradient h-11 font-semibold text-white">
                      {addingCard ? <Loader2 size={14} className="mr-1 animate-spin" /> : <Plus size={14} className="mr-1" />} Add
                    </Button>
                  </div>
                )}
              </div>
            </FormSection>
          </div>
        </div>
      )}

      {/* sticky bottom save bar (mobile friendly) */}
      <div className="sticky bottom-0 z-10 mt-6 -mx-1 flex items-center justify-between gap-3 rounded-xl border bg-card/95 px-4 py-3 shadow-lg backdrop-blur">
        <p className="hidden text-xs text-muted-foreground sm:block">
          {isEdit ? 'Update any detail — the Employee ID stays fixed.' : 'Only the full name is required; everything else is optional.'}
        </p>
        <div className="ml-auto flex items-center gap-2">
          <Button variant="outline" onClick={goBack} disabled={saving}>Back</Button>
          <Button onClick={submit} disabled={saving || loading} className="brand-gradient font-semibold text-white">
            {saving ? <Loader2 size={15} className="mr-1.5 animate-spin" /> : <Save size={15} className="mr-1.5" />}
            {isEdit ? 'Save Changes' : 'Create Employee'}
          </Button>
        </div>
      </div>

      {/* inline new-trade creation (spec §7) */}
      <NewTradeDialog
        open={tradeDialogOpen}
        onOpenChange={setTradeDialogOpen}
        branches={branches ?? []}
        defaultBranchId={branchSel === 'all' ? null : branchSel}
        isSuperAdmin={isSuperAdmin}
        onCreated={(trade) => {
          setTrades((prev) => [...prev, trade as Trade & { current_rates: unknown[] }]);
          setForm((f) => ({ ...f, trade_id: trade.id }));
        }}
      />

      {/* decrypted document preview (PDF zoom viewer / image lightbox) */}
      {docPreview && (
        <EmployeeDocViewer
          name={docPreview.name}
          ext={docPreview.ext}
          url={docPreview.url}
          onClose={closeDocPreview}
        />
      )}

      {/* bulk import from Excel / CSV / JSON — the fast lane for whole crews */}
      <EmployeeBulkUploadDialog
        open={bulkOpen}
        onOpenChange={setBulkOpen}
        sites={bulkSites}
        camps={activeCamps}
        existingCodes={bulkCodes}
      />
    </div>
  );
}
