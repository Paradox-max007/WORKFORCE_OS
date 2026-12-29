'use client';

// ============================================================================
// PULSE Workforce OS — NOCs container (Legal / Documentation → NOCs)
// ----------------------------------------------------------------------------
// Inner navigation of the NOC system (PRD §3): Records dashboard, Create NOC,
// NOC Templates and Company Branding & Assets — tabs, not sidebar menus. All
// four views stay MOUNTED (hidden) while switching so nothing loses state.
// Opening one NOC swaps in its dedicated view page; Back restores the exact
// tab the user came from.
// ============================================================================

import { FileStack, FilePlus2, FileText, Images, Scale } from 'lucide-react';
import { useAppStore } from '@/store/app-store';
import { cn } from '@/lib/utils';
import { NocAssetsPage } from './noc-assets-page';
import { NocCreatePage } from './noc-create-page';
import { NocRecordViewPage } from './noc-record-view-page';
import { NocTemplatesPage } from './noc-templates-page';
import { NocsDashboard } from './nocs-dashboard';

const NOC_TABS = [
  { id: 'records', label: 'NOC Records', icon: FileStack },
  { id: 'create', label: 'Create NOC', icon: FilePlus2 },
  { id: 'templates', label: 'NOC Templates', icon: FileText },
  { id: 'assets', label: 'Company Branding & Assets', icon: Images },
] as const;

export function NocsPage() {
  const nocTab = useAppStore((s) => s.nocTab);
  const setNocTab = useAppStore((s) => s.setNocTab);
  const startNocCreate = useAppStore((s) => s.startNocCreate);
  const nocViewingId = useAppStore((s) => s.nocViewingId);
  const closeNocRecord = useAppStore((s) => s.closeNocRecord);

  return (
    <div className="w-full space-y-5">
      {/* section intro — shown above the tabs; the dedicated view page adds
          its own breadcrumb Back navigation (PRD §3) */}
      {!nocViewingId && (
        <div className="flex items-center gap-2.5 rounded-xl border bg-card/60 px-4 py-3">
          <span className="rounded-lg bg-brand/10 p-2 text-brand"><Scale size={16} aria-hidden /></span>
          <div>
            <h2 className="text-sm font-semibold">No Objection Certificates</h2>
            <p className="text-xs text-muted-foreground">
              Template-driven, company-branded NOCs — select employees from the directory,
              finalise with an immutable snapshot and download with or without letterhead.
            </p>
          </div>
        </div>
      )}

      {/* inner tabs (hidden while a record's view page is open). The Create
          tab ALWAYS enters through startNocCreate() — the same reset the
          dashboard's "Create NOC" button uses — so a previously edited /
          finalised NOC never lingers on the form (no page reload needed). */}
      {!nocViewingId && (
        <div className="flex flex-wrap items-center gap-1.5 rounded-xl border bg-card/95 p-1.5 shadow-sm">
          {NOC_TABS.map((tab) => {
            const active = nocTab === tab.id;
            const Icon = tab.icon;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => (tab.id === 'create' ? startNocCreate() : setNocTab(tab.id))}
                className={cn(
                  'flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[13px] font-medium transition-colors',
                  active ? 'bg-brand text-white shadow-sm' : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground',
                )}
                aria-current={active ? 'page' : undefined}
              >
                <Icon size={14} aria-hidden /> {tab.label}
              </button>
            );
          })}
        </div>
      )}

      {/* the four views — ALL stay mounted so switching never resets state
          (same principle as the ICP sheet ↔ details page) */}
      <div className={cn(nocTab === 'records' && !nocViewingId ? undefined : 'hidden')}>
        <NocsDashboard />
      </div>
      <div className={cn(nocTab === 'create' && !nocViewingId ? undefined : 'hidden')}>
        <NocCreatePage />
      </div>
      <div className={cn(nocTab === 'templates' && !nocViewingId ? undefined : 'hidden')}>
        <NocTemplatesPage />
      </div>
      <div className={cn(nocTab === 'assets' && !nocViewingId ? undefined : 'hidden')}>
        <NocAssetsPage />
      </div>

      {/* dedicated NOC view page (records dashboard stays mounted underneath) */}
      {nocViewingId && <NocRecordViewPage nocId={nocViewingId} onBack={closeNocRecord} />}
    </div>
  );
}
