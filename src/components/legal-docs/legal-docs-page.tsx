'use client';

// ============================================================================
// PULSE Workforce OS — Legal / Documentation (ICP Expiry + NOC menus)
// ----------------------------------------------------------------------------
// The sidebar Legal/Documentation DROPDOWN opens two separately-permissioned
// sub-menus (2026-12-25 PRD):
//   • ICP EXPIRY (icp_expiry) — the editable per-company ICP expiry
//     spreadsheets, bulk ICP paste imports, the 5-calendar-day advance
//     calculation, the appointment workflow, Excel / PDF exports and the
//     per-worker document vault (20261218 PRD).
//   • NOC (noc) — the No Objection Certificate system: template management,
//     company branding assets, guided creation with live A4 preview,
//     immutable finalisation and dual-mode PDF output (20261224 PRD).
//
// Both menus render THIS page — the open section follows the active view and
// both sections stay MOUNTED (hidden) while switching, so the ICP tracker
// keeps its filters / search / sheet tab / sort / scroll / undo history and
// the NOC creation form keeps its progress. Opening a record's file swaps in
// its DEDICATED details page the same way (hidden, not unmounted).
// ============================================================================

import { useAppStore } from '@/store/app-store';
import { PageHeader } from '@/components/shared/primitives';
import { IcpRecordDetailsPage } from './icp/icp-record-details-page';
import { IcpTrackerPage } from './icp/icp-tracker-page';
import { NocsPage } from './nocs/nocs-page';

export function LegalDocsPage() {
  // which Legal/Documentation sub-menu is open — the sidebar dropdown sets
  // the view; the old in-page section switcher is gone
  const currentView = useAppStore((s) => s.currentView);
  // the record whose dedicated details page is open (null = the sheet list)
  const viewingRecordId = useAppStore((s) => s.icpViewingRecordId);
  const closeIcpRecord = useAppStore((s) => s.closeIcpRecord);
  const isNoc = currentView === 'noc';

  return (
    <div className="w-full space-y-6">
      {isNoc ? (
        <PageHeader
          title="NOC"
          description="No Objection Certificate system — templates, company branding, guided creation with live A4 preview, immutable finalisation and dual-mode PDF output."
        />
      ) : (
        <PageHeader
          title="ICP Expiry"
          description="Per-company ICP expiry management — bulk paste imports, the 5-calendar-day advance alert, the appointment workflow, Excel / PDF exports and the per-worker document vault."
        />
      )}

      {/* ---- ICP Expiry section (20261218 PRD) — original functionality intact.
              Stays mounted (hidden) while the NOC menu is open so the sheet
              state survives the switch. */}
      <div className={isNoc ? 'hidden' : undefined}>
        <div className={viewingRecordId ? 'hidden' : undefined}>
          <IcpTrackerPage />
        </div>
        {viewingRecordId && (
          <IcpRecordDetailsPage
            recordId={viewingRecordId}
            onBack={closeIcpRecord}
          />
        )}
      </div>

      {/* ---- NOC section (Automated NOC Preparation System PRD) — stays
              mounted (hidden) while the ICP Expiry menu is open. */}
      <div className={isNoc ? undefined : 'hidden'}>
        <NocsPage />
      </div>
    </div>
  );
}
