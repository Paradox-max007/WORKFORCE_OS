'use client';

// ============================================================================
// PULSE Workforce OS — NOC record view page (PRD §4.4 View + §8.4 downloads)
// ----------------------------------------------------------------------------
// The dedicated page behind a NOC row: document details, the live A4 preview
// with the with/without-letterhead switch, both PDF downloads, print,
// direct editing (finalised NOCs keep their reference — only archived ones
// are locked), duplicate (corrected copy) and archive/restore.
// ============================================================================

import {
  Archive, ArchiveRestore, ArrowLeft, BadgeCheck, Copy, Download, FileText,
  GitBranch, Layers, Loader2, MapPin, Pencil, Printer, Settings2,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { EmptyState, SkeletonRows } from '@/components/shared/primitives';
import { dataApi } from '@/lib/data';
import { formatNocDate } from '@/lib/noc';
import { downloadNocPdf, printNocPdf } from '@/lib/noc-pdf';
import type { NocCompanyAsset, NocDocumentMeta, NocOutputMode, NocRecord } from '@/lib/types';
import { useAppStore } from '@/store/app-store';
import { useRealtimeVersion } from '@/store/realtime';
import { cn } from '@/lib/utils';
import { NocDocumentPreview } from './noc-document-preview';

const statusTone: Record<string, string> = {
  draft: 'bg-amber-500/10 text-amber-500 border-amber-500/25',
  generated: 'bg-emerald-500/10 text-emerald-500 border-emerald-500/25',
  archived: 'bg-zinc-500/10 text-zinc-400 border-zinc-500/25',
};
const statusLabel: Record<string, string> = { draft: 'Draft', generated: 'Generated', archived: 'Archived' };

export function NocRecordViewPage({ nocId, onBack }: { nocId: string; onBack: () => void }) {
  const version = useRealtimeVersion(['noc_record', 'noc_document']);
  const startNocCreate = useAppStore((s) => s.startNocCreate);

  const [noc, setNoc] = useState<NocRecord | null>(null);
  const [docs, setDocs] = useState<NocDocumentMeta[]>([]);
  const [assets, setAssets] = useState<NocCompanyAsset[]>([]);
  const [mode, setMode] = useState<NocOutputMode>('with_letterhead');
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmArchive, setConfirmArchive] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const rec = await dataApi.getNocRecord(nocId);
        const [documents, companyAssets] = await Promise.all([
          dataApi.getNocDocuments(nocId),
          dataApi.listNocCompanyAssets(rec.issuing_company_id),
        ]);
        if (cancelled) return;
        setNoc(rec);
        setDocs(documents);
        setAssets(companyAssets);
      } catch (err) {
        if (!cancelled) toast.error(err instanceof Error ? err.message : 'Failed to open the NOC');
      }
    })();
    return () => { cancelled = true; };
  }, [nocId, version]);

  const assetUrl = (id: string | null): string | null =>
    id ? assets.find((a) => a.id === id)?.data_url ?? null : null;

  const isFinalised = noc?.status !== 'draft';

  const run = async (label: string, fn: () => Promise<unknown>) => {
    setBusy(label);
    try {
      await fn();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Action failed');
    } finally {
      setBusy(null);
    }
  };

  const generatedAt = useMemo(() => {
    if (!noc?.finalised_at) return null;
    return new Date(noc.finalised_at).toLocaleString();
  }, [noc?.finalised_at]);

  if (noc === null) {
    return (
      <div className="space-y-4">
        <Button variant="ghost" size="sm" onClick={onBack}><ArrowLeft size={14} aria-hidden /> Back to NOC records</Button>
        <SkeletonRows rows={5} />
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* breadcrumb back navigation (PRD §3) */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button variant="ghost" size="sm" onClick={onBack}>
          <ArrowLeft size={14} aria-hidden /> Back to NOC records
        </Button>
        <span className={cn('inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium', statusTone[noc.status])}>
          <span className="size-1.5 rounded-full bg-current" /> {statusLabel[noc.status]}
        </span>
      </div>

      <div className="grid gap-5 xl:grid-cols-[minmax(0,1fr)_400px]">
        {/* document preview + mode switch */}
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-lg font-semibold tracking-tight">{noc.noc_reference ?? 'Draft NOC'}</h2>
              <p className="text-sm text-muted-foreground">
                {noc.recipient_company} · {noc.project_name}
              </p>
            </div>
            <Tabs value={mode} onValueChange={(v) => setMode(v as NocOutputMode)}>
              <TabsList>
                <TabsTrigger value="with_letterhead">With letterhead</TabsTrigger>
                <TabsTrigger value="without_letterhead">Without letterhead</TabsTrigger>
              </TabsList>
            </Tabs>
          </div>
          <NocDocumentPreview
            noc={noc}
            mode={mode}
            letterheadUrl={assetUrl(noc.letterhead_asset_id)}
            footerUrl={assetUrl(noc.footer_asset_id)}
            signAndSealUrl={assetUrl(noc.sign_and_seal_asset_id)}
            className="max-w-full"
          />
        </div>

        {/* details + PDF actions */}
        <div className="space-y-4">
          <div className="rounded-xl border bg-card p-4 shadow-sm">
            <h3 className="flex items-center gap-2 text-sm font-semibold"><FileText size={15} aria-hidden /> Document</h3>
            <dl className="mt-3 space-y-2 text-sm">
              {[
                ['Reference', noc.noc_reference ?? 'Unassigned (draft)'],
                ['NOC date', formatNocDate(noc.noc_date)],
                ['Issuing company', noc.issuing_company_name],
                ['Recipient', noc.recipient_company],
                ['Project', noc.project_name],
                ['Branch', noc.branch_name ?? '—'],
                ['Template', `${noc.template_name}${noc.template_version ? ` — v${noc.template_version}` : ''}`],
                ['Employees', String(noc.employees.length)],
                ['Created by', noc.created_by_name ?? '—'],
                ['Finalised', generatedAt ?? '—'],
              ].map(([label, value]) => (
                <div key={label} className="flex items-start justify-between gap-3">
                  <dt className="shrink-0 text-muted-foreground">{label}</dt>
                  <dd className="min-w-0 break-words text-right font-medium">{value}</dd>
                </div>
              ))}
            </dl>
            {noc.branch_name && (
              <p className="mt-2 flex items-start gap-1.5 rounded-lg border bg-muted/30 px-2.5 py-2 text-[11px] leading-snug text-muted-foreground">
                <GitBranch size={12} className="mt-0.5 shrink-0" aria-hidden />
                Prepared for {noc.branch_name}
                {noc.created_site_name
                  ? ` — "${noc.created_site_name}" was registered as a new site under this branch by this NOC.`
                  : ' — the project was already a known site, so no new site was created.'}
              </p>
            )}
            {noc.created_site_name && !noc.branch_name && (
              <p className="mt-2 flex items-start gap-1.5 rounded-lg border bg-muted/30 px-2.5 py-2 text-[11px] leading-snug text-muted-foreground">
                <MapPin size={12} className="mt-0.5 shrink-0" aria-hidden />
                Registered "${noc.created_site_name}" as a new site.
              </p>
            )}
          </div>

          {/* PDF actions (PRD §8.4) */}
          <div className="rounded-xl border bg-card p-4 shadow-sm">
            <h3 className="flex items-center gap-2 text-sm font-semibold"><Download size={15} aria-hidden /> PDF output</h3>
            <p className="mt-1 text-xs text-muted-foreground">
              Both versions share identical content positioning — the hard copy simply leaves the
              letterhead band blank for pre-printed paper.
            </p>
            <div className="mt-3 grid gap-2">
              <Button
                disabled={!isFinalised || busy !== null}
                onClick={() => { void run('with', () => downloadNocPdf(noc, 'with_letterhead', {
                  letterhead: assetUrl(noc.letterhead_asset_id),
                  footer: assetUrl(noc.footer_asset_id),
                  signAndSeal: assetUrl(noc.sign_and_seal_asset_id),
                }).then(() => toast.success('Soft copy (with letterhead) downloaded'))); }}
              >
                {busy === 'with' ? <Loader2 size={15} className="animate-spin" aria-hidden /> : <Download size={15} aria-hidden />}
                Download PDF — With Letterhead
              </Button>
              <Button
                variant="secondary"
                disabled={!isFinalised || busy !== null}
                onClick={() => { void run('without', () => downloadNocPdf(noc, 'without_letterhead', {
                  letterhead: null,
                  footer: null,
                  signAndSeal: assetUrl(noc.sign_and_seal_asset_id),
                }).then(() => toast.success('Hard copy (without letterhead) downloaded'))); }}
              >
                {busy === 'without' ? <Loader2 size={15} className="animate-spin" aria-hidden /> : <Download size={15} aria-hidden />}
                Download PDF — Without Letterhead
              </Button>
              <div className="grid grid-cols-2 gap-2">
                <Button
                  variant="outline"
                  disabled={!isFinalised || busy !== null}
                  onClick={() => { void run('both', () => Promise.all([
                    downloadNocPdf(noc, 'with_letterhead', {
                      letterhead: assetUrl(noc.letterhead_asset_id),
                      footer: assetUrl(noc.footer_asset_id),
                      signAndSeal: assetUrl(noc.sign_and_seal_asset_id),
                    }),
                    downloadNocPdf(noc, 'without_letterhead', {
                      letterhead: null,
                      footer: null,
                      signAndSeal: assetUrl(noc.sign_and_seal_asset_id),
                    }),
                  ]).then(() => toast.success('Both versions downloaded'))); }}
                >
                  <Layers size={15} aria-hidden /> Both
                </Button>
                <Button
                  variant="outline"
                  disabled={!isFinalised || busy !== null}
                  onClick={() => { void run('print', () => printNocPdf(noc, mode, {
                    letterhead: mode === 'with_letterhead' ? assetUrl(noc.letterhead_asset_id) : null,
                    footer: mode === 'with_letterhead' ? assetUrl(noc.footer_asset_id) : null,
                    signAndSeal: assetUrl(noc.sign_and_seal_asset_id),
                  })); }}
                >
                  <Printer size={15} aria-hidden /> Print
                </Button>
              </div>
            </div>

            {docs.length > 0 && (
              <div className="mt-3 space-y-1.5 border-t pt-3">
                <p className="flex items-center gap-1.5 text-xs font-semibold text-muted-foreground">
                  <BadgeCheck size={13} aria-hidden /> Generated documents
                </p>
                {docs.map((d) => (
                  <p key={d.id} className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                    <span className="truncate font-medium text-foreground">{d.file_name}</span>
                    <span>{d.file_size ? `${Math.round(d.file_size / 1024)} KB` : new Date(d.created_at).toLocaleDateString()}</span>
                  </p>
                ))}
              </div>
            )}
          </div>

          {/* lifecycle actions */}
          <div className="rounded-xl border bg-card p-4 shadow-sm">
            <h3 className="flex items-center gap-2 text-sm font-semibold"><Settings2 size={15} aria-hidden /> Actions</h3>
            <div className="mt-3 grid gap-2">
              {noc.status === 'draft' ? (
                <Button onClick={() => startNocCreate({ editId: noc.id })}>
                  <Pencil size={15} aria-hidden /> Continue editing this draft
                </Button>
              ) : noc.status === 'generated' ? (
                <Button onClick={() => startNocCreate({ editId: noc.id })}>
                  <Pencil size={15} aria-hidden /> Edit this NOC
                </Button>
              ) : null}
              {noc.status !== 'draft' && (
                <Button
                  variant="secondary"
                  disabled={busy !== null}
                  onClick={() => { void run('dup', async () => {
                    const copy = await dataApi.duplicateNoc(noc.id);
                    toast.success('Corrected copy opened as a new draft');
                    startNocCreate({ editId: copy.id });
                  }); }}
                >
                  {busy === 'dup' ? <Loader2 size={15} className="animate-spin" aria-hidden /> : <Copy size={15} aria-hidden />}
                  Create a corrected copy
                </Button>
              )}
              <Button
                variant="outline"
                disabled={busy !== null}
                onClick={() => noc.status === 'archived' ? run('restore', async () => {
                  await dataApi.archiveNoc(noc.id, false);
                  toast.success('NOC restored');
                }) : setConfirmArchive(true)}
              >
                {busy === 'restore' ? <Loader2 size={15} className="animate-spin" aria-hidden />
                  : noc.status === 'archived' ? <ArchiveRestore size={15} aria-hidden /> : <Archive size={15} aria-hidden />}
                {noc.status === 'archived' ? 'Restore from archive' : 'Archive this NOC'}
              </Button>
            </div>
            {isFinalised && (
              <p className="mt-2 text-[11px] leading-snug text-muted-foreground">
                {noc.status === 'archived'
                  ? 'Archived NOCs are locked — restore the NOC to edit it again.'
                  : `Finalised NOCs stay editable — edits re-issue the same reference (${noc.noc_reference ?? 'NOC-YYYY-NNNN'}). Prefer a fresh document? Create a corrected copy instead.`}
              </p>
            )}
          </div>

          {/* employee snapshot */}
          <div className="rounded-xl border bg-card p-4 shadow-sm">
            <h3 className="text-sm font-semibold">Employees ({noc.employees.length})</h3>
            <div className="mt-2 max-h-64 space-y-1.5 overflow-y-auto pr-1">
              {noc.employees.map((e) => (
                <div key={e.id} className="flex items-center justify-between gap-2 rounded-lg border bg-muted/30 px-2.5 py-1.5 text-xs">
                  <span className="min-w-0">
                    <span className="mr-1.5 tabular-nums text-muted-foreground">{e.serial_number}.</span>
                    <span className="font-medium">{e.employee_name}</span>
                    <span className="ml-1.5 text-muted-foreground">{e.trade}</span>
                  </span>
                  <span className="shrink-0 text-muted-foreground">{e.company}</span>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>

      <AlertDialog open={confirmArchive} onOpenChange={setConfirmArchive}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Archive {noc.noc_reference ?? 'this draft'}?</AlertDialogTitle>
            <AlertDialogDescription>
              It leaves the default active listing but keeps its full history — restore it any time
              from the Archived filter.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => { void run('archive', async () => {
              await dataApi.archiveNoc(noc.id, true);
              toast.success('NOC archived');
            }); }}>
              Archive
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
