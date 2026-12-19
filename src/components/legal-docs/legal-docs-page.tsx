'use client';

// ============================================================================
// PULSE Workforce OS — Legal / Documentation (controlled-access menu)
// ----------------------------------------------------------------------------
// The ICP EXPIRY MANAGEMENT system (20261218 PRD): editable per-company ICP
// expiry spreadsheets, bulk ICP paste imports, the 5-calendar-day advance
// calculation, the appointment workflow, Excel / PDF exports and the
// per-worker document vault shared with the employee profile.
//
// The former "Visa Files" tab (per-company ICP + MOHRE sheets) was removed —
// those visa & labour details already live on the employee profile, and the
// hourly expiry notification is now a UNIVERSAL pop-up driven from the app
// shell (icp-global-alert.tsx), not from this page.
// ============================================================================

import { PageHeader } from '@/components/shared/primitives';
import { IcpTrackerPage } from './icp/icp-tracker-page';

export function LegalDocsPage() {
  return (
    <div className="w-full space-y-6">
      <PageHeader
        title="Legal / Documentation"
        description="ICP expiry management — visa renewals tracked per company with hourly alerts five days before expiry, plus each worker's document file."
      />
      <IcpTrackerPage />
    </div>
  );
}
