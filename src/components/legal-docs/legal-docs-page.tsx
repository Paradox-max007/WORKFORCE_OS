'use client';

// ============================================================================
// PULSE Workforce OS — Legal / Documentation (controlled-access menu)
// ----------------------------------------------------------------------------
// The ICP EXPIRY MANAGEMENT system (20261218 PRD): editable per-company ICP
// expiry spreadsheets, bulk ICP paste imports, the 5-calendar-day advance
// calculation, the appointment workflow, Excel / PDF exports and the
// per-worker document vault shared with the employee profile.
//
// Opening a record's file (Eye button, or the global alert's "Go to record")
// swaps in its DEDICATED details page. The tracker sheet stays MOUNTED
// underneath (hidden, not unmounted) so Back returns to the exact list
// state — filters, search, sheet tab, sort, scroll and undo history.
//
// The former "Visa Files" tab (per-company ICP + MOHRE sheets) was removed —
// those visa & labour details already live on the employee profile, and the
// hourly expiry notification is a UNIVERSAL pop-up driven from the app
// shell (icp-global-alert.tsx), not from this page.
// ============================================================================

import { PageHeader } from '@/components/shared/primitives';
import { useAppStore } from '@/store/app-store';
import { IcpRecordDetailsPage } from './icp/icp-record-details-page';
import { IcpTrackerPage } from './icp/icp-tracker-page';

export function LegalDocsPage() {
  // the record whose dedicated details page is open (null = the sheet list)
  const viewingRecordId = useAppStore((s) => s.icpViewingRecordId);
  const closeIcpRecord = useAppStore((s) => s.closeIcpRecord);

  return (
    <div className="w-full space-y-6">
      {/* the sheet — stays mounted (hidden) while a details page is open, so
          Back restores its exact state: filters, search, sheet tab, sort,
          scroll position and the Ctrl+Z history */}
      <div className={viewingRecordId ? 'hidden' : undefined}>
        <PageHeader
          title="Legal / Documentation"
          description="ICP expiry management — visa renewals tracked per company with hourly alerts five days before expiry, plus each worker's document file."
        />
        <IcpTrackerPage />
      </div>

      {viewingRecordId && (
        <IcpRecordDetailsPage
          recordId={viewingRecordId}
          onBack={closeIcpRecord}
        />
      )}
    </div>
  );
}
