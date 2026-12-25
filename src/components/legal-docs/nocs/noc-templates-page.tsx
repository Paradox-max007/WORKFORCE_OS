'use client';

// ============================================================================
// PULSE Workforce OS — NOC template management (PRD §6)
// ----------------------------------------------------------------------------
// Create / edit master templates with the placeholder registry. Every save
// bumps the version and stores a frozen noc_template_version row — generated
// NOCs keep the version they were issued from. Version history is viewable
// per template. Fine-grained access: super admins or admins holding the
// noc_templates permission can edit; everyone with Legal / Documentation
// can read.
// ============================================================================

import {
  Copy, Eye, FileText, History, Loader2, Pencil, Plus, ShieldCheck, Sparkles,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { EmptyState, SkeletonRows } from '@/components/shared/primitives';
import { dataApi } from '@/lib/data';
import { NOC_PLACEHOLDERS } from '@/lib/noc';
import type { Company, NocTemplate, NocTemplateInput, NocTemplateVersion } from '@/lib/types';
import { DEFAULT_NOC_LAYOUT, NOC_FOOTER_TAGLINE } from '@/lib/types';
import { useAuthStore } from '@/store/auth-store';
import { useRealtimeVersion } from '@/store/realtime';
import { cn } from '@/lib/utils';

interface EditorState {
  id: string | null;
  name: string;
  description: string;
  companyId: string;
  subject: string;
  body: string;
  closing: string;
  headerReserve: number;
  footerReserve: number;
  footerTagline: string;
  issuerAddress: string;
  issuerWebsite: string;
  isActive: boolean;
}

const blankEditor = (): EditorState => ({
  id: null,
  name: '',
  description: '',
  companyId: 'any',
  subject: 'NO OBJECTION CERTIFICATE',
  body: '',
  closing: 'Thanks & Regard',
  headerReserve: DEFAULT_NOC_LAYOUT.letterhead_reserve_mm,
  footerReserve: DEFAULT_NOC_LAYOUT.footer_reserve_mm,
  footerTagline: NOC_FOOTER_TAGLINE,
  issuerAddress: '',
  issuerWebsite: '',
  isActive: true,
});

export function NocTemplatesPage() {
  const version = useRealtimeVersion(['noc_template', 'noc_template_version']);
  const user = useAuthStore((s) => s.user);
  const menuPermissions = useAuthStore((s) => s.menuPermissions);
  const canEdit = user?.role === 'super_admin' || menuPermissions?.noc_templates === true;

  const [templates, setTemplates] = useState<NocTemplate[] | null>(null);
  const [companies, setCompanies] = useState<Company[]>([]);
  const [editor, setEditor] = useState<EditorState | null>(null);
  const [saving, setSaving] = useState(false);
  const [versionsOf, setVersionsOf] = useState<NocTemplate | null>(null);
  const [versions, setVersions] = useState<NocTemplateVersion[] | null>(null);
  const bodyRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const [tpls, comps] = await Promise.all([dataApi.listNocTemplates(), dataApi.listCompanies()]);
        if (cancelled) return;
        setTemplates(tpls);
        setCompanies(comps);
      } catch (err) {
        toast.error(err instanceof Error ? err.message : 'Failed to load templates');
      }
    })();
    return () => { cancelled = true; };
  }, [version]);

  const openVersions = async (tpl: NocTemplate) => {
    setVersionsOf(tpl);
    setVersions(null);
    try {
      setVersions(await dataApi.listNocTemplateVersions(tpl.id));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to load versions');
    }
  };

  const openEditor = (tpl?: NocTemplate) => {
    setEditor(tpl ? {
      id: tpl.id,
      name: tpl.name,
      description: tpl.description ?? '',
      companyId: tpl.company_id ?? 'any',
      subject: tpl.subject,
      body: tpl.body_content,
      closing: tpl.closing_content,
      headerReserve: tpl.layout_config?.letterhead_reserve_mm ?? DEFAULT_NOC_LAYOUT.letterhead_reserve_mm,
      footerReserve: tpl.layout_config?.footer_reserve_mm ?? DEFAULT_NOC_LAYOUT.footer_reserve_mm,
      footerTagline: tpl.layout_config?.footer_tagline ?? NOC_FOOTER_TAGLINE,
      issuerAddress: tpl.layout_config?.issuer_address ?? '',
      issuerWebsite: tpl.layout_config?.issuer_website ?? '',
      isActive: tpl.is_active,
    } : blankEditor());
  };

  const save = async () => {
    if (!editor) return;
    setSaving(true);
    try {
      const payload: NocTemplateInput = {
        id: editor.id ?? undefined,
        name: editor.name,
        description: editor.description || null,
        company_id: editor.companyId === 'any' ? null : editor.companyId,
        subject: editor.subject,
        body_content: editor.body,
        closing_content: editor.closing,
        layout_config: {
          letterhead_reserve_mm: Math.min(120, Math.max(30, editor.headerReserve || DEFAULT_NOC_LAYOUT.letterhead_reserve_mm)),
          footer_reserve_mm: Math.min(60, Math.max(14, editor.footerReserve || DEFAULT_NOC_LAYOUT.footer_reserve_mm)),
          footer_tagline: editor.footerTagline.trim(),
          issuer_address: editor.issuerAddress.trim() || null,
          issuer_website: editor.issuerWebsite.trim() || null,
        },
        is_active: editor.isActive,
      };
      const saved = await dataApi.saveNocTemplate(payload);
      toast.success(editor.id
        ? `Template saved — version ${saved.version} (older NOCs keep their version)`
        : 'Template created');
      setEditor(null);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to save the template');
    } finally {
      setSaving(false);
    }
  };

  const duplicate = async (tpl: NocTemplate) => {
    try {
      await dataApi.saveNocTemplate({
        name: `${tpl.name} (copy)`,
        description: tpl.description,
        company_id: tpl.company_id,
        subject: tpl.subject,
        body_content: tpl.body_content,
        closing_content: tpl.closing_content,
        layout_config: tpl.layout_config,
        is_active: tpl.is_active,
      });
      toast.success('Template duplicated');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to duplicate');
    }
  };

  const insertPlaceholder = (token: string) => {
    if (!editor) return;
    const el = bodyRef.current;
    if (!el) { setEditor({ ...editor, body: editor.body + token }); return; }
    const start = el.selectionStart ?? editor.body.length;
    const end = el.selectionEnd ?? editor.body.length;
    const next = editor.body.slice(0, start) + token + editor.body.slice(end);
    setEditor({ ...editor, body: next });
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(start + token.length, start + token.length);
    });
  };

  const grouped = useMemo(() => templates ?? [], [templates]);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border bg-card/95 p-3 shadow-sm">
        <div>
          <h3 className="text-sm font-semibold">Master templates</h3>
          <p className="text-xs text-muted-foreground">
            Every save stores a new frozen version — previously issued NOCs never change.
          </p>
        </div>
        {canEdit && <Button onClick={() => openEditor()}><Plus size={15} aria-hidden /> New template</Button>}
      </div>

      {!canEdit && (
        <p className="flex items-center gap-2 rounded-xl border border-amber-500/25 bg-amber-500/5 px-3 py-2 text-xs text-amber-600 dark:text-amber-400">
          <ShieldCheck size={14} aria-hidden />
          Read-only — master template editing needs the <span className="font-semibold">NOC Templates</span> grant
          (Admin Management → NOC → NOC system extras).
        </p>
      )}

      {templates === null ? (
        <SkeletonRows rows={3} />
      ) : grouped.length === 0 ? (
        <EmptyState
          icon={<Sparkles size={26} aria-hidden />}
          title="No templates yet"
          description="Create the standard NOC declaration once, then reuse it for every client."
          action={canEdit ? <Button onClick={() => openEditor()}><Plus size={15} aria-hidden /> New template</Button> : undefined}
        />
      ) : (
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
          {grouped.map((tpl) => (
            <div key={tpl.id} className={cn('flex flex-col rounded-xl border bg-card p-4 shadow-sm', !tpl.is_active && 'opacity-60')}>
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="truncate text-sm font-semibold">{tpl.name}</p>
                  <p className="mt-0.5 text-xs text-muted-foreground">{tpl.description ?? 'No description'}</p>
                </div>
                <span className={cn('shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-medium',
                  tpl.is_active ? 'border-emerald-500/25 bg-emerald-500/10 text-emerald-500' : 'border-zinc-500/25 bg-zinc-500/10 text-zinc-400')}>
                  {tpl.is_active ? 'Active' : 'Inactive'}
                </span>
              </div>
              <p className="mt-2 line-clamp-3 text-xs leading-relaxed text-muted-foreground">{tpl.body_content}</p>
              <div className="mt-2 flex flex-wrap gap-1.5 text-[10px] text-muted-foreground">
                <span className="rounded-full bg-muted px-2 py-0.5">{tpl.company_name ?? 'All companies'}</span>
                <span className="rounded-full bg-muted px-2 py-0.5">v{tpl.version}</span>
                <span className="rounded-full bg-muted px-2 py-0.5">
                  {tpl.layout_config?.letterhead_reserve_mm ?? DEFAULT_NOC_LAYOUT.letterhead_reserve_mm}mm header reserve
                </span>
              </div>
              <div className="mt-3 flex flex-wrap items-center gap-1.5 border-t pt-3">
                <Button variant="ghost" size="sm" className="h-7 px-2 text-xs" onClick={() => { void openVersions(tpl); }}>
                  <History size={13} aria-hidden /> History
                </Button>
                {canEdit && (
                  <>
                    <Button variant="ghost" size="sm" className="h-7 px-2 text-xs" onClick={() => openEditor(tpl)}>
                      <Pencil size={13} aria-hidden /> Edit
                    </Button>
                    <Button variant="ghost" size="sm" className="h-7 px-2 text-xs" onClick={() => { void duplicate(tpl); }}>
                      <Copy size={13} aria-hidden /> Duplicate
                    </Button>
                  </>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {/* template editor */}
      <Dialog open={editor !== null} onOpenChange={(open) => { if (!open) setEditor(null); }}>
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <FileText size={16} aria-hidden />
              {editor?.id ? 'Edit template' : 'New NOC template'}
            </DialogTitle>
            <DialogDescription>
              Saving {editor?.id ? 'bumps the version and freezes a new snapshot' : 'creates version 1'} — generated NOCs are never rewritten.
            </DialogDescription>
          </DialogHeader>
          {editor && (
            <div className="space-y-3.5">
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor="tpl-name">Template name *</Label>
                  <Input id="tpl-name" value={editor.name} onChange={(e) => setEditor({ ...editor, name: e.target.value })} placeholder="Standard NOC" />
                </div>
                <div className="space-y-1.5">
                  <Label>Issuing company</Label>
                  <Select value={editor.companyId} onValueChange={(v) => setEditor({ ...editor, companyId: v })}>
                    <SelectTrigger aria-label="Issuing company restriction"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="any">All companies</SelectItem>
                      {companies.map((c) => <SelectItem key={c.id} value={c.id}>{c.name}</SelectItem>)}
                    </SelectContent>
                  </Select>
                </div>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="tpl-desc">Description</Label>
                <Input id="tpl-desc" value={editor.description} onChange={(e) => setEditor({ ...editor, description: e.target.value })} placeholder="Standard employee deployment" />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="tpl-subject">Subject *</Label>
                <Input id="tpl-subject" value={editor.subject} onChange={(e) => setEditor({ ...editor, subject: e.target.value })} />
              </div>
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <Label htmlFor="tpl-body">Declaration *</Label>
                  <span className="text-[11px] text-muted-foreground">tap a placeholder to insert</span>
                </div>
                <Textarea
                  ref={bodyRef}
                  id="tpl-body"
                  value={editor.body}
                  onChange={(e) => setEditor({ ...editor, body: e.target.value })}
                  rows={6}
                  className="text-sm leading-relaxed"
                  placeholder="We want the following workers of our organization to work with your company…"
                />
                <div className="flex flex-wrap gap-1.5 pt-1">
                  {NOC_PLACEHOLDERS.map((p) => (
                    <button
                      key={p.token}
                      type="button"
                      title={p.description}
                      onClick={() => insertPlaceholder(p.token)}
                      className="rounded-full border bg-muted/40 px-2 py-0.5 font-mono text-[10px] text-muted-foreground transition-colors hover:border-brand/40 hover:text-brand"
                    >
                      {p.token}
                    </button>
                  ))}
                </div>
              </div>
              <div className="grid gap-3 sm:grid-cols-3">
                <div className="space-y-1.5">
                  <Label htmlFor="tpl-closing">Closing</Label>
                  <Input id="tpl-closing" value={editor.closing} onChange={(e) => setEditor({ ...editor, closing: e.target.value })} />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="tpl-header">Header reserve (mm)</Label>
                  <Input id="tpl-header" type="number" min={30} max={120} value={editor.headerReserve}
                    onChange={(e) => setEditor({ ...editor, headerReserve: Number(e.target.value) })} />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="tpl-footer">Footer reserve (mm)</Label>
                  <Input id="tpl-footer" type="number" min={14} max={60} value={editor.footerReserve}
                    onChange={(e) => setEditor({ ...editor, footerReserve: Number(e.target.value) })} />
                </div>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="tpl-tagline">Footer tagline</Label>
                <Input id="tpl-tagline" value={editor.footerTagline} onChange={(e) => setEditor({ ...editor, footerTagline: e.target.value })}
                  placeholder={NOC_FOOTER_TAGLINE} />
                <p className="text-[11px] leading-snug text-muted-foreground">
                  Centred in the footer bar of every soft-copy page (the built-in letterhead's strip).
                </p>
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor="tpl-address">Issuer address (letterhead)</Label>
                  <Input id="tpl-address" value={editor.issuerAddress} onChange={(e) => setEditor({ ...editor, issuerAddress: e.target.value })}
                    placeholder="P.O. Box 97480, Sharjah, UAE" />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="tpl-website">Issuer website (letterhead)</Label>
                  <Input id="tpl-website" value={editor.issuerWebsite} onChange={(e) => setEditor({ ...editor, issuerWebsite: e.target.value })}
                    placeholder="www.company.example" />
                </div>
              </div>
              <p className="rounded-lg border bg-muted/30 px-3 py-2 text-[11px] leading-snug text-muted-foreground">
                Address + website print on the built-in letterhead's side zones; the phone and email come from each
                NOC's signatory block. Uploaded letterhead artwork replaces the built-in design entirely.
              </p>
              <div className="flex items-center justify-between rounded-lg border bg-muted/30 px-3 py-2.5">
                <div>
                  <p className="text-sm font-medium">Active</p>
                  <p className="text-xs text-muted-foreground">Inactive templates stay usable by old NOCs but are hidden from the Create page.</p>
                </div>
                <Switch checked={editor.isActive} onCheckedChange={(v) => setEditor({ ...editor, isActive: v })} aria-label="Template active" />
              </div>
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setEditor(null)}>Cancel</Button>
            <Button onClick={() => { void save(); }} disabled={saving || !editor?.name.trim() || !editor?.subject.trim() || !editor?.body.trim()}>
              {saving ? <Loader2 size={15} className="animate-spin" aria-hidden /> : null}
              Save {editor?.id ? 'new version' : 'template'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* version history */}
      <Dialog open={versionsOf !== null} onOpenChange={(open) => { if (!open) setVersionsOf(null); }}>
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-xl">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2"><History size={16} aria-hidden /> {versionsOf?.name} — versions</DialogTitle>
            <DialogDescription>
              Frozen snapshots — generated NOCs reference the version they were issued from.
            </DialogDescription>
          </DialogHeader>
          {versions === null ? (
            <div className="flex justify-center py-6"><Loader2 className="animate-spin text-muted-foreground" aria-hidden /></div>
          ) : versions.length === 0 ? (
            <p className="py-4 text-center text-sm text-muted-foreground">No versions recorded.</p>
          ) : (
            <div className="space-y-2">
              {versions.map((v) => (
                <details key={v.id} className="rounded-lg border bg-muted/20 px-3 py-2 text-sm">
                  <summary className="flex cursor-pointer items-center justify-between gap-2">
                    <span className="font-semibold">Version {v.version_number}</span>
                    <span className="text-xs text-muted-foreground">
                      {new Date(v.created_at).toLocaleString()} · {v.created_by_name ?? '—'}
                    </span>
                    <Eye size={13} className="shrink-0 text-muted-foreground" aria-hidden />
                  </summary>
                  <p className="mt-2 whitespace-pre-wrap text-xs leading-relaxed text-muted-foreground">{v.body_content}</p>
                </details>
              ))}
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
