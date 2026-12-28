'use client';

// ============================================================================
// PULSE Workforce OS — NOC records dashboard (PRD §4)
// ----------------------------------------------------------------------------
// The NOCs landing page: summary cards (Total / This Month / This Year /
// Drafts), the records table with search (reference, recipient, project,
// employee name) + filters (issuing company, date range, status) and the
// per-row actions — View / Edit (drafts) / Download (both PDF modes) /
// Duplicate / Archive. Archived NOCs stay out of the default listing.
// ============================================================================

import {
  Archive, ArchiveRestore, BadgeCheck, Copy, Download, Eye, FileCheck2, FileText,
  Layers, Loader2, MoreHorizontal, Pencil, Plus, Search,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel,
  DropdownMenuSeparator, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { EmptyState, SkeletonRows, StatCard } from '@/components/shared/primitives';
import { dataApi } from '@/lib/data';
import { formatNocDate } from '@/lib/noc';
import { downloadNocPdf } from '@/lib/noc-pdf';
import type { Company, NocCompanyAsset, NocRecord, NocStatus } from '@/lib/types';
import { useAppStore } from '@/store/app-store';
import { useRealtimeVersion } from '@/store/realtime';
import { cn } from '@/lib/utils';

const NocStatusBadge = ({ status }: { status: NocStatus }) => {
  const map: Record<NocStatus, { label: string; cls: string }> = {
    draft: { label: 'Draft', cls: 'bg-amber-500/10 text-amber-500 border-amber-500/25' },
    generated: { label: 'Generated', cls: 'bg-emerald-500/10 text-emerald-500 border-emerald-500/25' },
    archived: { label: 'Archived', cls: 'bg-zinc-500/10 text-zinc-400 border-zinc-500/25' },
  };
  const cfg = map[status];
  return (
    <span className={cn('inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium', cfg.cls)}>
      <span className="size-1.5 rounded-full bg-current" />
      {cfg.label}
    </span>
  );
};

export function NocsDashboard() {
  const version = useRealtimeVersion(['noc_record', 'noc_employee', 'noc_document']);
  const startNocCreate = useAppStore((s) => s.startNocCreate);
  const openNocRecord = useAppStore((s) => s.openNocRecord);

  const [records, setRecords] = useState<NocRecord[] | null>(null);
  const [companies, setCompanies] = useState<Company[]>([]);
  const [assets, setAssets] = useState<NocCompanyAsset[]>([]);
  const [busyId, setBusyId] = useState<string | null>(null);

  const [query, setQuery] = useState('');
  const [companyFilter, setCompanyFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState<'active' | NocStatus>('active');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const [recs, comps] = await Promise.all([
          dataApi.listNocRecords(),
          dataApi.listCompanies(),
        ]);
        if (cancelled) return;
        setRecords(recs);
        setCompanies(comps);
        // branding assets for the PDF downloads (all companies — records of
        // any issuing company can be downloaded from one dashboard)
        const assetLists = await Promise.all(comps.map((c) => dataApi.listNocCompanyAssets(c.id)));
        if (cancelled) return;
        setAssets(assetLists.flat().filter((a) => a.is_active));
      } catch (err) {
        if (!cancelled) toast.error(err instanceof Error ? err.message : 'Failed to load NOCs');
      }
    })();
    return () => { cancelled = true; };
  }, [version]);

  const stats = useMemo(() => {
    const now = new Date();
    const monthKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    const list = records ?? [];
    return {
      total: list.filter((r) => r.status !== 'archived').length,
      month: list.filter((r) => r.status !== 'archived' && r.noc_date.startsWith(monthKey)).length,
      year: list.filter((r) => r.status !== 'archived' && r.noc_date.startsWith(String(now.getFullYear()))).length,
      drafts: list.filter((r) => r.status === 'draft').length,
    };
  }, [records]);

  const filtered = useMemo(() => {
    const list = records ?? [];
    const q = query.trim().toLowerCase();
    return list.filter((r) => {
      if (statusFilter === 'active' ? r.status === 'archived' : r.status !== statusFilter) return false;
      if (companyFilter !== 'all' && r.issuing_company_id !== companyFilter) return false;
      if (fromDate && r.noc_date < fromDate) return false;
      if (toDate && r.noc_date > toDate) return false;
      if (!q) return true;
      const haystack = [
        r.noc_reference ?? '',
        r.recipient_company,
        r.project_name,
        r.issuing_company_name,
        ...r.employees.map((e) => e.employee_name),
      ];
      return haystack.some((v) => v.toLowerCase().includes(q));
    });
  }, [records, query, companyFilter, statusFilter, fromDate, toDate]);

  const assetUrl = (id: string | null): string | null => {
    if (!id) return null;
    return assets.find((a) => a.id === id)?.data_url ?? null;
  };

  const download = async (rec: NocRecord, mode: 'with_letterhead' | 'without_letterhead') => {
    setBusyId(rec.id);
    try {
      await downloadNocPdf(rec, mode, {
        letterhead: mode === 'with_letterhead' ? assetUrl(rec.letterhead_asset_id) : null,
        footer: mode === 'with_letterhead' ? assetUrl(rec.footer_asset_id) : null,
        signAndSeal: assetUrl(rec.sign_and_seal_asset_id),
      });
      toast.success(`${rec.noc_reference ?? 'Draft'} PDF downloaded`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'PDF generation failed');
    } finally {
      setBusyId(null);
    }
  };

  const duplicate = async (rec: NocRecord) => {
    setBusyId(rec.id);
    try {
      const copy = await dataApi.duplicateNoc(rec.id);
      toast.success(`Duplicated as a new draft${rec.noc_reference ? ` from ${rec.noc_reference}` : ''}`);
      startNocCreate({ editId: copy.id });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to duplicate');
    } finally {
      setBusyId(null);
    }
  };

  const toggleArchive = async (rec: NocRecord) => {
    setBusyId(rec.id);
    try {
      const archive = rec.status !== 'archived';
      await dataApi.archiveNoc(rec.id, archive);
      toast.success(archive ? 'NOC archived — restore it from the Archived filter' : 'NOC restored');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to update the NOC');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="space-y-4">
      {/* summary cards (PRD §4.1) */}
      <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
        <StatCard label="Total NOCs" value={stats.total} icon={<Layers size={18} aria-hidden />} tone="brand" />
        <StatCard label="This Month" value={stats.month} icon={<BadgeCheck size={18} aria-hidden />} tone="cyan" />
        <StatCard label="This Year" value={stats.year} icon={<FileCheck2 size={18} aria-hidden />} tone="purple" />
        <StatCard label="Drafts" value={stats.drafts} icon={<FileText size={18} aria-hidden />} tone="amber" />
      </div>

      {/* toolbar: search + filters + create (PRD §4.3) */}
      <div className="flex flex-col gap-2.5 rounded-xl border bg-card/95 p-3 shadow-sm xl:flex-row xl:items-center">
        <div className="relative min-w-0 flex-1">
          <Search size={15} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" aria-hidden />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search reference, recipient, project or employee…"
            className="pl-9"
            aria-label="Search NOCs"
          />
        </div>
        <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4 xl:w-auto">
          <Select value={companyFilter} onValueChange={setCompanyFilter}>
            <SelectTrigger className="w-full xl:w-[170px]" aria-label="Filter by issuing company"><SelectValue placeholder="Company" /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All companies</SelectItem>
              {companies.map((c) => <SelectItem key={c.id} value={c.id}>{c.name}</SelectItem>)}
            </SelectContent>
          </Select>
          <Select value={statusFilter} onValueChange={(v) => setStatusFilter(v as 'active' | NocStatus)}>
            <SelectTrigger className="w-full xl:w-[130px]" aria-label="Filter by status"><SelectValue placeholder="Status" /></SelectTrigger>
            <SelectContent>
              <SelectItem value="active">Active (default)</SelectItem>
              <SelectItem value="draft">Drafts</SelectItem>
              <SelectItem value="generated">Generated</SelectItem>
              <SelectItem value="archived">Archived</SelectItem>
            </SelectContent>
          </Select>
          <Input type="date" value={fromDate} onChange={(e) => setFromDate(e.target.value)} className="w-full xl:w-[140px]" aria-label="From date" />
          <Input type="date" value={toDate} onChange={(e) => setToDate(e.target.value)} className="w-full xl:w-[140px]" aria-label="To date" />
        </div>
        <Button onClick={() => startNocCreate()} className="shrink-0">
          <Plus size={15} aria-hidden /> Create NOC
        </Button>
      </div>

      {/* records table (PRD §4.2) */}
      {records === null ? (
        <SkeletonRows rows={4} />
      ) : filtered.length === 0 ? (
        <EmptyState
          icon={<FileText size={26} aria-hidden />}
          title={records.length === 0 ? 'No NOCs yet' : 'Nothing matches these filters'}
          description={records.length === 0
            ? 'Generate your first No Objection Certificate — pick a template, select employees and finalise.'
            : 'Try clearing the search or widening the date range.'}
          action={<Button onClick={() => startNocCreate()}><Plus size={15} aria-hidden /> Create NOC</Button>}
        />
      ) : (
        <div className="overflow-hidden rounded-xl border bg-card shadow-sm">
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="w-10">Sl.</TableHead>
                  <TableHead>NOC Reference</TableHead>
                  <TableHead>Date</TableHead>
                  <TableHead>Recipient</TableHead>
                  <TableHead>Project</TableHead>
                  <TableHead>Issuing Company</TableHead>
                  <TableHead className="text-center">Employees</TableHead>
                  <TableHead>Created By</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="w-12 text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {filtered.map((rec, i) => (
                  <TableRow key={rec.id} className={cn(rec.status === 'archived' && 'opacity-60')}>
                    <TableCell className="tabular-nums text-muted-foreground">{i + 1}</TableCell>
                    <TableCell>
                      <button
                        type="button"
                        onClick={() => openNocRecord(rec.id)}
                        className="font-semibold text-foreground underline-offset-2 hover:underline"
                      >
                        {rec.noc_reference ?? '— draft —'}
                      </button>
                    </TableCell>
                    <TableCell className="tabular-nums">{formatNocDate(rec.noc_date)}</TableCell>
                    <TableCell className="max-w-[180px] truncate" title={rec.recipient_company}>{rec.recipient_company}</TableCell>
                    <TableCell className="max-w-[170px] truncate" title={rec.project_name}>{rec.project_name}</TableCell>
                    <TableCell className="max-w-[160px] truncate" title={rec.issuing_company_name}>{rec.issuing_company_name}</TableCell>
                    <TableCell className="text-center tabular-nums" title={rec.employees.map((e) => e.employee_name).join(', ')}>
                      {rec.employees.length}
                    </TableCell>
                    <TableCell className="max-w-[130px] truncate">{rec.created_by_name ?? '—'}</TableCell>
                    <TableCell><NocStatusBadge status={rec.status} /></TableCell>
                    <TableCell className="text-right">
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button variant="ghost" size="icon" className="size-8" disabled={busyId === rec.id} aria-label="NOC actions">
                            {busyId === rec.id ? <Loader2 size={14} className="animate-spin" aria-hidden /> : <MoreHorizontal size={15} aria-hidden />}
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end" className="w-60">
                          <DropdownMenuLabel>{rec.noc_reference ?? 'Draft NOC'}</DropdownMenuLabel>
                          <DropdownMenuItem onClick={() => openNocRecord(rec.id)}>
                            <Eye size={14} aria-hidden /> View
                          </DropdownMenuItem>
                          {rec.status === 'draft' && (
                            <DropdownMenuItem onClick={() => startNocCreate({ editId: rec.id })}>
                              <Pencil size={14} aria-hidden /> Edit draft
                            </DropdownMenuItem>
                          )}
                          {rec.status === 'generated' && (
                            <DropdownMenuItem onClick={() => startNocCreate({ editId: rec.id })}>
                              <Pencil size={14} aria-hidden /> Edit this NOC
                            </DropdownMenuItem>
                          )}
                          <DropdownMenuSeparator />
                          <DropdownMenuItem
                            onClick={() => { void download(rec, 'with_letterhead'); }}
                            disabled={rec.status === 'draft'}
                          >
                            <Download size={14} aria-hidden /> Download — with letterhead
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            onClick={() => { void download(rec, 'without_letterhead'); }}
                            disabled={rec.status === 'draft'}
                          >
                            <Download size={14} aria-hidden /> Download — without letterhead
                          </DropdownMenuItem>
                          <DropdownMenuSeparator />
                          <DropdownMenuItem onClick={() => { void duplicate(rec); }}>
                            <Copy size={14} aria-hidden /> Duplicate
                          </DropdownMenuItem>
                          <DropdownMenuItem onClick={() => { void toggleArchive(rec); }}>
                            {rec.status === 'archived'
                              ? <><ArchiveRestore size={14} aria-hidden /> Restore</>
                              : <><Archive size={14} aria-hidden /> Archive</>}
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </div>
      )}
    </div>
  );
}
