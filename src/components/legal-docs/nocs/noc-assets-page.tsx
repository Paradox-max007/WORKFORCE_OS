'use client';

// ============================================================================
// PULSE Workforce OS — Company branding & assets (PRD §7)
// ----------------------------------------------------------------------------
// Every company owns an INDEPENDENT asset library: letterheads (top-of-page
// artwork), footers (bottom band artwork) and combined sign & seal stamps
// (one image: the signature sweeping over the company seal).
// Upload → preview → name → default; deactivate replaces deletion (issued
// NOCs may still reference the asset). Demo mode stores inline data URLs;
// production uploads to the private noc-assets Supabase bucket and keeps the
// stable storage path.
// ============================================================================

import {
  Archive, Building2, Image as ImageIcon, Loader2, PenLine, Plus, ShieldCheck, Upload,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { EmptyState, SkeletonRows } from '@/components/shared/primitives';
import { dataApi, isDemoMode } from '@/lib/data';
import { classifyLetterheadArtwork } from '@/lib/noc-letterhead';
import { supabase } from '@/lib/supabase/client';
import type { Company, NocAssetType, NocCompanyAsset } from '@/lib/types';
import { useAuthStore } from '@/store/auth-store';
import { useRealtimeVersion } from '@/store/realtime';
import { cn } from '@/lib/utils';

const ASSET_KINDS: { type: NocAssetType; label: string; plural: string; icon: React.ReactNode; hint: string }[] = [
  { type: 'letterhead', label: 'Letterhead', plural: 'Letterheads', icon: <ImageIcon size={15} aria-hidden />, hint: 'Full A4 sheet or a header band strip — placed at its true shape, never stretched — PNG / JPG' },
  { type: 'footer', label: 'Footer', plural: 'Footers', icon: <ImageIcon size={15} aria-hidden />, hint: 'Bottom band of every NOC page — placed at its true shape above the page bottom, never stretched — PNG / JPG' },
  { type: 'sign_and_seal', label: 'Sign & Seal', plural: 'Sign & Seals', icon: <PenLine size={15} aria-hidden />, hint: 'The signature + company seal as ONE combined image — transparent PNG works best' },
];

/** read a File as a data URL (preview + demo storage) */
const fileToDataUrl = (file: File): Promise<string> => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(String(reader.result));
  reader.onerror = () => reject(new Error('Could not read the file'));
  reader.readAsDataURL(file);
});

export function NocAssetsPage() {
  const version = useRealtimeVersion(['noc_company_asset']);
  const user = useAuthStore((s) => s.user);
  const menuPermissions = useAuthStore((s) => s.menuPermissions);
  const canEdit = user?.role === 'super_admin' || menuPermissions?.noc_branding === true;

  const [companies, setCompanies] = useState<Company[]>([]);
  const [companyId, setCompanyId] = useState('');
  const [assets, setAssets] = useState<NocCompanyAsset[] | null>(null);

  // upload dialog state
  const [uploadKind, setUploadKind] = useState<NocAssetType | null>(null);
  const [uploadPreview, setUploadPreview] = useState<string | null>(null);
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [uploadShape, setUploadShape] = useState<'band' | 'fullPage' | null>(null);
  const [uploadName, setUploadName] = useState('');
  const [saving, setSaving] = useState(false);
  const [renaming, setRenaming] = useState<NocCompanyAsset | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const comps = await dataApi.listCompanies();
      if (cancelled) return;
      setCompanies(comps);
      setCompanyId((prev) => prev || (comps[0]?.id ?? ''));
    })();
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (!companyId) { setAssets(null); return; }
    let cancelled = false;
    void (async () => {
      try {
        const list = await dataApi.listNocCompanyAssets(companyId);
        if (!cancelled) setAssets(list);
      } catch (err) {
        if (!cancelled) toast.error(err instanceof Error ? err.message : 'Failed to load assets');
      }
    })();
    return () => { cancelled = true; };
  }, [companyId, version]);

  const pickFile = (file: File | undefined) => {
    if (!file) return;
    if (!/^image\/(png|jpe?g)$/i.test(file.type)) {
      toast.error('Only PNG, JPG or JPEG images are supported');
      return;
    }
    if (file.size > 10 * 1024 * 1024) {
      toast.error('Images up to 10 MB are supported');
      return;
    }
    setUploadFile(file);
    setUploadName(uploadName || file.name.replace(/\.[a-z0-9]+$/i, ''));
    setUploadShape(null);
    void fileToDataUrl(file).then((dataUrl) => {
      setUploadPreview(dataUrl);
      // measure the artwork's true shape so letterheads can tell the user how
      // they will be placed (band across the top vs full-page background)
      const img = new Image();
      img.onload = () => setUploadShape(classifyLetterheadArtwork(img.naturalWidth, img.naturalHeight).kind);
      img.onerror = () => setUploadShape(null);
      img.src = dataUrl;
    });
  };

  const saveUpload = async () => {
    if (!uploadKind || !uploadFile || !companyId) return;
    setSaving(true);
    try {
      const dataUrl = await fileToDataUrl(uploadFile);
      let storagePath = `demo://${companyId}/${uploadKind}/${Date.now()}`;
      // production: push the binary into the private noc-assets bucket, keep
      // the stable path in the DB (PRD §12 — never a temporary URL)
      if (!isDemoMode && supabase) {
        const ext = uploadFile.type === 'image/jpeg' ? 'jpg' : 'png';
        const path = `companies/${companyId}/${uploadKind}s/${crypto.randomUUID()}.${ext}`;
        const { error } = await supabase.storage.from('noc-assets').upload(path, uploadFile, { contentType: uploadFile.type });
        if (error) throw new Error(error.message);
        storagePath = path;
      }
      await dataApi.saveNocCompanyAsset({
        company_id: companyId,
        asset_type: uploadKind,
        asset_name: uploadName.trim() || uploadFile.name,
        storage_path: storagePath,
        data_url: isDemoMode ? dataUrl : null,
        mime_type: uploadFile.type,
      });
      toast.success(`${ASSET_KINDS.find((k) => k.type === uploadKind)?.label} stored`);
      setUploadKind(null);
      setUploadFile(null);
      setUploadPreview(null);
      setUploadName('');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Upload failed');
    } finally {
      setSaving(false);
    }
  };

  const setDefault = async (asset: NocCompanyAsset) => {
    try {
      await dataApi.saveNocCompanyAsset({
        id: asset.id,
        company_id: asset.company_id,
        asset_type: asset.asset_type,
        asset_name: asset.asset_name,
        storage_path: asset.storage_path,
        mime_type: asset.mime_type,
        is_default: true,
        is_active: asset.is_active,
      });
      toast.success(`Default ${asset.asset_type} updated`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to update');
    }
  };

  const rename = async () => {
    if (!renaming) return;
    try {
      await dataApi.saveNocCompanyAsset({
        id: renaming.id,
        company_id: renaming.company_id,
        asset_type: renaming.asset_type,
        asset_name: renameValue.trim() || renaming.asset_name,
        storage_path: renaming.storage_path,
        mime_type: renaming.mime_type,
        is_default: renaming.is_default,
        is_active: renaming.is_active,
      });
      toast.success('Renamed');
      setRenaming(null);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to rename');
    }
  };

  const deactivate = async (asset: NocCompanyAsset) => {
    try {
      await dataApi.deleteNocCompanyAsset(asset.id);
      toast.success(`${asset.asset_name} archived — issued NOCs keep it`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to archive');
    }
  };

  const company = companies.find((c) => c.id === companyId);

  return (
    <div className="space-y-4">
      {/* company picker (PRD §7.1) */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border bg-card/95 p-3 shadow-sm">
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <span className="rounded-lg bg-brand/10 p-1.5 text-brand"><Building2 size={15} aria-hidden /></span>
          <div className="min-w-0">
            <p className="text-sm font-semibold">{company?.name ?? 'Select a company'}</p>
            <p className="text-xs text-muted-foreground">
              {assets === null ? 'Loading asset library…' : `${assets.filter((a) => a.is_active).length} active assets · ${assets.filter((a) => !a.is_active).length} archived`}
            </p>
          </div>
        </div>
        <select
          value={companyId}
          onChange={(e) => setCompanyId(e.target.value)}
          className="h-9 rounded-lg border bg-background px-3 text-sm"
          aria-label="Company"
        >
          {companies.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
      </div>

      {!canEdit && (
        <p className="flex items-center gap-2 rounded-xl border border-amber-500/25 bg-amber-500/5 px-3 py-2 text-xs text-amber-600 dark:text-amber-400">
          <ShieldCheck size={14} aria-hidden />
          Read-only — managing branding needs the <span className="font-semibold">NOC Company Branding</span> grant
          (Admin Management → NOC → NOC system extras).
        </p>
      )}

      {assets === null ? (
        <SkeletonRows rows={4} />
      ) : (
        <div className="space-y-4">
          {ASSET_KINDS.map((kind) => {
            const list = assets.filter((a) => a.asset_type === kind.type);
            const active = list.filter((a) => a.is_active);
            return (
              <section key={kind.type} className="rounded-xl border bg-card p-4 shadow-sm">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2.5">
                    <span className="rounded-lg bg-brand/10 p-1.5 text-brand">{kind.icon}</span>
                    <div>
                      <h3 className="text-sm font-semibold">{kind.plural} <span className="ml-1 text-xs font-normal text-muted-foreground">{active.length} stored</span></h3>
                      <p className="text-xs text-muted-foreground">{kind.hint}</p>
                    </div>
                  </div>
                  {canEdit && (
                    <Button size="sm" onClick={() => { setUploadKind(kind.type); setUploadPreview(null); setUploadFile(null); setUploadShape(null); setUploadName(''); setTimeout(() => fileInputRef.current?.click(), 50); }}>
                      <Upload size={14} aria-hidden /> Upload {kind.label}
                    </Button>
                  )}
                </div>

                {active.length === 0 ? (
                  <div className="mt-3 rounded-lg border border-dashed px-3 py-6 text-center text-xs text-muted-foreground">
                    <Plus size={16} className="mx-auto mb-1 opacity-50" aria-hidden />
                    No {kind.plural.toLowerCase()} stored yet — upload one to use it on NOCs.
                  </div>
                ) : (
                  <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                    {active.map((asset) => (
                      <div key={asset.id} className={cn('overflow-hidden rounded-lg border', asset.is_default ? 'border-brand/50 ring-1 ring-brand/25' : undefined)}>
                        <div className={cn('flex h-28 items-center justify-center bg-[repeating-conic-gradient(#f4f4f5_0%_25%,#fafafa_0%_50%)] bg-[length:16px_16px] dark:bg-[repeating-conic-gradient(#27272a_0%_25%,#18181b_0%_50%)]', kind.type === 'letterhead' ? 'p-2' : 'p-3')}>
                          {asset.data_url ? (
                            // letterheads preview at their TRUE SHAPE — a band
                            // strip shows as a strip, a full A4 sheet as a
                            // page, never stretched to the card
                            <img
                              src={asset.data_url}
                              alt={asset.asset_name}
                              className="max-h-full max-w-full object-contain"
                              draggable={false}
                            />
                          ) : (
                            <span className="text-xs text-muted-foreground">Preview unavailable</span>
                          )}
                        </div>
                        <div className="space-y-1.5 border-t p-2.5">
                          <div className="flex items-center justify-between gap-2">
                            <p className="min-w-0 truncate text-xs font-semibold" title={asset.asset_name}>{asset.asset_name}</p>
                            {asset.is_default && (
                              <span className="shrink-0 rounded-full border border-brand/25 bg-brand/10 px-1.5 py-0.5 text-[9px] font-semibold text-brand">DEFAULT</span>
                            )}
                          </div>
                          {canEdit && (
                            <div className="flex flex-wrap items-center gap-1">
                              <Button variant="ghost" size="sm" className="h-6 px-2 text-[11px]" onClick={() => { setRenaming(asset); setRenameValue(asset.asset_name); }}>
                                Rename
                              </Button>
                              {!asset.is_default && (
                                <Button variant="ghost" size="sm" className="h-6 px-2 text-[11px]" onClick={() => { void setDefault(asset); }}>
                                  Set default
                                </Button>
                              )}
                              <Button variant="ghost" size="sm" className="h-6 px-2 text-[11px] text-rose-500" onClick={() => { void deactivate(asset); }}>
                                Archive
                              </Button>
                            </div>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {/* archived assets of this kind */}
                {list.some((a) => !a.is_active) && (
                  <details className="mt-2 text-xs text-muted-foreground">
                    <summary className="cursor-pointer select-none">
                      <Archive size={11} className="mr-1 inline" aria-hidden />
                      {list.filter((a) => !a.is_active).length} archived
                    </summary>
                    <div className="mt-1.5 space-y-1">
                      {list.filter((a) => !a.is_active).map((a) => (
                        <p key={a.id} className="flex items-center justify-between rounded border bg-muted/30 px-2 py-1">
                          <span className="truncate">{a.asset_name}</span>
                          <span className="shrink-0 pl-2">{a.asset_type}</span>
                        </p>
                      ))}
                    </div>
                  </details>
                )}
              </section>
            );
          })}
        </div>
      )}

      {/* upload dialog */}
      <Dialog open={uploadKind !== null} onOpenChange={(open) => { if (!open) setUploadKind(null); }}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Upload {uploadKind ? ASSET_KINDS.find((k) => k.type === uploadKind)?.label : ''}</DialogTitle>
            <DialogDescription>
              {uploadKind ? ASSET_KINDS.find((k) => k.type === uploadKind)?.hint : ''} — preview before saving.
            </DialogDescription>
          </DialogHeader>
          <input
            ref={fileInputRef}
            type="file"
            accept="image/png,image/jpeg"
            className="hidden"
            onChange={(e) => pickFile(e.target.files?.[0])}
            aria-label="Choose image"
          />
          <div className="space-y-3">
            <div className="flex h-40 items-center justify-center overflow-hidden rounded-lg border bg-muted/30">
              {uploadPreview ? (
                // true-shape preview — never stretched
                <img src={uploadPreview} alt="Upload preview" className="max-h-full max-w-full object-contain p-3" />
              ) : (
                <Button variant="outline" onClick={() => fileInputRef.current?.click()}>Choose image…</Button>
              )}
            </div>
            {uploadKind === 'letterhead' && uploadShape && (
              <p className="rounded-lg border border-brand/25 bg-brand/5 px-2.5 py-2 text-xs text-brand">
                {uploadShape === 'band'
                  ? 'Header band detected — it will span the top of the page at this exact shape and the NOC content will start below it (never stretched to the whole page).'
                  : 'Full A4 page detected — it will be used as the background of every NOC page at this exact shape.'}
              </p>
            )}
            {uploadKind === 'footer' && uploadShape && (
              <p className="rounded-lg border border-brand/25 bg-brand/5 px-2.5 py-2 text-xs text-brand">
                Footer band — it will span the bottom of every NOC page at this exact shape and the content stops above it (never stretched).
              </p>
            )}
            <div className="space-y-1.5">
              <Label htmlFor="asset-name">Asset name</Label>
              <Input id="asset-name" value={uploadName} onChange={(e) => setUploadName(e.target.value)} placeholder="Arabian Shield — Letterhead" />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => fileInputRef.current?.click()} disabled={saving}>Replace image</Button>
            <Button onClick={() => { void saveUpload(); }} disabled={saving || !uploadFile}>
              {saving ? <Loader2 size={15} className="animate-spin" aria-hidden /> : null} Save {uploadKind ? ASSET_KINDS.find((k) => k.type === uploadKind)?.label : ''}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* rename dialog */}
      <Dialog open={renaming !== null} onOpenChange={(open) => { if (!open) setRenaming(null); }}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Rename asset</DialogTitle>
          </DialogHeader>
          <div className="space-y-1.5">
            <Label htmlFor="rename-value">Name</Label>
            <Input id="rename-value" value={renameValue} onChange={(e) => setRenameValue(e.target.value)} />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setRenaming(null)}>Cancel</Button>
            <Button onClick={() => { void rename(); }}>Save</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
