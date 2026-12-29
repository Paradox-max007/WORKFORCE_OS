'use client';

// ============================================================================
// PULSE Workforce OS — ICP expiry alert HOST (app-shell level, universal)
// ----------------------------------------------------------------------------
// Mounted ONCE in the application shell (src/app/page.tsx) so the big hourly
// expiry modal flashes on ANY page — not only while the admin sits on the
// ICP Expiry menu. It appears for every signed-in account that may open the
// ICP Expiry (Legal/Documentation) menu:
//   • super admins — always;
//   • normal admins — their menu permission map (Admin Management toggles).
// The modal itself (hourly rhythm, X = next hour, "Remind me tomorrow" =
// next calendar day, localStorage persistence) is the shared
// IcpExpiryAlertModal — so the snooze state is respected on every page.
// "Go to record" deep-links to the ICP sheet with the record's file open.
// ============================================================================

import { useEffect, useState } from 'react';
import { dataApi } from '@/lib/data';
import { menuAllows } from '@/lib/menus';
import { useAppStore } from '@/store/app-store';
import { useAuthStore } from '@/store/auth-store';
import { useSettingsStore } from '@/store/settings-store';
import type { IcpTrackingRecord } from '@/lib/types';
import { IcpExpiryAlertModal } from './icp-expiry-alert-modal';

/** how often the eligible set is refreshed while signed in */
const RELOAD_MS = 5 * 60 * 1000;

export function IcpGlobalAlert() {
  const user = useAuthStore((s) => s.user);
  const perms = useAuthStore((s) => s.menuPermissions);
  // same gate as the sidebar: super admins always, others via permission rows
  const allowed = !!user && (user.role === 'super_admin' || menuAllows(perms, 'icp_expiry'));
  // org-wide switch (Site Settings → Notifications) — default ON. Separate
  // from the camp-rent switch: turning one off never touches the other.
  const enabled = useSettingsStore((s) => s.settings.notif_icp_expiry_enabled) !== false;
  const [records, setRecords] = useState<IcpTrackingRecord[] | null>(null);

  // eligible records — loaded on mount + refreshed every 5 minutes. A record
  // booked / received / cancelled anywhere stops the popup on every page.
  // (while not allowed the component renders nothing, so there is nothing
  //  to clear — becoming allowed again always starts with a fresh load)
  useEffect(() => {
    if (!allowed || !enabled) return;
    let cancelled = false;
    const load = () => {
      dataApi.listIcpRecords()
        .then((list) => { if (!cancelled) setRecords(list); })
        .catch(() => undefined); // storage hiccup → simply no popup this cycle
    };
    load();
    const iv = setInterval(load, RELOAD_MS);
    return () => { cancelled = true; clearInterval(iv); };
  }, [allowed, enabled]);

  // hourly notification engine tick (idempotent per record × recipient × hour
  // — the cycle-key log keeps it safe no matter which page is open)
  useEffect(() => {
    if (!allowed) return;
    const tick = () => { void dataApi.processIcpNotifications().catch(() => undefined); };
    tick();
    const iv = setInterval(tick, RELOAD_MS);
    return () => clearInterval(iv);
  }, [allowed]);

  if (!allowed || !enabled || records === null) return null;

  return (
    <IcpExpiryAlertModal
      records={records}
      onOpenRecord={(rec) => {
        // jump from ANY page to the ICP sheet with this record's file open
        useAppStore.getState().navigateToIcpRecord(rec.id);
      }}
    />
  );
}
