'use client';

// ============================================================================
// PULSE Workforce OS — Camp rent due-date alerts (universal, hourly)
// ----------------------------------------------------------------------------
// The camp-rent twin of the ICP expiry alert — COMPLETELY SEPARATE by design:
//   • its own localStorage snooze state (pulse_camp_rent_alert_v1) — snoozing
//     one popup never touches the other;
//   • its own Site Settings toggle (notif_camp_rent_enabled);
//   • it is mounted ONCE at the app-shell level (camp-rent-global-alert) so
//     it flashes on ANY page for every account that may open the Camps menu.
//
// Eligibility (PRD — user rules): every ACTIVE camp whose rent_due_date is
// inside the 7-day window (or already overdue) is listed. The popup repeats
// HOURLY until the rent is marked paid — marking paid sets a next due date
// more than a week out, which removes the camp from the list. Camps that
// share a due date (or fall in the window the same day) all appear together
// in one popup, with a "Go to Camps" link.
//
// Row colours follow the Camps page chips: ≤ 3 days (or overdue) = red,
// 4–7 days = orange.
// ============================================================================

import { Banknote, CalendarClock, TriangleAlert } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import {
  CAMP_RENT_ALERT_ADVANCE_DAYS, campRentDaysLeft, rentAlertEligible, rentTier,
} from '@/lib/camp-rent';
import { dataApi } from '@/lib/data';
import { fmtDate } from '@/lib/format';
import { menuAllows } from '@/lib/menus';
import { cn } from '@/lib/utils';
import type { CampWithCount } from '@/lib/types';
import { useAppStore } from '@/store/app-store';
import { useAuthStore } from '@/store/auth-store';
import { useRealtimeVersion } from '@/store/realtime';
import { useSettingsStore } from '@/store/settings-store';

/** SEPARATE persistence from the ICP alert — one never touches the other. */
const ALERT_STATE_KEY = 'pulse_camp_rent_alert_v1';
const HOUR_MS = 60 * 60 * 1000;
/** how often the "is it time to flash?" check runs */
const TICK_MS = 30 * 1000;

interface AlertState {
  /** earliest epoch-ms the modal may pop up again (X close = now + 1h) */
  nextAt: number;
  /** epoch-ms snooze floor — "Remind me tomorrow" = start of the next day */
  snoozedUntil: number;
}

function loadAlertState(): AlertState {
  try {
    const raw = localStorage.getItem(ALERT_STATE_KEY);
    if (raw) {
      const p = JSON.parse(raw) as Partial<AlertState>;
      return {
        nextAt: Number(p.nextAt) || 0,
        snoozedUntil: Number(p.snoozedUntil) || 0,
      };
    }
  } catch { /* ignore corrupted state */ }
  return { nextAt: 0, snoozedUntil: 0 };
}

function persistAlertState(s: AlertState): void {
  try { localStorage.setItem(ALERT_STATE_KEY, JSON.stringify(s)); } catch { /* ignore */ }
}

/** start (local midnight) of the NEXT calendar day — "remind me tomorrow" */
function nextDayStart(): number {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() + 1);
  return d.getTime();
}

export function CampRentAlertModal({ camps, onGoToCamps }: {
  camps: CampWithCount[];
  onGoToCamps: () => void;
}) {
  const [open, setOpen] = useState(false);
  const openRef = useRef(false);
  const stateRef = useRef<AlertState>({ nextAt: 0, snoozedUntil: 0 });

  /** active camps whose rent is due within 7 days (or overdue) — sorted by
   *  days left so the most urgent rent reads first */
  const dueCamps = useMemo(
    () => camps
      .filter((c) => c.is_active && rentAlertEligible(campRentDaysLeft(c.rent_due_date)))
      .sort((a, b) => (campRentDaysLeft(a.rent_due_date) ?? 0) - (campRentDaysLeft(b.rent_due_date) ?? 0)),
    [camps],
  );

  const eligibleRef = useRef(dueCamps.length);
  const checkRef = useRef<() => void>(() => undefined);

  // load the persisted snooze / next-popup times once — BEFORE any check runs
  useEffect(() => { stateRef.current = loadAlertState(); }, []);

  // the hourly flash: check on mount + every 30s whether it is time again
  useEffect(() => {
    const check = () => {
      if (openRef.current || eligibleRef.current === 0) return;
      const now = Date.now();
      const s = stateRef.current;
      if (now < Math.max(s.nextAt, s.snoozedUntil)) return;
      openRef.current = true;
      setOpen(true);
    };
    checkRef.current = check;
    check();
    const iv = setInterval(check, TICK_MS);
    return () => clearInterval(iv);
  }, []);

  // re-check the moment camps arrive / eligibility changes (no 30s wait)
  useEffect(() => {
    eligibleRef.current = dueCamps.length;
    checkRef.current();
  }, [dueCamps.length]);

  /** hide the modal and remember when it may return */
  const dismiss = (nextAt: number, snoozedUntil?: number) => {
    openRef.current = false;
    setOpen(false);
    stateRef.current = { nextAt, snoozedUntil: snoozedUntil ?? stateRef.current.snoozedUntil };
    persistAlertState(stateRef.current);
  };

  const closeUntilNextHour = () => dismiss(Date.now() + HOUR_MS);
  const remindTomorrow = () => {
    const t = nextDayStart();
    dismiss(t, t);
  };

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) closeUntilNextHour(); }}>
      <DialogContent className="max-h-[85vh] overflow-y-auto border-amber-500/40 shadow-[0_0_50px_-12px_rgba(245,158,11,0.45)] sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-3 text-lg sm:text-xl">
            <span className="flex size-11 shrink-0 animate-pulse items-center justify-center rounded-full border border-amber-500/30 bg-amber-500/15">
              <Banknote size={22} className="text-amber-600 dark:text-amber-400" />
            </span>
            <span>
              Camp Rent Due
              <span className="ml-2 rounded-full border border-amber-500/25 bg-amber-500/10 px-2 py-0.5 text-xs font-bold text-amber-600 dark:text-amber-400">
                {dueCamps.length} camp{dueCamps.length === 1 ? '' : 's'}
              </span>
            </span>
          </DialogTitle>
          <DialogDescription>
            These camps have rent due <span className="font-medium text-foreground">within {CAMP_RENT_ALERT_ADVANCE_DAYS} days</span> (or overdue).
            This reminder flashes every hour until the rent is marked paid on the Camps page.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-2">
          {dueCamps.map((camp) => <RentRow key={camp.id} camp={camp} />)}
        </div>

        <DialogFooter className="flex-col gap-2 border-t pt-4 sm:flex-row sm:items-center sm:justify-between">
          <p className="order-2 text-[11px] text-muted-foreground sm:order-1">
            Closing (X) only hides it until <span className="font-medium text-foreground">next hour</span>.
          </p>
          <div className="order-1 flex flex-wrap gap-2 sm:order-2">
            <Button variant="outline" className="gap-1.5" onClick={remindTomorrow}>
              <CalendarClock size={14} /> Remind me tomorrow
            </Button>
            <Button
              className="brand-gradient gap-1.5 font-semibold text-white"
              onClick={() => { closeUntilNextHour(); onGoToCamps(); }}
            >
              <TriangleAlert size={14} /> Go to Camps
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function RentRow({ camp }: { camp: CampWithCount }) {
  const days = campRentDaysLeft(camp.rent_due_date) ?? 0;
  const tier = rentTier(days);
  const overdue = days < 0;
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-lg border px-3 py-2.5">
      <span
        className={cn(
          'shrink-0 rounded-full border px-2 py-0.5 text-[11px] font-bold',
          tier === 'red'
            ? 'border-rose-500/25 bg-rose-500/10 text-rose-600 dark:text-rose-400'
            : 'border-amber-500/25 bg-amber-500/10 text-amber-600 dark:text-amber-400',
        )}
      >
        {overdue ? `Overdue ${-days}d` : days === 0 ? 'Due today' : `${days}d left`}
      </span>
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-semibold">{camp.name}</p>
        <p className="truncate text-[11px] text-muted-foreground">
          {camp.location ?? 'No location'} · rent due {fmtDate(camp.rent_due_date, 'dd MMM yyyy')}
          {' '}· {camp.employee_count} {camp.employee_count === 1 ? 'resident' : 'residents'}
        </p>
      </div>
    </div>
  );
}

// ============================================================================
// Host — mounted ONCE in the application shell (src/app/page.tsx) next to the
// ICP expiry alert host. Gated by (a) the account being able to open the Camps
// menu and (b) the org-wide Site Settings toggle (Notifications → Camp rent
// alerts). It shares NOTHING with the ICP alert: separate state key, separate
// toggle, separate data.
// ============================================================================

/** how often the camp list is refreshed while signed in */
const RELOAD_MS = 5 * 60 * 1000;

export function CampRentGlobalAlert() {
  const user = useAuthStore((s) => s.user);
  const perms = useAuthStore((s) => s.menuPermissions);
  // same gate as the sidebar: super admins always, others via permission rows
  const allowed = !!user && (user.role === 'super_admin' || menuAllows(perms, 'camps'));
  // org-wide switch (Site Settings → Notifications) — default ON
  const enabled = useSettingsStore((s) => s.settings.notif_camp_rent_enabled) !== false;
  // camp data changed anywhere (own writes included) → reload the list at once
  // so a rent marked paid updates the popup IMMEDIATELY, not at the next
  // 5-minute tick (20270102a)
  const campVersion = useRealtimeVersion(['camp']);

  const [camps, setCamps] = useState<CampWithCount[] | null>(null);

  // eligible camps — loaded on mount + refreshed every 5 minutes AND whenever
  // camp data changes. A rent marked paid anywhere (any tab / admin) updates
  // the popup on every page without a reload.
  useEffect(() => {
    if (!allowed || !enabled) return;
    let cancelled = false;
    const load = () => {
      dataApi.listCamps()
        .then((list) => { if (!cancelled) setCamps(list); })
        .catch(() => undefined); // storage hiccup → simply no popup this cycle
    };
    load();
    const iv = setInterval(load, RELOAD_MS);
    return () => { cancelled = true; clearInterval(iv); };
  }, [allowed, enabled, campVersion]);

  if (!allowed || !enabled || camps === null) return null;

  return (
    <CampRentAlertModal
      camps={camps}
      onGoToCamps={() => {
        // jump from ANY page to the Camps page
        useAppStore.getState().navigateTo('camps');
      }}
    />
  );
}
