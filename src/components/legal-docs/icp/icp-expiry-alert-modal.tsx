'use client';

// ============================================================================
// PULSE Workforce OS — ICP hourly expiry alert modal (universal)
// ----------------------------------------------------------------------------
// The BIG on-screen expiry notification, mounted ONCE at the app-shell level
// by icp-global-alert.tsx so it flashes on ANY page (not only Legal /
// Documentation) for every account with Legal / Documentation access:
//   • while unresolved records are EXPIRED or inside the 5-day alert window
//     (PRD §7.1 eligibility + overdue rows), a large modal flashes on screen
//     every hour;
//   • each row has a "Go to record" button that deep-links to the owning
//     company sheet and opens the record's file;
//   • "Remind me tomorrow" snoozes the modal until the NEXT calendar day —
//     it is not shown again today;
//   • the close (X) at the top only dismisses it until the next hour;
//   • the snooze / next-popup times persist in localStorage, so refreshing
//     or navigating anywhere respects them.
// ============================================================================

import { CalendarClock, Clock, TriangleAlert } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import { ICP_ALERT_ADVANCE_DAYS, ICP_STATUS_STOPS_NOTIFICATIONS, icpDaysLeft } from '@/lib/icp';
import { fmtDate } from '@/lib/format';
import { cn } from '@/lib/utils';
import type { IcpTrackingRecord } from '@/lib/types';

const ALERT_STATE_KEY = 'pulse_icp_alert_modal_v1';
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

export function IcpExpiryAlertModal({ records, onOpenRecord }: {
  records: IcpTrackingRecord[];
  onOpenRecord: (r: IcpTrackingRecord) => void;
}) {
  const [open, setOpen] = useState(false);
  const openRef = useRef(false);
  const stateRef = useRef<AlertState>({ nextAt: 0, snoozedUntil: 0 });

  /** unresolved rows that are already expired or expire within 5 days —
   *  booked / received / cancelled rows stopped their reminders (PRD §7.1). */
  const { overdue, expiring } = useMemo(() => {
    const eligible = records.filter((r) => {
      if (ICP_STATUS_STOPS_NOTIFICATIONS.includes(r.tracking_status)) return false;
      const d = icpDaysLeft(r.actual_icp_expiry_date);
      return d !== null && d <= ICP_ALERT_ADVANCE_DAYS;
    });
    return {
      overdue: eligible.filter((r) => (icpDaysLeft(r.actual_icp_expiry_date) ?? 0) < 0),
      expiring: eligible.filter((r) => (icpDaysLeft(r.actual_icp_expiry_date) ?? 0) >= 0),
    };
  }, [records]);
  const eligibleRef = useRef(overdue.length + expiring.length);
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

  // re-check the moment records arrive / eligibility changes (no 30s wait)
  useEffect(() => {
    eligibleRef.current = overdue.length + expiring.length;
    checkRef.current();
  }, [overdue.length, expiring.length]);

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

  const total = overdue.length + expiring.length;

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) closeUntilNextHour(); }}>
      <DialogContent className="max-h-[85vh] overflow-y-auto border-rose-500/40 shadow-[0_0_50px_-12px_rgba(244,63,94,0.45)] sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-3 text-lg sm:text-xl">
            <span className="flex size-11 shrink-0 animate-pulse items-center justify-center rounded-full border border-rose-500/30 bg-rose-500/15">
              <TriangleAlert size={22} className="text-rose-600 dark:text-rose-400" />
            </span>
            <span>
              ICP Expiry Alert
              <span className="ml-2 rounded-full border border-rose-500/25 bg-rose-500/10 px-2 py-0.5 text-xs font-bold text-rose-600 dark:text-rose-400">
                {total} record{total === 1 ? '' : 's'}
              </span>
            </span>
          </DialogTitle>
          <DialogDescription>
            These workers are <span className="font-medium text-foreground">expired or inside the {ICP_ALERT_ADVANCE_DAYS}-day alert window</span> and still need an appointment booked.
            This reminder flashes every hour until it is resolved.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          {overdue.length > 0 && (
            <section className="space-y-2">
              <p className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-rose-600 dark:text-rose-400">
                <TriangleAlert size={12} /> Expired — overdue ({overdue.length})
              </p>
              <div className="space-y-2">
                {overdue.map((r) => <AlertRow key={r.id} record={r} onGo={closeUntilNextHour} onOpenRecord={onOpenRecord} />)}
              </div>
            </section>
          )}
          {expiring.length > 0 && (
            <section className="space-y-2">
              <p className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-amber-600 dark:text-amber-400">
                <Clock size={12} /> Expiring within {ICP_ALERT_ADVANCE_DAYS} days ({expiring.length})
              </p>
              <div className="space-y-2">
                {expiring.map((r) => <AlertRow key={r.id} record={r} onGo={closeUntilNextHour} onOpenRecord={onOpenRecord} />)}
              </div>
            </section>
          )}
        </div>

        <DialogFooter className="flex-col gap-2 border-t pt-4 sm:flex-row sm:items-center sm:justify-between">
          <p className="order-2 text-[11px] text-muted-foreground sm:order-1">
            Closing (X) only hides it until <span className="font-medium text-foreground">next hour</span>.
          </p>
          <Button variant="outline" className="order-1 gap-1.5 sm:order-2" onClick={remindTomorrow}>
            <CalendarClock size={14} /> Remind me tomorrow
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function AlertRow({ record, onGo, onOpenRecord }: {
  record: IcpTrackingRecord;
  onGo: () => void;
  onOpenRecord: (r: IcpTrackingRecord) => void;
}) {
  const days = icpDaysLeft(record.actual_icp_expiry_date) ?? 0;
  const overdue = days < 0;
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-lg border px-3 py-2.5">
      <span
        className={cn(
          'shrink-0 rounded-full border px-2 py-0.5 text-[11px] font-bold',
          overdue
            ? 'border-rose-500/25 bg-rose-500/10 text-rose-600 dark:text-rose-400'
            : 'border-amber-500/25 bg-amber-500/10 text-amber-600 dark:text-amber-400',
        )}
      >
        {overdue ? `Expired ${-days}d ago` : days === 0 ? 'Expires today' : `${days}d left`}
      </span>
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-semibold">{record.employee_name}</p>
        <p className="truncate text-[11px] text-muted-foreground">
          {record.company_name} · UID {record.unified_number || '—'} · expiry {fmtDate(record.actual_icp_expiry_date, 'dd MMM yyyy')}
        </p>
      </div>
      <Button
        size="sm"
        variant="outline"
        className="h-8 shrink-0 gap-1.5"
        onClick={() => { onGo(); onOpenRecord(record); }}
      >
        Go to record
      </Button>
    </div>
  );
}
