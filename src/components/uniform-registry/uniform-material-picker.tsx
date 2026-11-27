'use client';

// ============================================================================
// PULSE Workforce OS — Uniform Registry → shared material catalog widgets
// ----------------------------------------------------------------------------
// The Uniform Registry issues from a MATERIAL CATALOG (uniform_material
// table): admins manage the stock (name, size-required flag, quantity) on the
// Materials tab, and every entry records the issued LINES as snapshots
// (material, qty, size). These shared widgets render those lines and pick
// them on every issuing form (registry dialog + per-employee details).
// ============================================================================

import { Package, Ruler, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';
import { UNIFORM_ITEMS, type UniformLineItem, type UniformMaterial } from '@/lib/types';

/** emoji for a material name — falls back to the package glyph for custom
 *  materials admins added themselves */
export const materialEmoji = (name: string): string | null =>
  UNIFORM_ITEMS.find((i) => i.label.toLowerCase() === name.toLowerCase())?.emoji ?? null;

// ---------------------------------------------------------------------------
// Line badges — the "Items" cell of every uniform table row
// ---------------------------------------------------------------------------

/** One issued line: emoji + name (+ ×qty, + size chip). */
function LineBadge({ line }: { line: UniformLineItem }) {
  const emoji = materialEmoji(line.material_name);
  return (
    <span
      title={`${line.material_name}${line.size ? ` — size ${line.size}` : ''} × ${line.qty}`}
      className="inline-flex shrink-0 items-center gap-1 rounded-full border border-brand/25 bg-brand/10 px-2 py-0.5 text-[11px] text-brand"
    >
      {emoji ? (
        <span aria-hidden>{emoji}</span>
      ) : (
        <Package size={10} aria-hidden />
      )}
      {line.material_name}
      {line.qty > 1 && <span className="font-semibold">×{line.qty}</span>}
      {line.size && (
        <span className="ml-0.5 inline-flex items-center gap-0.5 rounded bg-brand/20 px-1 font-medium">
          <Ruler size={9} aria-hidden />
          {line.size}
        </span>
      )}
    </span>
  );
}

/** The "Items" cell: issued material LINES when present (name, qty, size),
 *  falling back to the legacy checkbox flags for records that predate the
 *  catalog. Unknown legacy keys (material names) render as-is. */
export function UniformLinesBadges({
  items,
  lineItems,
}: {
  items: Record<string, boolean>;
  lineItems?: UniformLineItem[] | null;
}) {
  const lines = lineItems ?? [];
  if (lines.length > 0) {
    return (
      <span className="flex max-w-[340px] items-center gap-1 overflow-x-auto whitespace-nowrap [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {lines.map((l, i) => <LineBadge key={`${l.material_id}-${i}`} line={l} />)}
      </span>
    );
  }
  // legacy record — map known keys to their labels, unknown keys (material
  // names on records created after the catalog shipped) render verbatim
  const known = new Map(UNIFORM_ITEMS.map((i) => [i.key, i]));
  const given = Object.entries(items ?? {})
    .filter(([, v]) => v === true)
    .map(([key]) => known.get(key) ?? { key, label: key, emoji: null });
  if (given.length === 0) {
    return <span className="text-xs text-muted-foreground">—</span>;
  }
  return (
    <span className="flex max-w-[320px] items-center gap-1 overflow-x-auto whitespace-nowrap [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
      {given.map((i) => (
        <span
          key={i.key}
          title={i.label}
          className="inline-flex shrink-0 items-center gap-1 rounded-full border border-brand/25 bg-brand/10 px-2 py-0.5 text-[11px] text-brand"
        >
          {i.emoji ? <span aria-hidden>{i.emoji}</span> : <Package size={10} aria-hidden />}
          {i.label}
        </span>
      ))}
    </span>
  );
}

// ---------------------------------------------------------------------------
// Material picker — the issuing form's item selector (qty + size per line)
// ---------------------------------------------------------------------------

/** One picked line in a form: which material, how many, which size. */
export interface MaterialDraft {
  material_id: string;
  material_name: string;
  qty: string;
  size: string;
}

/** Convert form drafts into the payload's line items (invalid qtys dropped). */
export const draftsToLineItems = (drafts: MaterialDraft[]): UniformLineItem[] =>
  drafts
    .map((d) => ({
      material_id: d.material_id,
      material_name: d.material_name,
      qty: Math.max(1, Math.floor(Number(d.qty) || 0)),
      size: d.size.trim() || null,
    }))
    .filter((l) => l.qty >= 1);

/** Prefill drafts from a stored entry's lines (edit / renew). */
export const lineItemsToDrafts = (lines: UniformLineItem[] | null | undefined): MaterialDraft[] =>
  (lines ?? []).map((l) => ({
    material_id: l.material_id,
    material_name: l.material_name,
    qty: String(l.qty),
    size: l.size ?? '',
  }));

/**
 * Catalog-driven item picker: checking a material adds a LINE (qty defaults
 * to 1), size-required materials (shoes / uniforms) also ask for the size.
 * Shows the live stock per line and flags over-stock picks.
 */
export function UniformMaterialPicker({
  materials,
  drafts,
  onDraftsChange,
  disabled = false,
  label = 'Items Given *',
}: {
  /** every material (active + deactivated) — only active ones are pickable */
  materials: UniformMaterial[];
  drafts: MaterialDraft[];
  onDraftsChange: (next: MaterialDraft[]) => void;
  disabled?: boolean;
  label?: string;
}) {
  const active = materials.filter((m) => m.is_active);
  const matById = new Map(materials.map((m) => [m.id, m]));
  const draftByMat = new Map(drafts.map((d) => [d.material_id, d]));

  const toggle = (mat: UniformMaterial, on: boolean) => {
    if (on) {
      onDraftsChange([
        ...drafts,
        { material_id: mat.id, material_name: mat.name, qty: '1', size: '' },
      ]);
    } else {
      onDraftsChange(drafts.filter((d) => d.material_id !== mat.id));
    }
  };

  const patch = (id: string, p: Partial<MaterialDraft>) => {
    onDraftsChange(drafts.map((d) => (d.material_id === id ? { ...d, ...p } : d)));
  };

  if (active.length === 0) {
    return (
      <div className="space-y-1.5">
        <p className="text-sm font-medium">{label}</p>
        <p className="rounded-lg border border-amber-500/25 bg-amber-500/10 px-3 py-2 text-xs text-amber-500">
          No active materials in the catalog — add some on the Materials tab first.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-2">
      <p className="text-sm font-medium">{label}</p>
      <div className="space-y-2">
        {active.map((mat) => {
          const draft = draftByMat.get(mat.id);
          const qty = Math.floor(Number(draft?.qty));
          const overStock = !!draft && Number.isFinite(qty) && qty > mat.quantity_available;
          return (
            <div
              key={mat.id}
              className={cn(
                'rounded-lg border px-3 py-2 transition-colors',
                draft ? 'border-brand/40 bg-brand/5' : 'hover:bg-accent/50',
              )}
            >
              <label className="flex cursor-pointer items-center gap-2 text-sm">
                <Checkbox
                  checked={!!draft}
                  disabled={disabled}
                  onCheckedChange={(c) => toggle(mat, c === true)}
                />
                <span aria-hidden>{materialEmoji(mat.name) ?? null}</span>
                <span className="font-medium">{mat.name}</span>
                {mat.needs_size && (
                  <span className="inline-flex items-center gap-0.5 rounded-full border border-sky-500/30 bg-sky-500/10 px-1.5 py-px text-[10px] font-medium text-sky-500">
                    <Ruler size={9} /> size
                  </span>
                )}
                <span
                  className={cn(
                    'ml-auto font-mono text-[11px] tabular-nums',
                    mat.quantity_available === 0 ? 'text-rose-500' : 'text-muted-foreground',
                  )}
                >
                  {mat.quantity_available} in stock
                </span>
              </label>
              {draft && (
                <div className="mt-2 flex flex-wrap items-center gap-2 pl-7">
                  <div className="flex items-center gap-1.5">
                    <span className="text-[11px] text-muted-foreground">Qty</span>
                    <Input
                      value={draft.qty}
                      onChange={(e) => patch(mat.id, { qty: e.target.value })}
                      inputMode="numeric"
                      disabled={disabled}
                      aria-label={`Quantity of ${mat.name}`}
                      className="h-8 w-16 text-center"
                    />
                  </div>
                  {mat.needs_size && (
                    <div className="flex items-center gap-1.5">
                      <span className="text-[11px] text-muted-foreground">Size</span>
                      <Input
                        value={draft.size}
                        onChange={(e) => patch(mat.id, { size: e.target.value })}
                        disabled={disabled}
                        placeholder="e.g. 42 / L"
                        aria-label={`Size of ${mat.name}`}
                        className="h-8 w-24"
                      />
                    </div>
                  )}
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-7 gap-1 px-2 text-[11px] text-muted-foreground hover:text-rose-500"
                    disabled={disabled}
                    onClick={() => onDraftsChange(drafts.filter((d) => d.material_id !== mat.id))}
                  >
                    <X size={12} /> Remove
                  </Button>
                  {overStock && (
                    <p className="w-full text-[11px] font-medium text-rose-500">
                      Only {mat.quantity_available} × {mat.name} left in stock
                    </p>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
      {/* lines whose material was deactivated / deleted since the entry was
          issued — they cannot be re-issued, removing them restores the stock */}
      {drafts
        .filter((d) => {
          const m = matById.get(d.material_id);
          return !m || !m.is_active;
        })
        .map((d) => (
          <div
            key={d.material_id}
            className="flex items-center gap-2 rounded-lg border border-amber-500/25 bg-amber-500/10 px-3 py-2 text-xs text-amber-600 dark:text-amber-400"
          >
            <Package size={13} className="shrink-0" />
            <span className="min-w-0 flex-1">
              {d.material_name} was removed from the catalog — save without it to return
              {Number(d.qty) > 0 ? ` ${Math.floor(Number(d.qty))}` : ''} unit(s) to stock.
            </span>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 gap-1 px-2 text-[11px] text-amber-600 hover:text-rose-500 dark:text-amber-400"
              disabled={disabled}
              onClick={() => onDraftsChange(drafts.filter((x) => x.material_id !== d.material_id))}
            >
              <X size={12} /> Remove
            </Button>
          </div>
        ))}
    </div>
  );
}
