'use client';

// ============================================================================
// PULSE Workforce OS — Create / Edit NOC (PRD §5 & §9 — the central workflow)
// ----------------------------------------------------------------------------
// Guided creation with a live A4 preview:
//   1. issuing company (loads its letterheads / footers / sign & seals),
//   2. template (loads subject / declaration / closing / layout — editable
//      for THIS NOC only, never the master),
//   3. recipient + project + date,
//   4. searchable multi-select employees from the live directory (auto-filled
//      details, per-employee Company override, no duplicates),
//   5. branding assets (letterhead / footer / sign & seal) + signatory block.
// Save as Draft or Finalise (snapshots frozen, NOC-YYYY-NNNN assigned).
// Reopened drafts, duplicated NOCs AND finalised NOCs (editable — their
// reference and finalisation date never change) preload every field.
// ============================================================================

import {
  ArrowLeft, BadgeCheck, Building2, CalendarDays, Check, FileText, GitBranch, Layers, Loader2,
  MapPin, Plus, Save, Search, Trash2, UserPlus, Users, X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';
import { dataApi } from '@/lib/data';
import {
  NOC_PLACEHOLDERS, formatNocDate, nocBodySegments, nocPlaceholderContext, nocTodayYMD,
} from '@/lib/noc';
import type {
  BranchWithCount, Company, NocCompanyAsset, NocEmployeeSearchRow, NocOutputMode, NocRecord,
  NocRecordInput, NocTemplate, SiteWithCount,
} from '@/lib/types';
import { DEFAULT_NOC_LAYOUT } from '@/lib/types';
import { useAppStore } from '@/store/app-store';
import { useRealtimeVersion } from '@/store/realtime';
import { cn } from '@/lib/utils';
import { NocDocumentPreview } from './noc-document-preview';

/** one selected employee — the live directory row + the optional per-NOC
 *  Company override (PRD §5 editable company column). */
interface SelectedEmployee {
  employee_id: string;
  company_override: string;
  row: NocEmployeeSearchRow;
}

const Section = ({ icon, title, sub, children }: {
  icon: React.ReactNode; title: string; sub?: string; children: React.ReactNode;
}) => (
  <section className="rounded-xl border bg-card p-4 shadow-sm">
    <div className="flex items-center gap-2.5">
      <span className="rounded-lg bg-brand/10 p-1.5 text-brand">{icon}</span>
      <div>
        <h3 className="text-sm font-semibold">{title}</h3>
        {sub && <p className="text-xs text-muted-foreground">{sub}</p>}
      </div>
    </div>
    <div className="mt-3.5 space-y-3">{children}</div>
  </section>
);

export function NocCreatePage() {
  const version = useRealtimeVersion(['noc_template', 'noc_company_asset']);
  const setNocTab = useAppStore((s) => s.setNocTab);
  const startNocCreate = useAppStore((s) => s.startNocCreate);
  const editingDraftId = useAppStore((s) => s.nocEditingDraftId);
  const duplicateFromId = useAppStore((s) => s.nocDuplicateFromId);
  const openNocRecord = useAppStore((s) => s.openNocRecord);

  const [companies, setCompanies] = useState<Company[]>([]);
  const [templates, setTemplates] = useState<NocTemplate[]>([]);
  const [assets, setAssets] = useState<NocCompanyAsset[]>([]);
  const [branches, setBranches] = useState<BranchWithCount[]>([]);
  const [sites, setSites] = useState<SiteWithCount[]>([]);

  const [companyId, setCompanyId] = useState('');
  const [templateId, setTemplateId] = useState('none');
  const [recipient, setRecipient] = useState('');
  const [poBox, setPoBox] = useState('');
  const [location, setLocation] = useState('');
  const [project, setProject] = useState('');
  const [branchId, setBranchId] = useState('');
  const [nocDate, setNocDate] = useState(nocTodayYMD());
  const [subject, setSubject] = useState('NO OBJECTION CERTIFICATE');
  const [body, setBody] = useState('');
  const [closing, setClosing] = useState('Thanks & Regard');
  /** company name printed under the closing — empty = the full issuing
   *  company name; type an abbreviation (e.g. ASM) to print that instead */
  const [closingCompany, setClosingCompany] = useState('');
  const [letterheadId, setLetterheadId] = useState('none');
  const [footerId, setFooterId] = useState('none');
  const [signSealId, setSignSealId] = useState('none');
  const [signatoryName, setSignatoryName] = useState('');
  const [signatoryPhone, setSignatoryPhone] = useState('');
  const [signatoryEmail, setSignatoryEmail] = useState('');
  const [selected, setSelected] = useState<SelectedEmployee[]>([]);

  /** status of the record being edited — 'generated' means a FINALISED NOC
   *  is being edited (its reference + finalisation date are preserved on
   *  save; the Finalise button disappears — it is already finalised) */
  const [editStatus, setEditStatus] = useState<'draft' | 'generated' | null>(null);
  const [editReference, setEditReference] = useState<string | null>(null);

  const [employeeQuery, setEmployeeQuery] = useState('');
  const [results, setResults] = useState<NocEmployeeSearchRow[]>([]);
  const [searching, setSearching] = useState(false);

  const [mode, setMode] = useState<NocOutputMode>('with_letterhead');
  const [saving, setSaving] = useState(false);
  const [finaliseOpen, setFinaliseOpen] = useState(false);

  const bodyRef = useRef<HTMLTextAreaElement>(null);
  const draftIdRef = useRef<string | null>(null);
  /** which source the form was last loaded from — re-loads whenever the
   *  navigation payload changes (new blank form / another draft / another
   *  duplicate), even when this page stayed mounted the whole time. */
  const loadKeyRef = useRef<string | null>(null);

  // ---- load catalogues (companies / templates / branches / sites) -------------
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const [comps, tpls, brs, sts] = await Promise.all([
          dataApi.listCompanies(), dataApi.listNocTemplates(), dataApi.listBranches(), dataApi.listSites(),
        ]);
        if (cancelled) return;
        setCompanies(comps);
        setTemplates(tpls);
        setBranches(brs.filter((b) => b.is_active));
        setSites(sts);
      } catch (err) {
        toast.error(err instanceof Error ? err.message : 'Failed to load the NOC catalogue');
      }
    })();
    return () => { cancelled = true; };
  }, [version]);

  // ---- load the draft to edit / the NOC to duplicate / reset to blank --------
  const loadKey = editingDraftId ?? duplicateFromId ?? '__new__';
  useEffect(() => {
    if (companies.length === 0 || loadKeyRef.current === loadKey) return;
    loadKeyRef.current = loadKey;

    // fresh blank form (Create NOC from the dashboard)
    if (loadKey === '__new__') {
      draftIdRef.current = null;
      setEditStatus(null);
      setEditReference(null);
      setCompanyId('');
      setTemplateId('none');
      setRecipient('');
      setPoBox('');
      setLocation('');
      setProject('');
      setBranchId('');
      setNocDate(nocTodayYMD());
      setSubject('NO OBJECTION CERTIFICATE');
      setBody('');
      setClosing('Thanks & Regard');
      setClosingCompany('');
      setLetterheadId('none');
      setFooterId('none');
      setSignSealId('none');
      setSignatoryName('');
      setSignatoryPhone('');
      setSignatoryEmail('');
      setSelected([]);
      setEmployeeQuery('');
      return;
    }

    let cancelled = false;
    void (async () => {
      try {
        const rec = await dataApi.getNocRecord(loadKey);
        if (cancelled) return;
        draftIdRef.current = editingDraftId ?? null; // a duplicate is a NEW draft
        setEditStatus(editingDraftId && rec.status !== 'draft' ? 'generated' : null);
        setEditReference(rec.status !== 'draft' ? rec.noc_reference : null);
        setCompanyId(rec.issuing_company_id);
        setTemplateId(rec.template_id ?? 'none');
        setRecipient(rec.recipient_company);
        setPoBox(rec.recipient_po_box ?? '');
        setLocation(rec.recipient_location ?? '');
        setProject(rec.project_name);
        setBranchId(rec.branch_id ?? '');
        setNocDate(rec.noc_date || nocTodayYMD());
        setSubject(rec.subject || 'NO OBJECTION CERTIFICATE');
        setBody(rec.body_content);
        setClosing(rec.closing_content || 'Thanks & Regard');
        setClosingCompany(rec.closing_company_name ?? '');
        setLetterheadId(rec.letterhead_asset_id ?? 'none');
        setFooterId(rec.footer_asset_id ?? 'none');
        setSignSealId(rec.sign_and_seal_asset_id ?? 'none');
        setSignatoryName(rec.signature_name ?? '');
        setSignatoryPhone(rec.signature_phone ?? '');
        setSignatoryEmail(rec.signature_email ?? '');
        setSelected(rec.employees.map((e) => ({
          employee_id: e.employee_id ?? '',
          company_override: e.company_override ?? e.company ?? '',
          row: {
            id: e.employee_id ?? '',
            full_name: e.employee_name,
            employee_code: '',
            trade: e.trade,
            nationality: e.nationality,
            company_name: e.company,
            passport_number: e.passport_number,
          },
        })).filter((s) => s.employee_id));
      } catch (err) {
        toast.error(err instanceof Error ? err.message : 'Failed to load the NOC');
      }
    })();
    return () => { cancelled = true; };
  }, [loadKey, companies.length, editingDraftId]);

  // ---- assets of the selected issuing company ------------------------------
  useEffect(() => {
    if (!companyId) { setAssets([]); return; }
    let cancelled = false;
    void (async () => {
      try {
        const list = await dataApi.listNocCompanyAssets(companyId);
        if (cancelled) return;
        setAssets(list.filter((a) => a.is_active));
      } catch (err) {
        toast.error(err instanceof Error ? err.message : 'Failed to load branding assets');
      }
    })();
    return () => { cancelled = true; };
  }, [companyId, version]);

  // default-asset preselection: whenever the company's assets load and the
  // current selection is empty/invalid, take the company defaults (PRD §5 S1)
  useEffect(() => {
    const defaults = (type: string) => assets.find((a) => a.asset_type === type && a.is_default) ?? null;
    const pick = (current: string, type: string): string => {
      if (current !== 'none' && assets.some((a) => a.id === current)) return current;
      return defaults(type)?.id ?? 'none';
    };
    setLetterheadId((c) => pick(c, 'letterhead'));
    setFooterId((c) => pick(c, 'footer'));
    setSignSealId((c) => pick(c, 'sign_and_seal'));
  }, [assets]);

  // ---- employee search (debounced) ------------------------------------------
  useEffect(() => {
    let cancelled = false;
    setSearching(true);
    const t = setTimeout(() => {
      void (async () => {
        try {
          const rows = await dataApi.searchNocEmployees(employeeQuery);
          if (!cancelled) setResults(rows);
        } catch {
          if (!cancelled) setResults([]);
        } finally {
          if (!cancelled) setSearching(false);
        }
      })();
    }, 220);
    return () => { cancelled = true; clearTimeout(t); };
  }, [employeeQuery, version]);

  // ---- template change → load its content for THIS NOC (editable) -----------
  const onTemplateChange = useCallback((id: string) => {
    setTemplateId(id);
    const tpl = templates.find((t) => t.id === id);
    if (tpl) {
      setSubject(tpl.subject);
      setBody(tpl.body_content);
      setClosing(tpl.closing_content || 'Thanks & Regard');
    }
  }, [templates]);

  const companyTemplates = useMemo(
    () => templates.filter((t) => t.is_active && (!t.company_id || t.company_id === companyId)),
    [templates, companyId],
  );

  /** the site whose name matches the typed project (case-insensitive — the
   *  same rule the engines use at finalisation) — null = a brand-new project */
  const knownSite = useMemo(() => {
    const name = project.trim().toLowerCase();
    if (!name) return null;
    return sites.find((s) => s.name.toLowerCase() === name) ?? null;
  }, [project, sites]);

  const assetsOf = (type: string) => assets.filter((a) => a.asset_type === type);
  const assetUrl = (id: string | null): string | null =>
    id && id !== 'none' ? assets.find((a) => a.id === id)?.data_url ?? null : null;

  // ---- employee selection ----------------------------------------------------
  const selectedIds = useMemo(() => new Set(selected.map((s) => s.employee_id)), [selected]);
  const addEmployee = (row: NocEmployeeSearchRow) => {
    if (selectedIds.has(row.id)) return;
    setSelected((prev) => [...prev, { employee_id: row.id, company_override: '', row }]);
  };
  const removeEmployee = (employeeId: string) => {
    setSelected((prev) => prev.filter((s) => s.employee_id !== employeeId));
  };
  const setOverride = (employeeId: string, value: string) => {
    setSelected((prev) => prev.map((s) => (s.employee_id === employeeId ? { ...s, company_override: value } : s)));
  };

  // ---- preview model + payload ------------------------------------------------
  const previewNoc = useMemo<NocRecord>(() => ({
    id: draftIdRef.current ?? 'preview',
    // editing a finalised NOC → the preview shows its real reference + status
    noc_reference: editStatus === 'generated' ? editReference : null,
    status: editStatus ?? 'draft',
    issuing_company_id: companyId,
    issuing_company_name: companies.find((c) => c.id === companyId)?.name ?? '—',
    template_id: templateId !== 'none' ? templateId : null,
    template_version_id: null,
    template_name: templates.find((t) => t.id === templateId)?.name ?? 'Custom NOC',
    template_version: null,
    recipient_company: recipient,
    recipient_po_box: poBox || null,
    recipient_location: location || null,
    project_name: project,
    branch_id: branchId || null,
    branch_name: branches.find((b) => b.id === branchId)?.name ?? null,
    created_site_id: null,
    created_site_name: null,
    noc_date: nocDate,
    subject,
    body_content: body,
    closing_content: closing,
    closing_company_name: closingCompany.trim() || null,
    letterhead_asset_id: letterheadId !== 'none' ? letterheadId : null,
    footer_asset_id: footerId !== 'none' ? footerId : null,
    sign_and_seal_asset_id: signSealId !== 'none' ? signSealId : null,
    signature_name: signatoryName || null,
    signature_phone: signatoryPhone || null,
    signature_email: signatoryEmail || null,
    layout_config: templates.find((t) => t.id === templateId)?.layout_config ?? { ...DEFAULT_NOC_LAYOUT },
    employees: selected.map((s, i) => ({
      id: `${s.employee_id}-${i}`,
      noc_id: 'preview',
      employee_id: s.employee_id,
      serial_number: i + 1,
      employee_name: s.row.full_name,
      trade: s.row.trade,
      company: s.company_override.trim() || s.row.company_name,
      nationality: s.row.nationality,
      passport_number: s.row.passport_number,
      company_override: s.company_override.trim() || null,
    })),
    created_by_name: null,
    finalised_at: null,
    created_at: '',
    updated_at: '',
  }), [companyId, companies, templates, templateId, recipient, poBox, location, project, branchId,
    branches, nocDate, subject, body, closing, closingCompany, letterheadId, footerId, signSealId, signatoryName,
    signatoryPhone, signatoryEmail, selected, editStatus, editReference]);

  const buildInput = (): NocRecordInput => ({
    issuing_company_id: companyId,
    template_id: templateId !== 'none' ? templateId : null,
    recipient_company: recipient,
    recipient_po_box: poBox,
    recipient_location: location,
    project_name: project,
    branch_id: branchId || null,
    noc_date: nocDate,
    subject,
    body_content: body,
    closing_content: closing,
    closing_company_name: closingCompany.trim() || null,
    letterhead_asset_id: letterheadId !== 'none' ? letterheadId : null,
    footer_asset_id: footerId !== 'none' ? footerId : null,
    sign_and_seal_asset_id: signSealId !== 'none' ? signSealId : null,
    signature_name: signatoryName,
    signature_phone: signatoryPhone,
    signature_email: signatoryEmail,
    employees: selected.map((s) => ({
      employee_id: s.employee_id,
      company_override: s.company_override.trim() || null,
    })),
  });

  const ctx = nocPlaceholderContext(previewNoc);

  const saveDraft = async (thenOpen = false): Promise<boolean> => {
    setSaving(true);
    try {
      const input = buildInput();
      const rec = draftIdRef.current
        ? await dataApi.updateNocDraft(draftIdRef.current, input)
        : await dataApi.createNocDraft(input);
      draftIdRef.current = rec.id;
      // editing a FINALISED NOC — the save re-issues the same reference
      if (editStatus === 'generated') {
        toast.success(`Changes saved — ${rec.noc_reference} re-issued with the updates`);
      } else {
        toast.success('Draft saved');
      }
      if (thenOpen) openNocRecord(rec.id);
      return true;
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to save the draft');
      return false;
    } finally {
      setSaving(false);
    }
  };

  const finalise = async () => {
    setSaving(true);
    try {
      const input = buildInput();

      // editing an ALREADY-FINALISED NOC — "Finalise NOC" = save the re-issue
      // of the SAME reference, then clear the form so the next NOC can be
      // created right away (no page reload needed)
      if (editStatus === 'generated') {
        const rec = draftIdRef.current
          ? await dataApi.updateNocDraft(draftIdRef.current, input)
          : await dataApi.createNocDraft(input);
        toast.success(`Changes saved — ${rec.noc_reference} re-issued`, {
          description: 'This form is cleared and ready for the next NOC.',
          action: { label: 'Open NOC', onClick: () => openNocRecord(rec.id) },
        });
        startNocCreate();
        return;
      }

      // ensure a draft exists first (first-ever finalise straight from a blank form)
      const id = draftIdRef.current
        ? await dataApi.updateNocDraft(draftIdRef.current, input).then((r) => r.id)
        : await dataApi.createNocDraft(input).then((r) => r.id);
      const rec = await dataApi.finaliseNoc(id, input);
      toast.success(`NOC finalised — ${rec.noc_reference}`, {
        description: 'This form is cleared and ready for the next NOC.',
        action: { label: 'Open NOC', onClick: () => openNocRecord(rec.id) },
      });
      // the project auto-registered as a new site → tell the issuer what happened
      if (rec.created_site_name) {
        const moved = rec.employees.filter((e) => e.employee_id).length;
        toast.success(
          `"${rec.created_site_name}" registered as a new site under ${rec.branch_name ?? 'its branch'} — `
          + `${moved} team member${moved === 1 ? '' : 's'} added (set the team leader later from Sites)`,
          { duration: 7000 },
        );
      }
      // reset to a BLANK form (clears the editing payload in the store too —
      // the "Create NOC" tab and dashboard button both give a fresh form)
      startNocCreate();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Finalisation failed');
    } finally {
      setSaving(false);
      setFinaliseOpen(false);
    }
  };

  const canFinalise = !!(companyId && recipient.trim() && project.trim() && branchId
    && /^\d{4}-\d{2}-\d{2}$/.test(nocDate) && subject.trim() && body.trim() && selected.length > 0);

  const insertPlaceholder = (token: string) => {
    const el = bodyRef.current;
    if (!el) { setBody((b) => `${b}${token}`); return; }
    const start = el.selectionStart ?? body.length;
    const end = el.selectionEnd ?? body.length;
    const next = body.slice(0, start) + token + body.slice(end);
    setBody(next);
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(start + token.length, start + token.length);
    });
  };

  return (
    <div className="space-y-4">
      {/* header */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="ghost" size="sm" onClick={() => setNocTab('records')}>
            <ArrowLeft size={14} aria-hidden /> Back to NOC records
          </Button>
          {editStatus === 'generated' && (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/25 bg-emerald-500/10 px-2.5 py-1 text-[11px] font-medium text-emerald-500">
              <BadgeCheck size={12} aria-hidden /> Editing finalised {editReference} — saving keeps this reference
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" disabled={saving} onClick={() => { void saveDraft(); }}>
            {saving ? <Loader2 size={15} className="animate-spin" aria-hidden /> : <Save size={15} aria-hidden />}
            {editStatus === 'generated' ? 'Save changes' : 'Save as Draft'}
          </Button>
          {/* Finalise sits NEXT TO Save in EVERY state — saving only drafts it,
              Finalise saves + issues and clears the form for the next NOC */}
          <Button disabled={saving || !canFinalise} onClick={() => setFinaliseOpen(true)}>
            <BadgeCheck size={15} aria-hidden /> Finalise NOC
          </Button>
        </div>
      </div>

      <div className="grid gap-5 xl:grid-cols-[minmax(0,1fr)_520px] 2xl:grid-cols-[minmax(0,1fr)_640px]">
        {/* ------------------------------- form column ------------------------------ */}
        <div className="space-y-4">
          {/* step 1 — issuing company */}
          <Section icon={<Building2 size={15} aria-hidden />} title="1 · Issuing company"
            sub="Selecting the company loads its letterheads, footers and sign & seals.">
            <Select value={companyId} onValueChange={setCompanyId}>
              <SelectTrigger aria-label="Issuing company"><SelectValue placeholder="Choose the issuing company" /></SelectTrigger>
              <SelectContent>
                {companies.map((c) => <SelectItem key={c.id} value={c.id}>{c.name}</SelectItem>)}
              </SelectContent>
            </Select>
          </Section>

          {/* step 2 — template */}
          <Section icon={<FileText size={15} aria-hidden />} title="2 · NOC template"
            sub="The template's subject, declaration and closing load below — edit them for this NOC only; the master stays untouched.">
            <Select value={templateId} onValueChange={onTemplateChange}>
              <SelectTrigger aria-label="NOC template"><SelectValue placeholder="Choose a template" /></SelectTrigger>
              <SelectContent>
                <SelectItem value="none">Custom (no template)</SelectItem>
                {companyTemplates.map((t) => (
                  <SelectItem key={t.id} value={t.id}>
                    {t.name}{t.version > 1 ? ` (v${t.version})` : ''}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Section>

          {/* step 3 — recipient, branch + project */}
          <Section icon={<CalendarDays size={15} aria-hidden />} title="3 · Recipient, branch & project"
            sub="The NOC is addressed to the recipient company for the named project — the branch decides where the project registers as a site.">
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5 sm:col-span-2">
                <Label htmlFor="noc-recipient">Recipient company *</Label>
                <Input id="noc-recipient" value={recipient} onChange={(e) => setRecipient(e.target.value)} placeholder="M/s. PERFECT FINISH COATING L.L.C" />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="noc-pobox">P.O. Box</Label>
                <Input id="noc-pobox" value={poBox} onChange={(e) => setPoBox(e.target.value)} placeholder="283246" />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="noc-location">Recipient location</Label>
                <Input id="noc-location" value={location} onChange={(e) => setLocation(e.target.value)} placeholder="Dubai, UAE" />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="noc-project">Project name *</Label>
                <Input id="noc-project" value={project} onChange={(e) => setProject(e.target.value)} placeholder="DUBAI FESTIVAL CITY" />
              </div>
              <div className="space-y-1.5">
                <div className="flex items-center gap-1.5">
                  <GitBranch size={12} className="text-muted-foreground" aria-hidden />
                  <Label htmlFor="noc-branch">Prepared for branch *</Label>
                </div>
                <Select value={branchId} onValueChange={setBranchId}>
                  <SelectTrigger id="noc-branch" aria-label="Prepared for branch">
                    <SelectValue placeholder="Choose the branch" />
                  </SelectTrigger>
                  <SelectContent>
                    {branches.map((b) => <SelectItem key={b.id} value={b.id}>{b.name}</SelectItem>)}
                  </SelectContent>
                </Select>
              </div>
              <div className="sm:col-span-2">
                {knownSite ? (
                  <p className="flex items-start gap-1.5 rounded-lg border border-muted bg-muted/30 px-2.5 py-2 text-[11px] leading-snug text-muted-foreground">
                    <MapPin size={12} className="mt-0.5 shrink-0" aria-hidden />
                    "{project.trim()}" already exists as a site{knownSite.branch_id ? ` under ${branches.find((b) => b.id === knownSite.branch_id)?.name ?? 'its branch'}` : ''} — finalising this NOC will not create another one.
                  </p>
                ) : (
                  <p className="flex items-start gap-1.5 rounded-lg border border-brand/25 bg-brand/5 px-2.5 py-2 text-[11px] leading-snug text-muted-foreground">
                    <MapPin size={12} className="mt-0.5 shrink-0 text-brand" aria-hidden />
                    {project.trim()
                      ? <>New project — "{project.trim()}" will be registered as a site under the selected branch when this NOC is finalised, with the listed employees as its team (team leader can be set later).</>
                      : <>New projects register as sites under the selected branch automatically when the NOC is finalised — no manual site creation needed.</>}
                  </p>
                )}
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="noc-date">NOC date *</Label>
                <Input id="noc-date" type="date" value={nocDate} onChange={(e) => setNocDate(e.target.value)} />
              </div>
            </div>
          </Section>

          {/* step 4 — employee search & selection */}
          <Section icon={<Users size={15} aria-hidden />} title="4 · Employees"
            sub="Search the directory by name, code, passport, nationality, trade or company — details auto-fill, the Company column stays editable per employee.">
            <div className="relative">
              <Search size={15} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" aria-hidden />
              <Input
                value={employeeQuery}
                onChange={(e) => setEmployeeQuery(e.target.value)}
                placeholder="Search employees…"
                className="pl-9"
                aria-label="Search employees"
              />
              {searching && (
                <Loader2 size={14} className="absolute right-3 top-1/2 -translate-y-1/2 animate-spin text-muted-foreground" aria-hidden />
              )}
            </div>
            {results.length > 0 && (
              <div className="max-h-56 space-y-1 overflow-y-auto rounded-lg border p-1.5">
                {results.map((row) => {
                  const already = selectedIds.has(row.id);
                  return (
                    <button
                      key={row.id}
                      type="button"
                      onClick={() => (already ? removeEmployee(row.id) : addEmployee(row))}
                      className={cn(
                        'flex w-full items-center justify-between gap-2 rounded-md border px-2.5 py-2 text-left text-xs transition-colors',
                        already ? 'border-brand/40 bg-brand/10' : 'border-transparent bg-muted/30 hover:bg-muted/60',
                      )}
                    >
                      <span className="min-w-0">
                        <span className="font-semibold">{row.full_name}</span>
                        <span className="ml-2 text-muted-foreground">{row.employee_code}</span>
                        <span className="block truncate text-muted-foreground">
                          {row.trade} · {row.nationality} · {row.company_name}
                        </span>
                      </span>
                      <span className={cn('shrink-0 rounded-md p-1', already ? 'bg-brand/20 text-brand' : 'bg-muted text-muted-foreground')}>
                        {already ? <Check size={13} aria-hidden /> : <Plus size={13} aria-hidden />}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}

            {selected.length === 0 ? (
              <p className="rounded-lg border border-dashed px-3 py-4 text-center text-xs text-muted-foreground">
                No employees selected yet — search above and tap a result to add them.
              </p>
            ) : (
              <div className="overflow-hidden rounded-lg border">
                <div className="flex items-center justify-between border-b bg-muted/40 px-3 py-1.5">
                  <p className="text-xs font-semibold">Selected employees ({selected.length})</p>
                  <p className="text-[11px] text-muted-foreground">Company column editable per NOC</p>
                </div>
                <div className="divide-y">
                  {selected.map((s, i) => (
                    <div key={s.employee_id} className="flex flex-wrap items-center gap-2 px-3 py-2 text-xs">
                      <span className="w-5 shrink-0 tabular-nums text-muted-foreground">{i + 1}.</span>
                      <span className="min-w-0 flex-1">
                        <span className="font-semibold">{s.row.full_name}</span>
                        <span className="ml-2 text-muted-foreground">{s.row.trade}</span>
                        <span className="ml-2 text-muted-foreground">{s.row.passport_number}</span>
                      </span>
                      <Input
                        value={s.company_override}
                        onChange={(e) => setOverride(s.employee_id, e.target.value)}
                        placeholder={s.row.company_name ?? 'Company'}
                        className="h-7 w-44 text-xs"
                        aria-label={`Company override for ${s.row.full_name}`}
                      />
                      <Button variant="ghost" size="icon" className="size-7 text-rose-500" onClick={() => removeEmployee(s.employee_id)} aria-label={`Remove ${s.row.full_name}`}>
                        <Trash2 size={13} aria-hidden />
                      </Button>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </Section>

          {/* step 5 — branding + signatory */}
          <Section icon={<Layers size={15} aria-hidden />} title="5 · Branding & signatory"
            sub="Letterhead (top), footer (bottom band) and the combined sign & seal stamp — with no uploaded letterhead the soft copy carries the built-in one.">
            <div className="grid gap-3 sm:grid-cols-3">
              {([
                ['Letterhead', letterheadId, setLetterheadId, 'letterhead'],
                ['Footer', footerId, setFooterId, 'footer'],
                ['Sign & Seal', signSealId, setSignSealId, 'sign_and_seal'],
              ] as const).map(([label, value, setter, type]) => {
                const list = assetsOf(type);
                const hasNoneOption = type === 'letterhead' || type === 'footer';
                return (
                  <div key={type} className="space-y-1.5">
                    <Label>{label}</Label>
                    {list.length === 0 && !hasNoneOption ? (
                      <p className="rounded-md border border-dashed px-2.5 py-2 text-[11px] leading-tight text-muted-foreground">
                        No sign & seal stored for this company — add one under Company Branding & Assets.
                      </p>
                    ) : (
                      <Select value={value} onValueChange={setter as (v: string) => void}>
                        <SelectTrigger aria-label={label}><SelectValue /></SelectTrigger>
                        <SelectContent>
                          {type === 'letterhead' && <SelectItem value="none">Built-in letterhead (soft copy)</SelectItem>}
                          {type === 'footer' && <SelectItem value="none">Built-in footer bar (soft copy)</SelectItem>}
                          {type === 'sign_and_seal' && <SelectItem value="none">None</SelectItem>}
                          {list.map((a) => (
                            <SelectItem key={a.id} value={a.id}>
                              {a.asset_name}{a.is_default ? ' · default' : ''}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    )}
                  </div>
                );
              })}
            </div>
            <div className="grid gap-3 sm:grid-cols-3">
              <div className="space-y-1.5">
                <Label htmlFor="noc-sig-name">Signatory name</Label>
                <Input id="noc-sig-name" value={signatoryName} onChange={(e) => setSignatoryName(e.target.value)} placeholder="Amira Sultan" />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="noc-sig-phone">Contact number</Label>
                <Input id="noc-sig-phone" value={signatoryPhone} onChange={(e) => setSignatoryPhone(e.target.value)} placeholder="+971 4 123 4567" />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="noc-sig-email">Email</Label>
                <Input id="noc-sig-email" value={signatoryEmail} onChange={(e) => setSignatoryEmail(e.target.value)} placeholder="noc@company.example" />
              </div>
            </div>
          </Section>

          {/* content editor */}
          <Section icon={<FileText size={15} aria-hidden />} title="Document content"
            sub={`Subject, declaration and closing for this NOC — placeholders like {{"{{project_name}}"}} fill automatically (date prints as ${formatNocDate(nocDate) || 'DD-MM-YYYY'}). Wrap any text in {{"{{…}}"}} to print it BOLD.`}>
            <div className="space-y-1.5">
              <Label htmlFor="noc-subject">Subject *</Label>
              <Input id="noc-subject" value={subject} onChange={(e) => setSubject(e.target.value)} />
            </div>
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <Label htmlFor="noc-body">Declaration *</Label>
                <span className="text-[11px] text-muted-foreground">tap a placeholder to insert · {"{{text}} prints bold"}</span>
              </div>
              <Textarea
                ref={bodyRef}
                id="noc-body"
                value={body}
                onChange={(e) => setBody(e.target.value)}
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
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="noc-closing">Closing</Label>
                <Input id="noc-closing" value={closing} onChange={(e) => setClosing(e.target.value)} />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="noc-closing-company">Company name in the closing</Label>
                <Input
                  id="noc-closing-company"
                  value={closingCompany}
                  onChange={(e) => setClosingCompany(e.target.value)}
                  placeholder={companies.find((c) => c.id === companyId)?.name ?? 'Issuing company name'}
                />
              </div>
              <p className="text-[11px] leading-snug text-muted-foreground sm:col-span-2">
                Leave the company name empty to print the full issuing company name — type an abbreviation (e.g. ASM) to print that instead under the closing.
              </p>
            </div>
            {/* live rendered body preview (placeholders resolved — the
                {{company_name}} token and the literal company name print BOLD,
                exactly like the certificate) */}
            {body.trim() && (
              <div className="rounded-lg border bg-muted/20 p-3 text-xs leading-relaxed text-muted-foreground">
                <p className="mb-1 font-semibold text-foreground">Rendered declaration</p>
                <p className="text-foreground/80">
                  {nocBodySegments(body, ctx, companies.find((c) => c.id === companyId)?.name).map((seg, i) => (
                    <b key={i} className={seg.bold ? 'font-bold text-foreground' : 'font-normal'}>{seg.text}</b>
                  ))}
                </p>
              </div>
            )}
          </Section>
        </div>

        {/* ----------------------------- preview column ----------------------------- */}
        <div className="space-y-3 xl:sticky xl:top-20 xl:self-start">
          <div className="flex items-center justify-between gap-2">
            <p className="text-sm font-semibold">Live preview</p>
            <Tabs value={mode} onValueChange={(v) => setMode(v as NocOutputMode)}>
              <TabsList className="h-8">
                <TabsTrigger value="with_letterhead" className="text-[11px] px-2.5">Soft copy</TabsTrigger>
                <TabsTrigger value="without_letterhead" className="text-[11px] px-2.5">Hard copy</TabsTrigger>
              </TabsList>
            </Tabs>
          </div>
          <NocDocumentPreview
            noc={previewNoc}
            mode={mode}
            letterheadUrl={assetUrl(letterheadId)}
            footerUrl={assetUrl(footerId)}
            signAndSealUrl={assetUrl(signSealId)}
            className="max-w-full"
          />
          <p className="text-center text-[11px] leading-snug text-muted-foreground">
            <UserPlus size={11} className="mr-1 inline" aria-hidden />
            The layout is identical in both modes — the hard copy simply reserves the letterhead
            band for pre-printed paper.
          </p>
        </div>
      </div>

      {/* finalise confirmation (PRD §10 — snapshot freeze warning) */}
      <AlertDialog open={finaliseOpen} onOpenChange={setFinaliseOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{editStatus === 'generated' ? `Re-issue ${editReference}?` : 'Finalise this NOC?'}</AlertDialogTitle>
            <AlertDialogDescription>
              {editStatus === 'generated' ? (
                <>
                  {selected.length} employee{selected.length === 1 ? '' : 's'} · {recipient || 'recipient'} ·{' '}
                  {project || 'project'} · {branches.find((b) => b.id === branchId)?.name ?? 'no branch'}. Confirming
                  saves your changes and re-issues the SAME reference ({editReference}) with refreshed documents.
                  The form then clears so you can create the next NOC straight away.
                </>
              ) : (
                <>
                  {selected.length} employee{selected.length === 1 ? '' : 's'} · {recipient || 'recipient'} ·{' '}
                  {project || 'project'} · {branches.find((b) => b.id === branchId)?.name ?? 'no branch'}. On
                  finalisation the template content, employee details and branding are frozen as snapshots
                  and a unique NOC-YYYY-NNNN reference is assigned. The issued NOC stays editable —
                  later edits re-issue the SAME reference. The form then clears so you can create the
                  next NOC straight away.
                  {!knownSite && project.trim() && ' If the project is not an existing site yet, it is registered as a new site under the selected branch with the listed employees as its team — set the team leader later from Sites.'}
                </>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep editing</AlertDialogCancel>
            <AlertDialogAction onClick={() => { void finalise(); }} disabled={saving}>
              {saving ? <Loader2 size={14} className="animate-spin" aria-hidden /> : <BadgeCheck size={14} aria-hidden />}
              {editStatus === 'generated' ? 'Re-issue & finish' : 'Finalise'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
