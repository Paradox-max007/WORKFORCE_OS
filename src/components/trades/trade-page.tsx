'use client';

// ============================================================================
// PULSE Workforce OS — Trade / Deduction Management
// ----------------------------------------------------------------------------
// Three tabs:
//
//   TRADES — trades (Electrician, Plumber, …) with EFFECTIVE-DATED hourly
//   rates per salary role (standard / team leader / supervisor) × experience
//   tier (below-threshold / qualified).
//   • Editing a rate closes the previous period and starts a new one from the
//     effective date (default today, future allowed) — historical payroll is
//     never silently re-priced. Backdating is super-admin only.
//   • Inactive trades stay available for historical payroll but disappear from
//     new employee selection.
//   • A new trade can be activated only once all SIX rate cells are configured;
//     incomplete trades are saved as inactive drafts and never price salary.
//
//   DEDUCTIONS — Deduction Management: the ABSENT DEDUCTION rule used by the
//   payroll engine is configurable here — how many absences per payroll month
//   are FREE and how much (AED) every absence after those costs. Stored in the
//   deduction_settings table (20261111c); read by payroll_upsert_employee when
//   a payroll is generated. DRAFT periods recalculate on their next view;
//   FINALIZED periods stay locked as paid.
//
//   CUSTOM RATES — per-employee × trade flat hourly rate overrides (20270104).
//   • Search an employee by NAME or ID, select them, and add rate CARDS — one
//     per trade, each a negotiated flat AED/h rate that replaces the whole
//     role × tier grid for that employee on that trade.
//   • Full CRUD: add / edit (closes the previous period exactly like a global
//     rate change) / remove (end-dates the card — history keeps its price).
//   • Everyone WITHOUT a card follows the global rate system.
//   • A custom-rated trade is painted TEAL in the Salary Sheet — a color used
//     nowhere else in the system.
//
//   BRANCH-OWNED TRADE BOOKS — every branch owns its OWN trades and rate
//   grids: the SAME trade name can carry DIFFERENT hourly rates in different
//   branches and never mixes (the trade + its whole trade_rate_history belong
//   to one branch). The Branch dropdown scopes the grid:
//   • All Branches — the shared "All Branches" book plus (super admin) every
//     branch's own book, each card badged with its owner; a normal admin
//     gets the shared book + only their granted branches' books
//   • a specific branch — that branch's trades plus the shared book
//   Normal admins can only create / edit / re-price trades inside their
//   granted branches; the shared book is super-admin only.
// ============================================================================

import { motion } from 'framer-motion';
import {
  BadgeCheck, BadgeDollarSign, BadgeX, CalendarClock, Gem, GitBranch, History,
  Loader2, Pencil, Percent, Plus, Power, PowerOff, Save, Search, Sparkles,
  Trash2, Users, Wrench,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';
import { EmptyState, SectionTitle } from '@/components/shared/primitives';
import { Button } from '@/components/ui/button';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { dataApi } from '@/lib/data';
import { fmtDate, fmtDateTime, initials } from '@/lib/format';
import { cn } from '@/lib/utils';
import {
  EXPERIENCE_TIERS, SALARY_ROLES, type BranchWithCount, type DeductionSettings,
  type EmployeeTradeRate, type EmployeeVM, type ExperienceTier, type SalaryRole,
  type Site, type Trade, type TradeRate, type TradeRateInput,
} from '@/lib/types';
import { useAuthStore } from '@/store/auth-store';
import { useRealtimeVersion } from '@/store/realtime';

const EASE: [number, number, number, number] = [0.22, 1, 0.36, 1];

const ROLE_LABEL: Record<SalaryRole, string> = {
  standard: 'Standard',
  team_leader: 'Team Leader',
  supervisor: 'Supervisor',
};
const TIER_LABEL: Record<ExperienceTier, string> = {
  below_threshold: 'Below threshold',
  qualified: 'Qualified',
  manual: 'Manual',
};

const rateKey = (role: SalaryRole, tier: ExperienceTier): string => `${role}:${tier}`;

const rateOf = (rates: TradeRate[], role: SalaryRole, tier: ExperienceTier): string => {
  const r = rates.find((x) => x.salary_role === role && x.experience_tier === tier);
  return r ? String(r.hourly_rate) : '';
};

const localTodayYMD = (): string => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

type TradeWithRates = Trade & { current_rates: TradeRate[] };

// ---------------------------------------------------------------------------
// Rate cell editor (used by the create + edit dialogs)
// ---------------------------------------------------------------------------
function RateGrid({ values, onChange, disabled = false }: {
  values: Record<string, string>;
  onChange: (next: Record<string, string>) => void;
  disabled?: boolean;
}) {
  return (
    <div className="overflow-hidden rounded-xl border">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b bg-muted/40">
            <th className="px-3 py-2 text-left text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">Salary role</th>
            {EXPERIENCE_TIERS.map((t) => (
              <th key={t.value} className="px-3 py-2 text-right text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                {t.label} (AED/h)
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {SALARY_ROLES.map((role) => (
            <tr key={role.value} className="border-b last:border-0">
              <td className="px-3 py-2 font-medium">{role.label}</td>
              {EXPERIENCE_TIERS.map((tier) => (
                <td key={tier.value} className="px-3 py-2">
                  <Input
                    type="number"
                    min={0}
                    step="0.25"
                    inputMode="decimal"
                    disabled={disabled}
                    className="h-9 bg-card text-right font-mono"
                    placeholder="—"
                    value={values[rateKey(role.value, tier.value)] ?? ''}
                    onChange={(e) => onChange({ ...values, [rateKey(role.value, tier.value)]: e.target.value })}
                    aria-label={`${role.label} ${tier.label} rate`}
                  />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Create trade dialog
// ---------------------------------------------------------------------------
function CreateTradeDialog({ open, onOpenChange, branches, defaultBranchId, isSuperAdmin }: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  /** branches the viewer may own trades in (granted branches for a normal
   *  admin; every branch for a super admin) */
  branches: BranchWithCount[];
  /** pre-selection (the branch currently picked in the toolbar, if any) */
  defaultBranchId: string | null;
  isSuperAdmin: boolean;
}) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [branchId, setBranchId] = useState<string>('__shared__');
  const [rates, setRates] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);

  // pick up the toolbar's branch every time the dialog opens
  useEffect(() => {
    if (open) {
      const fromToolbar = defaultBranchId && branches.some((b) => b.id === defaultBranchId)
        ? defaultBranchId
        : null;
      setBranchId(fromToolbar ?? (isSuperAdmin ? '__shared__' : branches[0]?.id ?? '__shared__'));
    }
  }, [open, defaultBranchId, branches, isSuperAdmin]);

  const filledCells = useMemo(
    () => Object.values(rates).filter((v) => v.trim() !== '' && Number.isFinite(Number(v)) && Number(v) >= 0).length,
    [rates],
  );
  const allSix = filledCells >= 6;
  /** the owning book of the new trade — null = the shared All-Branches book
   *  (super admin only); a normal admin must own the branch */
  const ownerBranchId = branchId === '__shared__' ? null : branchId;
  const ownerLabel = ownerBranchId === null
    ? 'the shared All-Branches book'
    : `the ${branches.find((b) => b.id === ownerBranchId)?.name ?? 'selected'} branch`;

  const reset = (): void => {
    setName(''); setDescription(''); setRates({});
  };

  const submit = async (): Promise<void> => {
    if (!name.trim()) { toast.error('Trade name is required'); return; }
    if (!isSuperAdmin && ownerBranchId === null) {
      toast.error('Pick one of your granted branches for this trade');
      return;
    }
    if (!allSix) {
      toast.error('Configure all six rate cells before activating', {
        description: 'Or use "Save as inactive draft" to keep it out of salary calculation until the rates are ready.',
      });
      return;
    }
    setSaving(true);
    try {
      const payload: TradeRateInput[] = SALARY_ROLES.flatMap((role) =>
        EXPERIENCE_TIERS.map((tier) => ({
          salary_role: role.value,
          experience_tier: tier.value,
          hourly_rate: Number(rates[rateKey(role.value, tier.value)]),
        })));
      const trade = await dataApi.createTrade({
        name: name.trim(),
        description: description.trim() || null,
        branch_id: ownerBranchId,
        is_active: true,
        rates: payload,
      });
      toast.success('Trade created', {
        description: `${trade.name} is ready for employee selection in ${ownerLabel}.`,
      });
      reset();
      onOpenChange(false);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to create trade');
    } finally {
      setSaving(false);
    }
  };

  const saveDraft = async (): Promise<void> => {
    if (!name.trim()) { toast.error('Trade name is required'); return; }
    if (!isSuperAdmin && ownerBranchId === null) {
      toast.error('Pick one of your granted branches for this trade');
      return;
    }
    setSaving(true);
    try {
      const payload: TradeRateInput[] = SALARY_ROLES.flatMap((role) =>
        EXPERIENCE_TIERS.flatMap((tier) => {
          const raw = (rates[rateKey(role.value, tier.value)] ?? '').trim();
          if (raw === '' || !Number.isFinite(Number(raw)) || Number(raw) < 0) return [];
          return [{ salary_role: role.value, experience_tier: tier.value, hourly_rate: Number(raw) }];
        }));
      await dataApi.createTrade({
        name: name.trim(),
        description: description.trim() || null,
        branch_id: ownerBranchId,
        is_active: false,
        rates: payload,
      });
      toast.success('Inactive draft saved', { description: 'Complete the six rate cells and activate it when ready.' });
      reset();
      onOpenChange(false);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to save draft');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(v) => { if (!saving) onOpenChange(v); }}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Add New Trade</DialogTitle>
          <DialogDescription>
            All six rate cells (3 salary roles × 2 experience tiers) must be configured before the
            trade becomes available for salary calculation. The trade and its rates belong to the
            selected branch — the same trade name can carry different rates in another branch.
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
              <p className="text-[11px] text-muted-foreground">
                {ownerBranchId === null
                  ? 'Shared book — usable by every branch (super admin only).'
                  : `Only ${ownerLabel}'s employees pick this trade.`}
              </p>
            </div>
          </div>
          <div className="space-y-2">
            <Label>Description</Label>
            <Input value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Optional notes" className="h-11" />
          </div>
          <RateGrid values={rates} onChange={setRates} />
          <p className={cn('text-xs', allSix ? 'text-emerald-500' : 'text-muted-foreground')}>
            {allSix
              ? 'All rate cells configured — the trade will be active.'
              : `${filledCells}/6 rate cells configured. Without all six the trade stays inactive and will not price salary.`}
          </p>
        </div>
        <DialogFooter className="flex-row gap-2">
          <Button variant="outline" onClick={saveDraft} disabled={saving || !name.trim()}>
            Save as inactive draft
          </Button>
          <Button onClick={submit} disabled={saving} className="brand-gradient font-semibold text-white">
            {saving ? <Loader2 size={15} className="mr-1 animate-spin" /> : <Plus size={15} className="mr-1" />}
            Create & Activate
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Edit rates dialog (effective-dated change)
// ---------------------------------------------------------------------------
function EditRatesDialog({ trade, open, onOpenChange, isSuperAdmin, branchLabel }: {
  trade: TradeWithRates | null;
  open: boolean;
  onOpenChange: (v: boolean) => void;
  isSuperAdmin: boolean;
  /** owning book label shown next to the trade name */
  branchLabel: string | null;
}) {
  const [rates, setRates] = useState<Record<string, string>>({});
  const [effectiveFrom, setEffectiveFrom] = useState(localTodayYMD());
  const [saving, setSaving] = useState(false);
  const [history, setHistory] = useState<TradeRate[] | null>(null);

  useEffect(() => {
    if (open && trade) {
      const initial: Record<string, string> = {};
      SALARY_ROLES.forEach((role) => EXPERIENCE_TIERS.forEach((tier) => {
        initial[rateKey(role.value, tier.value)] = rateOf(trade.current_rates, role.value, tier.value);
      }));
      setRates(initial);
      setEffectiveFrom(localTodayYMD());
      setHistory(null);
      dataApi.getTradeRateHistory(trade.id).then(setHistory).catch(() => setHistory([]));
    }
  }, [open, trade]);

  if (!trade) return null;

  const changed = SALARY_ROLES.flatMap((role) => EXPERIENCE_TIERS.flatMap((tier) => {
    const key = rateKey(role.value, tier.value);
    const current = rateOf(trade.current_rates, role.value, tier.value);
    const next = (rates[key] ?? '').trim();
    if (next === '' || !Number.isFinite(Number(next)) || Number(next) < 0) return [];
    if (current !== '' && Number(current) === Number(next)) return [];
    return [{ salary_role: role.value, experience_tier: tier.value, hourly_rate: Number(next) }];
  }));

  const submit = async (): Promise<void> => {
    if (changed.length === 0) {
      toast.info('No rate changes to save');
      onOpenChange(false);
      return;
    }
    if (!effectiveFrom) { toast.error('Pick an effective date'); return; }
    setSaving(true);
    try {
      await dataApi.saveTradeRates(trade.id, changed, effectiveFrom);
      toast.success('Rates updated', {
        description: `${changed.length} rate cell${changed.length > 1 ? 's' : ''} effective ${fmtDate(effectiveFrom)}. Finalized payroll stays as snapshotted.`,
      });
      onOpenChange(false);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to save rates');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(v) => { if (!saving) onOpenChange(v); }}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{trade.name} — hourly rates{branchLabel ? ` · ${branchLabel}` : ''}</DialogTitle>
          <DialogDescription>
            A rate change closes the previous period and starts a new one from the effective date.
            Worked hours before that date keep their original rate. These rates apply wherever this
            trade&apos;s book is used — branch books never mix.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-[200px_1fr] sm:items-center">
            <div className="space-y-2">
              <Label>Effective from</Label>
              <Input
                type="date"
                value={effectiveFrom}
                min={isSuperAdmin ? undefined : localTodayYMD()}
                onChange={(e) => setEffectiveFrom(e.target.value)}
                className="h-11 bg-card"
              />
            </div>
            <p className="text-xs text-muted-foreground">
              {isSuperAdmin
                ? 'Backdating is an audited super-admin action — earlier work is re-priced only in DRAFT payroll.'
                : 'Default is today. Future dates are allowed; backdating requires a super admin.'}
            </p>
          </div>
          <RateGrid values={rates} onChange={setRates} />
          {changed.length > 0 && (
            <p className="text-xs text-brand">
              {changed.length} cell{changed.length > 1 ? 's' : ''} will change effective {fmtDate(effectiveFrom)}.
            </p>
          )}
          {history && history.length > 6 && (
            <div className="max-h-32 space-y-1 overflow-y-auto rounded-lg border bg-muted/20 p-2.5">
              <p className="flex items-center gap-1 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                <History size={11} /> Rate history (older periods)
              </p>
              {history.slice(6).slice().reverse().map((h) => (
                <p key={h.id} className="font-mono text-[11px] text-muted-foreground">
                  {ROLE_LABEL[h.salary_role]} · {TIER_LABEL[h.experience_tier]} — AED {h.hourly_rate}/h
                  · {fmtDate(h.effective_from)} → {h.effective_to ? fmtDate(h.effective_to) : 'now'}
                </p>
              ))}
            </div>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={saving}>Cancel</Button>
          <Button onClick={submit} disabled={saving || changed.length === 0} className="brand-gradient font-semibold text-white">
            {saving ? <Loader2 size={15} className="mr-1 animate-spin" /> : null}
            Save Rate Change{changed.length > 1 ? 's' : ''}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Edit details dialog (name / description / branch / active)
// ---------------------------------------------------------------------------
function EditTradeDialog({ trade, open, onOpenChange, branches, isSuperAdmin }: {
  trade: TradeWithRates | null;
  open: boolean;
  onOpenChange: (v: boolean) => void;
  /** branches the viewer may move the trade into */
  branches: BranchWithCount[];
  isSuperAdmin: boolean;
}) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [active, setActive] = useState(true);
  const [branchId, setBranchId] = useState<string>('__shared__');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (open && trade) {
      setName(trade.name);
      setDescription(trade.description ?? '');
      setActive(trade.is_active);
      setBranchId(trade.branch_id ?? '__shared__');
    }
  }, [open, trade]);

  if (!trade) return null;

  const submit = async (): Promise<void> => {
    if (!name.trim()) { toast.error('Trade name is required'); return; }
    setSaving(true);
    try {
      await dataApi.updateTrade(trade.id, {
        name: name.trim(),
        description: description.trim() || null,
        is_active: active,
        // undefined would keep the current book; we always send the picked one
        // (a normal admin's picker is locked to the trade's own branch)
        branch_id: branchId === '__shared__' ? null : branchId,
      });
      toast.success('Trade updated');
      onOpenChange(false);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to update trade');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(v) => { if (!saving) onOpenChange(v); }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Edit Trade</DialogTitle>
          <DialogDescription>
            Inactive trades stay on historical payroll records but disappear from new employee selection.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <div className="space-y-2">
            <Label>Trade Name</Label>
            <Input value={name} onChange={(e) => setName(e.target.value)} className="h-11" />
          </div>
          <div className="space-y-2">
            <Label>Branch</Label>
            <Select value={branchId} onValueChange={setBranchId} disabled={!isSuperAdmin}>
              <SelectTrigger className="h-11 bg-card" aria-label="Owning branch"><SelectValue /></SelectTrigger>
              <SelectContent>
                {isSuperAdmin && (
                  <SelectItem value="__shared__">All Branches (shared)</SelectItem>
                )}
                {branches.map((b) => (
                  <SelectItem key={b.id} value={b.id}>{b.name}</SelectItem>
                ))}
                {/* keep the trade's real branch selectable when a normal admin
                    cannot move it (their granted list already contains it, but
                    belt-and-braces for shared trades) */}
                {!isSuperAdmin && trade.branch_id && !branches.some((b) => b.id === trade.branch_id) && (
                  <SelectItem value={trade.branch_id}>
                    {branches.find((b) => b.id === trade.branch_id)?.name ?? 'Current branch'}
                  </SelectItem>
                )}
              </SelectContent>
            </Select>
            <p className="text-[11px] text-muted-foreground">
              {isSuperAdmin
                ? 'Moving the trade moves its whole rate book to the new branch.'
                : 'Only super admins can move a trade between branches.'}
            </p>
          </div>
          <div className="space-y-2">
            <Label>Description</Label>
            <Input value={description} onChange={(e) => setDescription(e.target.value)} className="h-11" />
          </div>
          <div className="flex items-center justify-between rounded-lg border bg-muted/30 px-3 py-2.5">
            <div className="flex items-center gap-2 text-sm font-medium">
              {active ? <Power size={14} className="text-emerald-500" /> : <PowerOff size={14} className="text-muted-foreground" />}
              {active ? 'Active — selectable for employees' : 'Inactive — hidden from new selection'}
            </div>
            <Switch checked={active} onCheckedChange={setActive} aria-label="Toggle trade active" />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={saving}>Cancel</Button>
          <Button onClick={submit} disabled={saving} className="brand-gradient font-semibold text-white">
            {saving ? <Loader2 size={15} className="mr-1 animate-spin" /> : null} Save
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Trade card
// ---------------------------------------------------------------------------
function TradeCard({ trade, index, onEditRates, onEditDetails, usage, branchLabel, canManage }: {
  trade: TradeWithRates;
  index: number;
  onEditRates: () => void;
  onEditDetails: () => void;
  /** branch lens (set when a specific branch is picked): how many of that
   *   branch's employees carry this trade */
  usage?: { count: number; label: string };
  /** owning book label — "All branches" (shared) or the branch name */
  branchLabel: string;
  /** false → the viewer may not edit / re-price this book (shared book or
   *   another branch's trade for a normal admin) */
  canManage: boolean;
}) {
  return (
    <motion.section
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.3, delay: Math.min(index * 0.04, 0.4), ease: EASE }}
      className="card-glow rounded-xl border bg-card p-5"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="flex items-center gap-2 truncate text-base font-semibold">
            <Wrench size={15} className="shrink-0 text-brand" /> {trade.name}
          </h3>
          <p className="mt-1 inline-flex items-center gap-1 rounded-full border bg-muted/40 px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
            <GitBranch size={11} className="shrink-0" /> {branchLabel}
          </p>
          {trade.description && (
            <p className="mt-0.5 truncate text-xs text-muted-foreground">{trade.description}</p>
          )}
          {usage && usage.count > 0 && (
            <p className="mt-1 inline-flex items-center gap-1 rounded-full border border-brand/25 bg-brand/[0.06] px-2 py-0.5 text-[11px] font-medium text-brand">
              <Users size={11} className="shrink-0" />
              {usage.count} employee{usage.count === 1 ? '' : 's'} · {usage.label}
            </p>
          )}
        </div>
        {trade.is_active ? (
          <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-emerald-500/25 bg-emerald-500/10 px-2 py-0.5 text-[11px] font-medium text-emerald-500">
            <BadgeCheck size={11} /> Active
          </span>
        ) : (
          <span className="inline-flex shrink-0 items-center gap-1 rounded-full border bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
            <BadgeX size={11} /> Inactive
          </span>
        )}
      </div>

      <div className="mt-4 overflow-hidden rounded-lg border">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b bg-muted/40">
              <th className="px-3 py-1.5 text-left text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">Role / Tier</th>
              <th className="px-3 py-1.5 text-right text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">Below threshold</th>
              <th className="px-3 py-1.5 text-right text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">Qualified</th>
            </tr>
          </thead>
          <tbody>
            {SALARY_ROLES.map((role) => (
              <tr key={role.value} className="border-b last:border-0">
                <td className="px-3 py-1.5 text-xs font-medium">{role.label}</td>
                {EXPERIENCE_TIERS.map((tier) => {
                  const r = trade.current_rates.find(
                    (x) => x.salary_role === role.value && x.experience_tier === tier.value,
                  );
                  return (
                    <td key={tier.value} className="px-3 py-1.5 text-right font-mono text-xs">
                      {r ? `AED ${r.hourly_rate}` : <span className="text-amber-500">no rate</span>}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="mt-4 flex flex-wrap gap-2">
        {canManage ? (
          <>
            <Button variant="outline" size="sm" onClick={onEditRates}>
              <Pencil size={13} /> Edit Rates
            </Button>
            <Button variant="ghost" size="sm" onClick={onEditDetails}>Details</Button>
          </>
        ) : (
          <p className="text-[11px] text-muted-foreground">
            Read-only — {branchLabel === 'All branches' ? 'the shared All-Branches book is super-admin only' : 'this book belongs to another branch'}.
          </p>
        )}
      </div>
    </motion.section>
  );
}

// ---------------------------------------------------------------------------
// Deduction Management (the Deductions tab) — the absent deduction rule
// ---------------------------------------------------------------------------
function DeductionSettingsCard() {
  const settingsVersion = useRealtimeVersion(['deduction_settings']);
  const [settings, setSettings] = useState<DeductionSettings | null>(null);
  const [freeDays, setFreeDays] = useState('');
  const [amount, setAmount] = useState('');
  const [tryDays, setTryDays] = useState('5');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let cancelled = false;
    dataApi.getDeductionSettings()
      .then((s) => {
        if (cancelled) return;
        setSettings(s);
        setFreeDays(String(s.absent_free_days));
        setAmount(String(s.absent_deduction_amount));
      })
      .catch((err) => {
        if (!cancelled) toast.error(err instanceof Error ? err.message : 'Failed to load deduction settings');
      });
    return () => { cancelled = true; };
  }, [settingsVersion]);

  const parsedFree = Number(freeDays);
  const parsedAmount = Number(amount);
  const freeValid = freeDays.trim() !== '' && Number.isInteger(parsedFree) && parsedFree >= 0 && parsedFree <= 31;
  const amountValid = amount.trim() !== '' && Number.isFinite(parsedAmount) && parsedAmount >= 0;
  const dirty = settings !== null
    && (String(settings.absent_free_days) !== freeDays.trim()
      || String(settings.absent_deduction_amount) !== amount.trim());

  const tryN = Math.max(0, Math.floor(Number(tryDays) || 0));
  const tryChargeable = Math.max(tryN - (freeValid ? parsedFree : 0), 0);
  const tryDeduction = round2(tryChargeable * (amountValid ? parsedAmount : 0));

  const submit = async (): Promise<void> => {
    if (!freeValid) { toast.error('Free absent days must be a whole number between 0 and 31'); return; }
    if (!amountValid) { toast.error('Deduction per absent day must be 0 or more'); return; }
    setSaving(true);
    try {
      const next = await dataApi.updateDeductionSettings({
        absent_free_days: parsedFree,
        absent_deduction_amount: parsedAmount,
      });
      setSettings(next);
      setFreeDays(String(next.absent_free_days));
      setAmount(String(next.absent_deduction_amount));
      toast.success('Deduction rule saved', {
        description: `First ${next.absent_free_days} absence${next.absent_free_days === 1 ? '' : 's'} free, `
          + `AED ${next.absent_deduction_amount} per absence after those. Payroll picks it up on the next generation.`,
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to save the deduction rule');
    } finally {
      setSaving(false);
    }
  };

  if (settings === null) {
    return (
      <div className="space-y-4">
        <Skeleton className="h-64 rounded-xl" />
        <Skeleton className="h-40 rounded-xl" />
      </div>
    );
  }

  return (
    <motion.section
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.3, ease: EASE }}
      className="space-y-4"
    >
      {/* the rule editor */}
      <div className="card-glow rounded-xl border bg-card p-5">
        <h3 className="flex items-center gap-2 text-base font-semibold">
          <Percent size={15} className="text-brand" /> Absent Deduction Rule
        </h3>
        <p className="mt-0.5 text-xs text-muted-foreground">
          Applied when a payroll is generated: absences are the attendance days marked{' '}
          <span className="font-mono font-semibold text-red-500">A</span> in the payroll month.
          The deduction shows in the Payroll page&apos;s Deduction column and on the employee&apos;s
          attendance calendar.
        </p>

        <div className="mt-4 grid gap-4 sm:grid-cols-2">
          <div className="space-y-2">
            <Label htmlFor="ded-free-days">Free absent days per month</Label>
            <Input
              id="ded-free-days"
              type="number"
              min={0}
              max={31}
              step={1}
              inputMode="numeric"
              className="h-11 bg-card font-mono"
              value={freeDays}
              onChange={(e) => setFreeDays(e.target.value)}
            />
            <p className="text-xs text-muted-foreground">
              The first {freeValid ? parsedFree : '…'} absence{(freeValid ? parsedFree : 2) === 1 ? '' : 's'} of every
              payroll month cost nothing.
            </p>
          </div>
          <div className="space-y-2">
            <Label htmlFor="ded-amount">Deduction per absent day (AED)</Label>
            <Input
              id="ded-amount"
              type="number"
              min={0}
              step="0.5"
              inputMode="decimal"
              className="h-11 bg-card font-mono"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
            />
            <p className="text-xs text-muted-foreground">
              Every absence after the free ones deducts AED {amountValid ? parsedAmount : '…'} from the
              employee&apos;s net salary.
            </p>
          </div>
        </div>

        <div className="mt-4 flex flex-wrap items-center gap-3">
          <Button
            onClick={submit}
            disabled={saving || !freeValid || !amountValid || !dirty}
            className="brand-gradient font-semibold text-white"
          >
            {saving ? <Loader2 size={15} className="mr-1 animate-spin" /> : <Save size={15} className="mr-1" />}
            Save Rule
          </Button>
          {dirty && <span className="text-xs text-amber-500">Unsaved changes</span>}
          {settings.updated_at && (
            <span className="ml-auto text-xs text-muted-foreground">
              Last changed{settings.updated_by_name ? ` by ${settings.updated_by_name}` : ''}
              {' '}{fmtDateTime(settings.updated_at)}
            </span>
          )}
        </div>
      </div>

      {/* live rule preview */}
      <div className="card-glow rounded-xl border bg-card p-5">
        <h4 className="text-sm font-semibold">Rule preview</h4>
        <p className="mt-0.5 text-xs text-muted-foreground">
          Try it: how much is deducted when an employee is absent a given number of days in one payroll month.
        </p>
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-2">
            <Label htmlFor="ded-try" className="text-xs">Absent days</Label>
            <Input
              id="ded-try"
              type="number"
              min={0}
              step={1}
              inputMode="numeric"
              className="h-9 w-24 bg-card font-mono"
              value={tryDays}
              onChange={(e) => setTryDays(e.target.value)}
            />
          </div>
          <p className="text-sm">
            <span className="font-mono text-muted-foreground">
              ({tryN} − {freeValid ? parsedFree : '…'}) free-allowance
            </span>
            {' '}
            <span className="font-mono font-semibold text-red-500">
              = AED {tryDeduction.toFixed(2)}
            </span>
          </p>
        </div>
        <div className="mt-4 overflow-hidden rounded-lg border">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b bg-muted/40">
                <th className="px-3 py-1.5 text-left text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">Absent days in the month</th>
                <th className="px-3 py-1.5 text-right text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">Chargeable</th>
                <th className="px-3 py-1.5 text-right text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">Absent deduction</th>
              </tr>
            </thead>
            <tbody>
              {[0, 1, 2, 3, 5, 8].map((n) => {
                const chargeable = Math.max(n - (freeValid ? parsedFree : 0), 0);
                const value = round2(chargeable * (amountValid ? parsedAmount : 0));
                return (
                  <tr key={n} className={cn('border-b last:border-0', n === tryN && 'bg-brand/5')}>
                    <td className="px-3 py-1.5 font-mono text-xs">{n}</td>
                    <td className="px-3 py-1.5 text-right font-mono text-xs">{chargeable}</td>
                    <td className={cn('px-3 py-1.5 text-right font-mono text-xs font-semibold', value > 0 && 'text-red-500')}>
                      AED {value.toFixed(2)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <p className="mt-3 text-xs text-muted-foreground">
          Saving applies to the next payroll generation. DRAFT periods recalculate automatically the
          next time they are viewed; FINALIZED periods stay exactly as they were paid.
        </p>
      </div>
    </motion.section>
  );
}

/** round to 2 decimals (same as the payroll engine) */
function round2(n: number): number { return Math.round(n * 100) / 100; }

// ---------------------------------------------------------------------------
// CUSTOM RATES (the third tab) — per-employee × trade flat hourly overrides.
// Everyone without a card keeps following the GLOBAL rate grid (Trades tab).
// A custom-rated trade is painted TEAL in the Salary Sheet — a color no other
// part of the system uses.
// ---------------------------------------------------------------------------

/** teal badge classes — THE custom-rate color (unused anywhere else) */
const CUSTOM_RATE_BADGE = 'border-teal-500/30 bg-teal-500/10 text-teal-600 dark:text-teal-400';

/** the trade's global rate span today (min–max of the six grid cells) —
 *  shown on a card so the override can be compared at a glance */
const globalRateSpan = (t: TradeWithRates): { min: number; max: number } | null => {
  const rates = t.current_rates.map((r) => r.hourly_rate).filter((n) => Number.isFinite(n));
  if (rates.length === 0) return null;
  return { min: Math.min(...rates), max: Math.max(...rates) };
};

function CustomRateCard({ rate, trade, isCurrentTrade, bookLabel, onEdit, onRemove }: {
  rate: EmployeeTradeRate;
  trade: TradeWithRates | undefined;
  isCurrentTrade: boolean;
  bookLabel: string;
  onEdit: () => void;
  onRemove: () => void;
}) {
  const span = trade ? globalRateSpan(trade) : null;
  const today = localTodayYMD();
  const future = rate.effective_from > today;
  return (
    <motion.section
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.25, ease: EASE }}
      className="relative overflow-hidden rounded-xl border border-teal-500/25 bg-card p-5"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h4 className="flex items-center gap-2 truncate text-base font-semibold">
            <Gem size={15} className="shrink-0 text-teal-500" /> {rate.trade_name}
          </h4>
          {trade && (
            <p className="mt-1 inline-flex items-center gap-1 rounded-full border bg-muted/40 px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
              <GitBranch size={11} className="shrink-0" /> {bookLabel}
            </p>
          )}
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
            <span className={cn('inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-semibold uppercase tracking-wide', CUSTOM_RATE_BADGE)}>
              <BadgeDollarSign size={11} /> Custom rate
            </span>
            {isCurrentTrade && (
              <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/25 bg-emerald-500/10 px-2 py-0.5 text-[11px] font-medium text-emerald-500">
                <Sparkles size={11} /> Live — current trade
              </span>
            )}
            {future && (
              <span className="inline-flex items-center gap-1 rounded-full border border-amber-500/25 bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium text-amber-500">
                <CalendarClock size={11} /> Starts {fmtDate(rate.effective_from)}
              </span>
            )}
          </div>
        </div>
        <p className="shrink-0 text-right font-mono text-lg font-bold text-teal-600 dark:text-teal-400">
          AED {rate.hourly_rate.toFixed(2)}
          <span className="block text-[10px] font-normal text-muted-foreground">per hour</span>
        </p>
      </div>

      <p className="mt-3 text-xs text-muted-foreground">
        Effective from <span className="font-medium text-foreground">{fmtDate(rate.effective_from)}</span>
        {rate.effective_to != null && (
          <> until <span className="font-medium text-foreground">{fmtDate(rate.effective_to)}</span></>
        )}
        {' '}— overrides the whole role × tier grid for this employee on this trade.
        {span && (
          <> Global grid today: <span className="font-mono">AED {span.min}–{span.max}/h</span>.</>
        )}
      </p>

      <div className="mt-4 flex flex-wrap gap-2">
        <Button variant="outline" size="sm" onClick={onEdit}>
          <Pencil size={13} /> Edit Rate
        </Button>
        <Button variant="ghost" size="sm" className="text-rose-500 hover:text-rose-600" onClick={onRemove}>
          <Trash2 size={13} /> Remove
        </Button>
      </div>
    </motion.section>
  );
}

function AddCustomRateDialog({ open, onOpenChange, employee, trades, existing, isSuperAdmin }: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  employee: EmployeeVM | null;
  trades: TradeWithRates[];
  /** the employee's open custom-rate cards (to warn on replace) */
  existing: EmployeeTradeRate[];
  isSuperAdmin: boolean;
}) {
  const [tradeId, setTradeId] = useState<string>('__none__');
  const [rate, setRate] = useState('');
  const [effectiveFrom, setEffectiveFrom] = useState(localTodayYMD());
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (open) {
      setTradeId('__none__');
      setRate('');
      setEffectiveFrom(localTodayYMD());
    }
  }, [open]);

  if (!employee) return null;

  const parsed = Number(rate);
  const rateValid = rate.trim() !== '' && Number.isFinite(parsed) && parsed >= 0;
  const existingCard = existing.find((c) => c.trade_id === tradeId) ?? null;
  const activeTrades = trades.filter((t) => t.is_active);

  const submit = async (): Promise<void> => {
    if (tradeId === '__none__') { toast.error('Pick a trade for this custom rate'); return; }
    if (!rateValid) { toast.error('Hourly rate must be 0 or more'); return; }
    if (!effectiveFrom) { toast.error('Pick an effective date'); return; }
    setSaving(true);
    try {
      await dataApi.upsertEmployeeTradeRate({
        employee_id: employee.id,
        trade_id: tradeId,
        hourly_rate: round2(parsed),
        effective_from: effectiveFrom,
      });
      toast.success('Custom rate saved', {
        description: `${employee.full_name} — ${activeTrades.find((t) => t.id === tradeId)?.name ?? 'trade'} `
          + `at AED ${round2(parsed).toFixed(2)}/h from ${fmtDate(effectiveFrom)}. `
          + 'The Salary Sheet paints this trade teal.',
      });
      onOpenChange(false);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to save the custom rate');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(v) => { if (!saving) onOpenChange(v); }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Gem size={16} className="text-teal-500" /> Add Custom Rate
          </DialogTitle>
          <DialogDescription>
            A flat hourly rate for {employee.full_name} on one trade — it replaces the whole
            role × tier grid for that employee. Every other employee keeps the global rates.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <div className="space-y-2">
            <Label>Trade *</Label>
            <Select value={tradeId} onValueChange={setTradeId}>
              <SelectTrigger className="h-11 bg-card" aria-label="Trade for the custom rate"><SelectValue /></SelectTrigger>
              <SelectContent>
                {activeTrades.map((t) => (
                  <SelectItem key={t.id} value={t.id}>
                    <span className="flex items-center gap-1.5">
                      {t.name}
                      {existing.some((c) => c.trade_id === t.id) && (
                        <Gem size={11} className="text-teal-500" aria-label="already custom-rated" />
                      )}
                    </span>
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {existingCard && (
              <p className="text-[11px] text-amber-500">
                {employee.full_name} already has a custom rate of AED {existingCard.hourly_rate.toFixed(2)}/h on this
                trade — saving REPLACES it (the previous period closes the day before the new effective date).
              </p>
            )}
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-2">
              <Label>Hourly rate (AED) *</Label>
              <Input
                type="number" min={0} step={0.25} inputMode="decimal"
                className="h-11 bg-card font-mono"
                placeholder="e.g. 12.5"
                value={rate}
                onChange={(e) => setRate(e.target.value)}
              />
            </div>
            <div className="space-y-2">
              <Label>Effective from *</Label>
              <Input
                type="date"
                className="h-11 bg-card"
                value={effectiveFrom}
                min={isSuperAdmin ? undefined : localTodayYMD()}
                onChange={(e) => setEffectiveFrom(e.target.value)}
              />
            </div>
          </div>
          <p className="text-xs text-muted-foreground">
            {isSuperAdmin
              ? 'Backdating re-prices earlier work in DRAFT payroll only — finalized payroll stays as paid.'
              : 'Future dates are allowed; backdating requires a super admin.'}
          </p>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={saving}>Cancel</Button>
          <Button
            onClick={submit}
            disabled={saving || tradeId === '__none__' || !rateValid || !effectiveFrom}
            className="brand-gradient font-semibold text-white"
          >
            {saving ? <Loader2 size={15} className="mr-1 animate-spin" /> : <Plus size={15} className="mr-1" />}
            Save Custom Rate
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function EditCustomRateDialog({ target, employee, open, onOpenChange, isSuperAdmin }: {
  target: EmployeeTradeRate | null;
  employee: EmployeeVM | null;
  open: boolean;
  onOpenChange: (v: boolean) => void;
  isSuperAdmin: boolean;
}) {
  const [rate, setRate] = useState('');
  const [effectiveFrom, setEffectiveFrom] = useState(localTodayYMD());
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (open && target) {
      setRate(String(target.hourly_rate));
      setEffectiveFrom(localTodayYMD());
    }
  }, [open, target]);

  if (!target || !employee) return null;

  const parsed = Number(rate);
  const rateValid = rate.trim() !== '' && Number.isFinite(parsed) && parsed >= 0;
  const changed = rateValid && (round2(parsed) !== target.hourly_rate || effectiveFrom !== target.effective_from);

  const submit = async (): Promise<void> => {
    if (!rateValid) { toast.error('Hourly rate must be 0 or more'); return; }
    if (!effectiveFrom) { toast.error('Pick an effective date'); return; }
    if (!changed) { onOpenChange(false); return; }
    setSaving(true);
    try {
      await dataApi.upsertEmployeeTradeRate({
        employee_id: employee.id,
        trade_id: target.trade_id,
        hourly_rate: round2(parsed),
        effective_from: effectiveFrom,
      });
      toast.success('Custom rate updated', {
        description: `${target.trade_name} — AED ${round2(parsed).toFixed(2)}/h effective ${fmtDate(effectiveFrom)}. `
          + 'Worked hours before that date keep their original rate.',
      });
      onOpenChange(false);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to update the custom rate');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(v) => { if (!saving) onOpenChange(v); }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Gem size={16} className="text-teal-500" /> {target.trade_name} — custom rate
          </DialogTitle>
          <DialogDescription>
            {employee.full_name}. A change closes the previous period and starts a new one from
            the effective date — historical payroll is never silently re-priced.
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-2">
            <Label>Hourly rate (AED) *</Label>
            <Input
              type="number" min={0} step={0.25} inputMode="decimal"
              className="h-11 bg-card font-mono"
              value={rate}
              onChange={(e) => setRate(e.target.value)}
            />
          </div>
          <div className="space-y-2">
            <Label>Effective from *</Label>
            <Input
              type="date"
              className="h-11 bg-card"
              value={effectiveFrom}
              min={isSuperAdmin ? undefined : localTodayYMD()}
              onChange={(e) => setEffectiveFrom(e.target.value)}
            />
          </div>
        </div>
        {changed && (
          <p className="text-xs text-teal-600 dark:text-teal-400">
            AED {round2(parsed).toFixed(2)}/h effective {fmtDate(effectiveFrom)}
            {effectiveFrom !== target.effective_from && ` (was ${fmtDate(target.effective_from)})`}.
          </p>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={saving}>Cancel</Button>
          <Button onClick={submit} disabled={saving || !rateValid || !changed} className="brand-gradient font-semibold text-white">
            {saving ? <Loader2 size={15} className="mr-1 animate-spin" /> : null} Save Change
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function RemoveCustomRateDialog({ target, employee, open, onOpenChange }: {
  target: EmployeeTradeRate | null;
  employee: EmployeeVM | null;
  open: boolean;
  onOpenChange: (v: boolean) => void;
}) {
  const [removing, setRemoving] = useState(false);

  if (!target || !employee) return null;

  const confirm = async (): Promise<void> => {
    setRemoving(true);
    try {
      await dataApi.deleteEmployeeTradeRate(employee.id, target.trade_id);
      toast.success('Custom rate removed', {
        description: `${employee.full_name} follows the global ${target.trade_name} rates again from today. `
          + 'Past payroll keeps its price.',
      });
      onOpenChange(false);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to remove the custom rate');
    } finally {
      setRemoving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(v) => { if (!removing) onOpenChange(v); }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Remove custom rate?</DialogTitle>
          <DialogDescription>
            {employee.full_name} — {target.trade_name} at AED {target.hourly_rate.toFixed(2)}/h.
            From today the employee rejoins the GLOBAL rate grid for this trade; worked hours
            before today keep the custom rate (the period is closed, not erased).
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={removing}>Cancel</Button>
          <Button variant="destructive" onClick={confirm} disabled={removing}>
            {removing ? <Loader2 size={15} className="mr-1 animate-spin" /> : <Trash2 size={15} className="mr-1" />}
            Remove Card
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function CustomRatesTab({ employees, trades, isSuperAdmin, bookLabel }: {
  employees: EmployeeVM[] | null;
  trades: TradeWithRates[] | null;
  isSuperAdmin: boolean;
  bookLabel: (t: TradeWithRates) => string;
}) {
  const customRatesVersion = useRealtimeVersion(['employee_trade_rate']);
  const [allCustomRates, setAllCustomRates] = useState<EmployeeTradeRate[] | null>(null);
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [editTarget, setEditTarget] = useState<EmployeeTradeRate | null>(null);
  const [removeTarget, setRemoveTarget] = useState<EmployeeTradeRate | null>(null);

  useEffect(() => {
    let cancelled = false;
    dataApi.listEmployeeTradeRates()
      .then((rows) => { if (!cancelled) setAllCustomRates(rows); })
      .catch(() => { if (!cancelled) setAllCustomRates([]); });
    return () => { cancelled = true; };
  }, [customRatesVersion]);

  const customEmployeeIds = useMemo(
    () => new Set((allCustomRates ?? []).map((r) => r.employee_id)),
    [allCustomRates],
  );

  const selectable = useMemo(
    () => (employees ?? []).filter((e) => e.status !== 'deleted'),
    [employees],
  );

  // search by NAME or employee ID (position kept as a bonus match)
  const results = useMemo(() => {
    const q = query.trim().toLowerCase();
    const base = q === ''
      ? selectable
      : selectable.filter((e) =>
        e.full_name.toLowerCase().includes(q)
        || e.employee_code.toLowerCase().includes(q)
        || (e.position ?? '').toLowerCase().includes(q));
    // custom-rated employees first, then alphabetical; cap the no-query list
    return [...base].sort((a, b) => {
      const ca = customEmployeeIds.has(a.id) ? 0 : 1;
      const cb = customEmployeeIds.has(b.id) ? 0 : 1;
      if (ca !== cb) return ca - cb;
      return a.full_name.localeCompare(b.full_name);
    }).slice(0, q === '' ? 8 : 30);
  }, [selectable, query, customEmployeeIds]);

  const selected = useMemo(
    () => selectable.find((e) => e.id === selectedId) ?? null,
    [selectable, selectedId],
  );
  const cards = useMemo(
    () => (allCustomRates ?? []).filter((r) => r.employee_id === selectedId),
    [allCustomRates, selectedId],
  );

  return (
    <div className="space-y-4">
      {/* search + employee picker */}
      <div className="card-glow rounded-xl border bg-card p-5">
        <h3 className="flex items-center gap-2 text-base font-semibold">
          <Search size={15} className="text-brand" /> Find an employee
        </h3>
        <p className="mt-0.5 text-xs text-muted-foreground">
          Search by <span className="font-medium text-foreground">name or employee ID</span> — then manage
          that employee&apos;s custom rate cards.
          {allCustomRates && allCustomRates.length > 0 && (
            <> {new Set(allCustomRates.map((r) => r.employee_id)).size} employee
            {new Set(allCustomRates.map((r) => r.employee_id)).size === 1 ? '' : 's'} currently on custom rates.</>
          )}
        </p>
        <div className="relative mt-3">
          <Search size={15} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
          <Input
            id="custom-rate-search"
            className="h-11 bg-card pl-9"
            placeholder="Name or employee ID — e.g. Rajesh Kumar / PUL-2026-001"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        {employees === null ? (
          <div className="mt-3 space-y-2">
            <Skeleton className="h-12 rounded-lg" />
            <Skeleton className="h-12 rounded-lg" />
          </div>
        ) : results.length === 0 ? (
          <p className="mt-3 rounded-lg border bg-muted/30 p-3 text-sm text-muted-foreground">
            No employee matches “{query.trim()}”.
          </p>
        ) : (
          <div className="mt-3 max-h-64 space-y-1.5 overflow-y-auto pr-1">
            {results.map((e) => (
              <button
                key={e.id}
                type="button"
                onClick={() => setSelectedId(e.id)}
                className={cn(
                  'flex w-full items-center gap-3 rounded-lg border px-3 py-2 text-left transition-colors',
                  e.id === selectedId
                    ? 'border-teal-500/40 bg-teal-500/[0.07]'
                    : 'border-border/60 bg-card hover:bg-muted/40',
                )}
              >
                <span className="flex size-9 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-brand/15 text-[11px] font-bold text-brand">
                  {e.photo ? <img src={e.photo} alt="" className="size-full object-cover" /> : initials(e.full_name)}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1.5 truncate text-sm font-medium">
                    {e.full_name}
                    {customEmployeeIds.has(e.id) && (
                      <span className={cn('inline-flex items-center gap-0.5 rounded-full border px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wide', CUSTOM_RATE_BADGE)}>
                        <Gem size={9} /> custom
                      </span>
                    )}
                  </span>
                  <span className="block truncate font-mono text-[11px] text-muted-foreground">
                    {e.employee_code} · {e.position ?? 'No position'}
                  </span>
                </span>
                <span className="shrink-0 text-right text-[11px] text-muted-foreground">
                  {e.site_name ?? <span className="text-amber-500">Idle</span>}
                </span>
              </button>
            ))}
            {query.trim() === '' && selectable.length > 8 && (
              <p className="px-1 pt-1 text-[11px] text-muted-foreground">
                Showing 8 of {selectable.length} — type to narrow by name or ID.
              </p>
            )}
          </div>
        )}
      </div>

      {/* selected employee panel */}
      {selected ? (
        <motion.div
          key={selected.id}
          initial={{ opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.3, ease: EASE }}
          className="space-y-4"
        >
          <div className="card-glow rounded-xl border bg-card p-5">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="flex items-center gap-3">
                <span className="flex size-12 shrink-0 items-center justify-center overflow-hidden rounded-xl bg-brand/15 text-sm font-bold text-brand">
                  {selected.photo ? <img src={selected.photo} alt="" className="size-full object-cover" /> : initials(selected.full_name)}
                </span>
                <div>
                  <h3 className="text-lg font-semibold">{selected.full_name}</h3>
                  <p className="font-mono text-[11px] text-muted-foreground">
                    {selected.employee_code} · {selected.position ?? 'No position'} · {selected.site_name ?? 'Idle'}
                  </p>
                  <p className="mt-1 text-xs text-muted-foreground">
                    Current trade:{' '}
                    <span className="font-medium text-foreground">{selected.trade_name ?? 'none'}</span>
                    {' '}({ROLE_LABEL[selected.salary_role] ?? selected.salary_role})
                    — without a card the global grid prices every trade.
                  </p>
                </div>
              </div>
              <Button onClick={() => setAddOpen(true)} className="brand-gradient font-semibold text-white">
                <Plus size={15} className="mr-1.5" /> Add Custom Rate
              </Button>
            </div>
          </div>

          {allCustomRates === null ? (
            <div className="grid gap-4 md:grid-cols-2">
              <Skeleton className="h-44 rounded-xl" />
              <Skeleton className="h-44 rounded-xl" />
            </div>
          ) : cards.length === 0 ? (
            <EmptyState
              icon={<Gem size={22} className="text-teal-500" />}
              title="No custom rates — global rates apply"
              description={`${selected.full_name} follows the global trade rate system (role × experience tier per trade). Add a card to give one trade a negotiated flat rate for this employee only.`}
            />
          ) : (
            <div className="grid gap-4 md:grid-cols-2">
              {cards.map((c) => {
                const t = trades?.find((x) => x.id === c.trade_id);
                return (
                  <CustomRateCard
                    key={c.id}
                    rate={c}
                    trade={t}
                    isCurrentTrade={c.trade_id === selected.trade_id}
                    bookLabel={t ? bookLabel(t) : 'Unknown book'}
                    onEdit={() => setEditTarget(c)}
                    onRemove={() => setRemoveTarget(c)}
                  />
                );
              })}
            </div>
          )}
        </motion.div>
      ) : (
        <EmptyState
          icon={<Gem size={22} className="text-teal-500" />}
          title="Pick an employee to manage their custom rates"
          description="Custom rates are per-employee trade price overrides — negotiated flat hourly rates that replace the global role × tier grid for that employee on that trade. Everyone else keeps following the global rates system."
        />
      )}

      <AddCustomRateDialog
        open={addOpen}
        onOpenChange={setAddOpen}
        employee={selected}
        trades={trades ?? []}
        existing={cards}
        isSuperAdmin={isSuperAdmin}
      />
      <EditCustomRateDialog
        target={editTarget}
        employee={selected}
        open={editTarget !== null}
        onOpenChange={(v) => { if (!v) setEditTarget(null); }}
        isSuperAdmin={isSuperAdmin}
      />
      <RemoveCustomRateDialog
        target={removeTarget}
        employee={selected}
        open={removeTarget !== null}
        onOpenChange={(v) => { if (!v) setRemoveTarget(null); }}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------
export function TradePage() {
  const realtimeVersion = useRealtimeVersion(['trades', 'trade_rate_history', 'employee_trade_rate', 'payroll_period', 'payroll_employee', 'employee', 'site', 'branch']);
  const isSuperAdmin = useAuthStore((s) => s.user?.role) === 'super_admin';

  const [trades, setTrades] = useState<TradeWithRates[] | null>(null);
  const [showInactive, setShowInactive] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [ratesTarget, setRatesTarget] = useState<TradeWithRates | null>(null);
  const [editTarget, setEditTarget] = useState<TradeWithRates | null>(null);

  // ---- branch lens (Trades tab) — branches / sites / employees of the org ---
  /** 'all' | branch id | '__none__' (sites without an owner branch) */
  const [branchFilter, setBranchFilter] = useState('all');
  const [branches, setBranches] = useState<BranchWithCount[] | null>(null);
  const [sites, setSites] = useState<Site[] | null>(null);
  const [employees, setEmployees] = useState<EmployeeVM[] | null>(null);

  useEffect(() => {
    let cancelled = false;
    dataApi.listTrades()
      .then((rows) => { if (!cancelled) setTrades(rows); })
      .catch((err) => {
        if (!cancelled) {
          setTrades([]);
          toast.error(err instanceof Error ? err.message : 'Failed to load trades');
        }
      });
    return () => { cancelled = true; };
  }, [realtimeVersion]);

  // the branch lens data — failures fall back to empty lists (the All-branches
  // view keeps working even without them)
  useEffect(() => {
    let cancelled = false;
    Promise.all([
      dataApi.listBranches().catch(() => [] as BranchWithCount[]),
      dataApi.listSites().catch(() => [] as Site[]),
      dataApi.listEmployees().catch(() => [] as EmployeeVM[]),
    ]).then(([brs, sts, emps]) => {
      if (cancelled) return;
      setBranches(brs);
      setSites(sts);
      setEmployees(emps);
    });
    return () => { cancelled = true; };
  }, [realtimeVersion]);

  // site id → owning branch id (an employee's branch = their site's branch)
  const branchIdOfSite = useMemo(
    () => new Map((sites ?? []).map((s) => [s.id, s.branch_id ?? null] as const)),
    [sites],
  );
  const branchNameOf = useMemo(
    () => new Map((branches ?? []).map((b) => [b.id, b.name] as const)),
    [branches],
  );

  /** trade id → how many of the picked branch's ACTIVE employees carry it,
   *  plus that branch's total active-employee count */
  const branchUsage = useMemo(() => {
    const counts = new Map<string, number>();
    let employeeCount = 0;
    (employees ?? []).forEach((e) => {
      if (e.status !== 'active') return;
      const branch = e.current_site_id ? branchIdOfSite.get(e.current_site_id) ?? null : null;
      if (branchFilter !== 'all' && branch !== branchFilter) return;
      employeeCount += 1;
      if (e.trade_id) counts.set(e.trade_id, (counts.get(e.trade_id) ?? 0) + 1);
    });
    return { counts, employeeCount };
  }, [employees, branchIdOfSite, branchFilter]);

  const branchScopeName = branchFilter === 'all'
    ? null
    : branchNameOf.get(branchFilter) ?? 'this branch';

  // branch-owned books: a specific branch shows ITS trades plus the shared
  // All-Branches book; "All branches" shows everything the viewer may see
  // (listTrades already scopes a normal admin to the shared book + their
  // granted branches' books)
  const visible = useMemo(() => {
    const list = (trades ?? []).filter((t) => t.is_active || showInactive);
    if (branchFilter === 'all') return list;
    return list.filter((t) => t.branch_id === null || t.branch_id === branchFilter);
  }, [trades, showInactive, branchFilter]);

  /** the label of a trade's owning book */
  const bookLabel = (t: TradeWithRates): string =>
    t.branch_id === null ? 'All branches' : branchNameOf.get(t.branch_id) ?? 'another branch';

  /** super admin manages every book; a normal admin only their granted
   *  branches' books (never the shared All-Branches book) */
  const canManage = (t: TradeWithRates): boolean => {
    if (isSuperAdmin) return true;
    if (t.branch_id === null) return false;
    return (branches ?? []).some((b) => b.id === t.branch_id);
  };

  return (
    <div className="mx-auto max-w-6xl space-y-4">
      <SectionTitle
        icon={<Wrench size={16} />}
        title="Trade / Deduction Management"
        sub="Branch-owned trades & effective-dated rates, the absent deduction rule, and per-employee custom rates"
      />

      <Tabs defaultValue="trades" className="space-y-4">
        <TabsList>
          <TabsTrigger value="trades">
            <Wrench size={14} className="mr-1.5" /> Trades
          </TabsTrigger>
          <TabsTrigger value="deductions">
            <Percent size={14} className="mr-1.5" /> Deductions
          </TabsTrigger>
          <TabsTrigger value="custom-rates">
            <Gem size={14} className="mr-1.5" /> Custom Rates
          </TabsTrigger>
        </TabsList>

        {/* ---- TRADES tab ------------------------------------------------- */}
        <TabsContent value="trades" className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-3">
              <div
                className="flex items-center gap-1.5 text-xs text-muted-foreground"
                title="Each branch owns its own trades and rates — the same trade can carry different rates in another branch"
              >
                <GitBranch size={14} className="shrink-0" />
                <Select value={branchFilter} onValueChange={setBranchFilter}>
                  <SelectTrigger className="h-9 w-44 bg-card text-xs" aria-label="Filter trades by branch">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">All branches</SelectItem>
                    {(branches ?? []).map((b) => (
                      <SelectItem key={b.id} value={b.id}>{b.name}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <label className="inline-flex cursor-pointer select-none items-center gap-2 text-sm text-muted-foreground">
                <Switch checked={showInactive} onCheckedChange={setShowInactive} aria-label="Show inactive trades" />
                Show inactive trades
              </label>
            </div>
            <Button onClick={() => setCreateOpen(true)} className="brand-gradient font-semibold text-white shadow-lg shadow-[var(--glow)] transition-transform active:scale-[0.98]">
              <Plus size={16} className="mr-1.5" /> Add Trade
            </Button>
          </div>

          {branchScopeName && (
            <p className="text-xs text-muted-foreground">
              <span className="font-semibold text-foreground">{branchScopeName}</span>
              {' '}— its own trade books plus the shared All-Branches book: {visible.length} trade{visible.length === 1 ? '' : 's'}.
              {branchUsage.employeeCount > 0 && (
                <> {branchUsage.employeeCount} active employee{branchUsage.employeeCount === 1 ? '' : 's'} work{branchUsage.employeeCount === 1 ? 's' : ''} here.</>
              )}
            </p>
          )}
          {!isSuperAdmin && branchFilter === 'all' && (
            <p className="text-xs text-muted-foreground">
              Showing the shared All-Branches book{branches && branches.length > 0 ? ` plus your granted ${branches.length === 1 ? 'branch' : `${branches.length} branches`}` : ''} — each book keeps its own rates.
            </p>
          )}

          {trades === null ? (
            <div className="grid gap-4 md:grid-cols-2">
              {[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-64 rounded-xl" />)}
            </div>
          ) : visible.length === 0 ? (
            <EmptyState
              icon={<Wrench size={22} />}
              title={branchFilter !== 'all'
                ? 'No trades in this branch yet'
                : showInactive ? 'No trades yet' : 'No active trades'}
              description={branchFilter !== 'all'
                ? 'This branch has no trade of its own yet — add one with its six rate cells, or use the shared All-Branches book.'
                : 'Create a trade with its six rate cells to start pricing salary — pick the branch that owns it and its rates.'}
            />
          ) : (
            <div className="grid gap-4 md:grid-cols-2">
              {visible.map((t, i) => (
                <TradeCard
                  key={t.id}
                  trade={t}
                  index={i}
                  onEditRates={() => setRatesTarget(t)}
                  onEditDetails={() => setEditTarget(t)}
                  usage={branchScopeName ? { count: branchUsage.counts.get(t.id) ?? 0, label: branchScopeName } : undefined}
                  branchLabel={bookLabel(t)}
                  canManage={canManage(t)}
                />
              ))}
            </div>
          )}
        </TabsContent>

        {/* ---- DEDUCTIONS tab (Deduction Management) ---------------------- */}
        <TabsContent value="deductions">
          <DeductionSettingsCard />
        </TabsContent>

        {/* ---- CUSTOM RATES tab (per-employee trade rate overrides) -------- */}
        <TabsContent value="custom-rates">
          <CustomRatesTab
            employees={employees}
            trades={trades}
            isSuperAdmin={isSuperAdmin}
            bookLabel={bookLabel}
          />
        </TabsContent>
      </Tabs>

      <CreateTradeDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        branches={branches ?? []}
        defaultBranchId={branchFilter === 'all' ? null : branchFilter}
        isSuperAdmin={isSuperAdmin}
      />
      <EditRatesDialog
        trade={ratesTarget}
        open={ratesTarget !== null}
        onOpenChange={(v) => { if (!v) setRatesTarget(null); }}
        isSuperAdmin={isSuperAdmin}
        branchLabel={ratesTarget ? bookLabel(ratesTarget) : null}
      />
      <EditTradeDialog
        trade={editTarget}
        open={editTarget !== null}
        onOpenChange={(v) => { if (!v) setEditTarget(null); }}
        branches={branches ?? []}
        isSuperAdmin={isSuperAdmin}
      />
    </div>
  );
}
