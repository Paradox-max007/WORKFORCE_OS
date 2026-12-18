'use client';

// ============================================================================
// PULSE Workforce OS — Legal / Documentation (controlled-access menu)
// ----------------------------------------------------------------------------
// Two views under the same menu:
//   • ICP EXPIRY MANAGEMENT (default) — the 20261218 PRD system: editable
//     per-company ICP expiry spreadsheets, bulk ICP paste imports, the
//     5-calendar-day advance calculation, appointment workflow, hourly
//     notifications and Excel / PDF exports.
//   • VISA FILES — the existing per-company visa & legal sheets (ICP +
//     MOHRE), preserved unchanged per the PRD migration strategy ("do not
//     delete the existing implementation until the replacement has passed
//     production verification").
// ============================================================================

import { useState } from 'react';
import { FileSpreadsheet, Radar } from 'lucide-react';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { PageHeader } from '@/components/shared/primitives';
import { IcpTrackerPage } from './icp/icp-tracker-page';
import { VisaFilesSheet } from './visa-files-sheet';

export function LegalDocsPage() {
  const [tab, setTab] = useState<'icp' | 'visa'>('icp');

  return (
    <div className="w-full space-y-6">
      <PageHeader
        title="Legal / Documentation"
        description="ICP expiry management — visa renewals tracked per company with hourly alerts five days before expiry, plus the visa & labour files."
      />

      <Tabs value={tab} onValueChange={(v) => setTab(v as 'icp' | 'visa')}>
        <TabsList>
          <TabsTrigger value="icp" className="gap-1.5">
            <Radar size={14} /> ICP Expiry
          </TabsTrigger>
          <TabsTrigger value="visa" className="gap-1.5">
            <FileSpreadsheet size={14} /> Visa Files
          </TabsTrigger>
        </TabsList>
      </Tabs>

      {tab === 'icp' ? <IcpTrackerPage /> : <VisaFilesSheet />}
    </div>
  );
}
