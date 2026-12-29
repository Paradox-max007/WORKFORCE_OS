'use client';

// ============================================================================
// PULSE Workforce OS — Application shell (SPA)
// ============================================================================

import { AnimatePresence, motion } from 'framer-motion';
import Image from 'next/image';
import { useEffect, useState } from 'react';
import { AiChatWidget } from '@/components/ai/ai-chat-widget';
import { LoginPage } from '@/components/auth/login-page';
import { SignupPage } from '@/components/auth/signup-page';
import { AdminPage } from '@/components/admins/admin-page';
import { AttendancePage } from '@/components/attendance/attendance-page';
import { CampsPage } from '@/components/camps/camps-page';
import { CancellationRequestPage } from '@/components/cancellation-requests/cancellation-request-page';
import { DashboardPage } from '@/components/dashboard/dashboard-page';
import { EmployeeDetailsPage } from '@/components/employees/employee-details-page';
import { EmployeeExportPreviewPage } from '@/components/employees/employee-export-preview-page';
import { EmployeeFormPage } from '@/components/employees/employee-form-page';
import { EmployeePage } from '@/components/employees/employee-page';
import { AppHeader } from '@/components/layout/app-header';
import { AppSidebar } from '@/components/layout/app-sidebar';
import { IcpGlobalAlert } from '@/components/legal-docs/icp/icp-global-alert';
import { CampRentGlobalAlert } from '@/components/camps/camp-rent-alert';
import { LegalDocsPage } from '@/components/legal-docs/legal-docs-page';
import { MedicineRegistryPage } from '@/components/medicine/medicine-registry-page';
import { BranchesPage } from '@/components/branches/branches-page';
import { AttendanceCalendarPage } from '@/components/payroll/attendance-calendar-page';
import { AdvanceBookPage } from '@/components/payroll/advance-book-page';
import { LeaveRequestPage } from '@/components/leave-requests/leave-request-page';
import { NotificationPage } from '@/components/notifications/notification-page';
import { PayrollExportPreviewPage } from '@/components/payroll/payroll-export-preview-page';
import { PayrollPage } from '@/components/payroll/payroll-page';
import { SalarySheetPage } from '@/components/salary-sheet/salary-sheet-page';
import { SiteSettingsPage } from '@/components/settings/site-settings-page';
import { MySettingsPage } from '@/components/settings/my-settings-page';
import { SitesPage } from '@/components/sites/sites-page';
import { SiteTimesheetsPage } from '@/components/sites/site-timesheets-page';
import { TradePage } from '@/components/trades/trade-page';
import { UniformRegistryPage } from '@/components/uniform-registry/uniform-registry-page';
import { WorkingHoursPage } from '@/components/working-hours/working-hours-page';
import { dataApi, isDemoMode } from '@/lib/data';
import { useAppStore, type AppView } from '@/store/app-store';
import { useAuthStore } from '@/store/auth-store';
import { useSettingsStore } from '@/store/settings-store';
import { useRealtimeVersion } from '@/store/realtime';

// ---------------------------------------------------------------------------
// Loading screen
// ---------------------------------------------------------------------------
function LoadingScreen() {
  return (
    <div className="relative flex min-h-screen items-center justify-center overflow-hidden bg-background">
      <div className="pointer-events-none absolute inset-0" aria-hidden>
        <div className="aurora-blob left-[10%] top-[-20%] size-[30rem] brand-gradient opacity-20" />
        <div className="aurora-blob bottom-[-30%] right-[-5%] size-[26rem] bg-emerald-500 opacity-10 [animation-delay:-7s]" />
      </div>
      <div className="relative z-10 flex flex-col items-center gap-4">
        <motion.div
          animate={{ scale: [1, 1.06, 1] }}
          transition={{ duration: 1.6, repeat: Infinity, ease: 'easeInOut' }}
          className="relative"
        >
          <div className="absolute inset-0 rounded-3xl brand-gradient opacity-50 blur-xl" />
          <Image src="/logo.svg" alt="PULSE" width={64} height={64} className="relative rounded-3xl" priority />
        </motion.div>
        <p className="text-sm font-medium text-muted-foreground">
          Waking the <span className="gradient-text font-semibold">pulse</span>…
        </p>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Main layout with animated view switching
// ---------------------------------------------------------------------------
// Views that share ONE page instance across an in-page switch: ICP Expiry
// and NOC are two menus of the Legal/Documentation dropdown, and both sides
// keep their state (ICP filters / search / sheet tab / NOC form progress)
// only while the page stays mounted — so the animation key is shared.
const SHARED_PAGE_KEYS: Partial<Record<AppView, string>> = {
  icp_expiry: 'legal_docs',
  noc: 'legal_docs',
};

function MainLayout() {
  const currentView = useAppStore((s) => s.currentView);

  const views: Record<AppView, React.ReactNode> = {
    dashboard: <DashboardPage />,
    employees: <EmployeePage />,
    employee_details: <EmployeeDetailsPage />,
    employee_form: <EmployeeFormPage />,
    employee_export: <EmployeeExportPreviewPage />,
    branches: <BranchesPage />,
    sites: <SitesPage />,
    camps: <CampsPage />,
    attendance: <AttendancePage />,
    working_hours: <WorkingHoursPage />,
    salary_sheet: <SalarySheetPage />,
    payroll: <PayrollPage />,
    payroll_export: <PayrollExportPreviewPage />,
    advance_book: <AdvanceBookPage />,
    attendance_calendar: <AttendanceCalendarPage />,
    trade_management: <TradePage />,
    uniform_registry: <UniformRegistryPage />,
    medicine_registry: <MedicineRegistryPage />,
    // both Legal/Documentation sub-menus render the SAME page — the section
    // follows the active view (see LegalDocsPage)
    icp_expiry: <LegalDocsPage />,
    noc: <LegalDocsPage />,
    leave_requests: <LeaveRequestPage />,
    cancellation_requests: <CancellationRequestPage />,
    notifications: <NotificationPage />,
    admins: <AdminPage />,
    site_settings: <SiteSettingsPage />,
    my_settings: <MySettingsPage />,
    site_timesheets: <SiteTimesheetsPage />,
  };

  return (
    <div className="flex min-h-screen bg-background">
      <AppSidebar />
      <div className="flex min-w-0 flex-1 flex-col">
        <AppHeader />
        <main className="flex-1 p-4 md:p-6 lg:p-8">
          <AnimatePresence mode="wait">
            <motion.div
              key={SHARED_PAGE_KEYS[currentView] ?? currentView}
              initial={{ opacity: 0, y: 14, filter: 'blur(4px)' }}
              animate={{ opacity: 1, y: 0, filter: 'blur(0px)' }}
              exit={{ opacity: 0, y: -10, filter: 'blur(4px)' }}
              transition={{ duration: 0.28, ease: [0.22, 1, 0.36, 1] }}
            >
              {views[currentView]}
            </motion.div>
          </AnimatePresence>
        </main>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Demo banner
// ---------------------------------------------------------------------------
function DemoBanner() {
  const [dismissed, setDismissed] = useState(false);
  if (!isDemoMode || dismissed) return null;
  return (
    <div className="border-b border-amber-500/20 bg-amber-500/10 px-4 py-1.5 text-center text-[11px] text-amber-600 dark:text-amber-400">
      Demo mode — sample data, sign-ins persist locally. Connect Supabase env vars to go live.
      <button className="ml-3 font-semibold underline underline-offset-2" onClick={() => setDismissed(true)}>dismiss</button>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Root
// ---------------------------------------------------------------------------
export default function Home() {
  const user = useAuthStore((s) => s.user);
  const isLoading = useAuthStore((s) => s.isLoading);
  const bootstrap = useAuthStore((s) => s.bootstrap);
  const [hasProfiles, setHasProfiles] = useState<boolean | null>(null);
  const settings = useSettingsStore((s) => s.settings);
  const settingsLoaded = useSettingsStore((s) => s.loaded);
  const loadSettings = useSettingsStore((s) => s.load);
  const settingsVersion = useRealtimeVersion(['site_settings']);

  useEffect(() => {
    bootstrap();
    dataApi.hasProfiles().then(setHasProfiles).catch(() => setHasProfiles(true));
  }, [bootstrap]);

  // org-wide site settings — loaded on boot and refreshed whenever a super
  // admin saves a change anywhere (this browser or another one)
  useEffect(() => {
    loadSettings(true);
  }, [loadSettings, settingsVersion]);

  // Sync theme + accent to <html>. Appearance is PERSONAL: a signed-in
  // admin's profile choice always wins (My Settings page + sidebar quick
  // controls write it there). The org-wide look from Site Settings only
  // shapes the sign-in screen before anyone is signed in.
  useEffect(() => {
    const root = document.documentElement;
    const theme = user?.theme ?? (settingsLoaded ? settings.theme : 'dark');
    const accent = user?.accent ?? (settingsLoaded ? settings.accent : 'violet');
    root.classList.toggle('dark', theme === 'dark');
    root.dataset.accent = accent;
  }, [settings.theme, settings.accent, settingsLoaded, user?.theme, user?.accent]);

  // company logo (Site Settings) doubles as the browser favicon — layout.tsx
  // ships the default <link rel="icon" href="/logo.svg"> this swaps live
  useEffect(() => {
    const link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
    if (link) link.href = settings.logo_url ?? '/logo.svg';
  }, [settings.logo_url]);

  // browser title follows the org project name (server-rendered default in
  // layout.tsx until this takes over). Next.js restores the SSR <title> once
  // hydration finishes — AFTER this effect's first run — so re-assert the
  // org title whenever the head tries to flip it back, until it sticks.
  useEffect(() => {
    if (!settingsLoaded) return;
    const title = `${settings.project_name} — Operations OS`;
    let settled = false;
    const apply = () => {
      if (document.title !== title) document.title = title;
    };
    apply();
    const observer = new MutationObserver(() => {
      if (settled) return;
      apply();
    });
    const head = document.head;
    observer.observe(head, { childList: true, subtree: true, characterData: true });
    const stop = setTimeout(() => {
      settled = true;
      observer.disconnect();
    }, 10_000);
    return () => {
      settled = true;
      observer.disconnect();
      clearTimeout(stop);
    };
  }, [settings.project_name, settingsLoaded]);

  if (isLoading) return <LoadingScreen />;

  if (!user) {
    if (hasProfiles === false) return <SignupPage />;
    return <LoginPage />;
  }

  return (
    <>
      <DemoBanner />
      <MainLayout />
      {/* floating AI assistant — renders itself only while the org enabled it */}
      <AiChatWidget />
      {/* universal ICP expiry alert — flashes hourly on ANY page for accounts
          with ICP Expiry access (see icp-global-alert.tsx) */}
      <IcpGlobalAlert />
      {/* universal camp rent due alert — its own hourly rhythm, snooze state
          and Site Settings toggle; it never interferes with the ICP alert */}
      <CampRentGlobalAlert />
    </>
  );
}
