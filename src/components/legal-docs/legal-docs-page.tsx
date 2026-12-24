'use client';

// ============================================================================
// PULSE Workforce OS — Legal / Documentation (controlled-access menu)
// ----------------------------------------------------------------------------
// TWO sections share this menu (PRD: Automated NOC Preparation System):
//   • ICP / EXPIRY MANAGEMENT — the editable per-company ICP expiry
//     spreadsheets, bulk ICP paste imports, the 5-calendar-day advance
//     calculation, the appointment workflow, Excel / PDF exports and the
//     per-worker document vault (20261218 PRD).
//   • NOCs — the No Objection Certificate system: template management,
//     company branding assets, guided creation with live A4 preview,
//     immutable finalisation and dual-mode PDF output (20261224 PRD).
//
// Both sections stay MOUNTED (hidden) while switching — the ICP tracker
// keeps its filters / search / sheet tab / sort / scroll / undo history and
// the NOC creation form keeps its progress. Opening a record's file swaps in
// its DEDICATED details page the same way (hidden, not unmounted).
// ============================================================================

import { FileStack, Scale } from 'lucide-react';
import { PageHeader } from '@/components/shared/primitives';
import { useAppStore } from '@/store/app-store';
import { IcpRecordDetailsPage } from './icp/icp-record-details-page';
import { IcpTrackerPage } from './icp/icp-tracker-page';
import { NocsPage } from './nocs/nocs-page';
import { cn } from '@/lib/utils';

export function LegalDocsPage() {
  // the record whose dedicated details page is open (null = the sheet list)
  const viewingRecordId = useAppStore((s) => s.icpViewingRecordId);
  const closeIcpRecord = useAppStore((s) => s.closeIcpRecord);
  const section = useAppStore((s) => s.legalDocsSection);
  const setSection = useAppStore((s) => s.setLegalDocsSection);

  return (
    <div className="w-full space-y-6">
      <PageHeader
        title="Legal / Documentation"
        description="ICP expiry management with hourly alerts five days before expiry, plus the NOC preparation system — templates, company branding and dual-mode PDF output."
      />

      {/* section switch — ICP tracker ↔ NOC system. Both stay mounted so
          switching NEVER resets the ICP sheet state (PRD §3). */}
      <div className="flex flex-wrap items-center gap-1.5 rounded-xl border bg-card/95 p-1.5 shadow-sm">
        <button
          type="button"
          onClick={() => setSection('icp')}
          className={cn(
            'flex items-center gap-1.5 rounded-lg px-3.5 py-2 text-sm font-medium transition-colors',
            section === 'icp' ? 'bg-brand text-white shadow-sm' : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground',
          )}
          aria-current={section === 'icp' ? 'page' : undefined}
        >
          <FileStack size={15} aria-hidden /> ICP / Expiry
        </button>
        <button
          type="button"
          onClick={() => setSection('noc')}
          className={cn(
            'flex items-center gap-1.5 rounded-lg px-3.5 py-2 text-sm font-medium transition-colors',
            section === 'noc' ? 'bg-brand text-white shadow-sm' : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground',
          )}
          aria-current={section === 'noc' ? 'page' : undefined}
        >
          <Scale size={15} aria-hidden /> NOCs
        </button>
      </div>

      {/* ---- ICP section (20261218 PRD) — original functionality intact ---- */}
      <div className={section === 'icp' ? undefined : 'hidden'}>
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

      {/* ---- NOC section (Automated NOC Preparation System PRD) ---- */}
      <div className={section === 'noc' ? undefined : 'hidden'}>
        <NocsPage />
      </div>
    </div>
  );
}
