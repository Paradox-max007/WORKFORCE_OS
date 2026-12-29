-- ============================================================================
-- NOC system update (20261230):
--   1. FOOTER DEFAULT FIX — save_noc_company_asset lost the "the FIRST asset
--      of a kind auto-becomes the company default" rule in the 20261229
--      rewrite. A freshly uploaded footer therefore stored is_default=false,
--      never auto-selected onto the NOC and never reached the preview / PDF
--      (a letterhead uploaded under the OLD function kept its default — the
--      exact asymmetry users saw). The rule is restored AND existing
--      default-less kinds are backfilled, so footers already uploaded become
--      the default right away.
--   2. EDITABLE CLOSING COMPANY NAME — noc_record.closing_company_name: the
--      name printed under the closing ("Thanks & Regard") block. null = the
--      full issuing company name; set it to print an abbreviation instead
--      (e.g. "ASM" for "ASM Contracting LLC"). Carried by save_noc_record /
--      duplicate_noc / noc_record_json.
--
-- This file is a SELF-CONTAINED SUPERSET of 20261229 — run it whether or not
-- that file ever ran. Everything is idempotent.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. noc_company_asset — the asset-type catalogue (idempotent)
-- ---------------------------------------------------------------------------
alter table public.noc_company_asset
  drop constraint if exists noc_company_asset_asset_type_check;

-- convert the legacy separate kinds into the combined stamp, keeping exactly
-- ONE default per company (the ex-seal default wins)
with ranked as (
  select id,
    row_number() over (
      partition by company_id
      order by (asset_type = 'seal') desc,
               is_default desc,
               is_active desc,
               created_at desc
    ) as rn
  from public.noc_company_asset
  where asset_type in ('seal','signature')
)
update public.noc_company_asset a
  set asset_type = 'sign_and_seal',
      asset_name = case
        when a.asset_name ~ '— (Company Seal|Signature)$'
          then regexp_replace(a.asset_name, '— (Company Seal|Signature)$', '— Sign & Seal (legacy)')
        else a.asset_name
      end,
      is_default = (r.rn = 1)
from ranked r
where a.id = r.id;

alter table public.noc_company_asset
  add constraint noc_company_asset_asset_type_check
  check (asset_type in ('letterhead','footer','sign_and_seal'));

-- ---------------------------------------------------------------------------
-- 2. noc_record — footer / sign & seal / closing company columns (idempotent)
-- ---------------------------------------------------------------------------
alter table public.noc_record
  add column if not exists footer_asset_id uuid references public.noc_company_asset(id) on delete set null;
alter table public.noc_record
  add column if not exists sign_and_seal_asset_id uuid references public.noc_company_asset(id) on delete set null;
alter table public.noc_record
  add column if not exists closing_company_name text;

-- carry the legacy stamp choice over (the signature carried the name — when
-- only a seal existed, the seal becomes the combined stamp)
update public.noc_record
  set sign_and_seal_asset_id = coalesce(signature_asset_id, seal_asset_id, sign_and_seal_asset_id)
  where sign_and_seal_asset_id is null;

create index if not exists idx_noc_record_footer on public.noc_record(footer_asset_id);
create index if not exists idx_noc_record_sign_seal on public.noc_record(sign_and_seal_asset_id);

-- ---------------------------------------------------------------------------
-- 3. save_noc_company_asset — new asset kinds + THE RESTORED FIRST-OF-KIND
--    AUTO-DEFAULT (one default per company + kind, always)
-- ---------------------------------------------------------------------------
create or replace function public.save_noc_company_asset(p_payload jsonb)
returns jsonb language plpgsql
security definer set search_path = public
as $$
declare
  v_id uuid := nullif(p_payload->>'id', '')::uuid;
  v_company_id uuid := (p_payload->>'company_id')::uuid;
  v_asset public.noc_company_asset;
  v_asset_type text := p_payload->>'asset_type';
  v_asset_name text := btrim(coalesce(p_payload->>'asset_name', ''));
  v_storage_path text := coalesce(p_payload->>'storage_path', '');
  v_mime_type text := coalesce(p_payload->>'mime_type', 'image/png');
  v_is_default boolean := coalesce((p_payload->>'is_default')::boolean, false);
  v_is_active boolean := coalesce((p_payload->>'is_active')::boolean, true);
begin
  if not public.has_menu_permission('legal_docs') then
    raise exception 'Access denied';
  end if;
  if v_asset_type not in ('letterhead','footer','sign_and_seal') then
    raise exception 'Invalid asset type';
  end if;
  if not exists (select 1 from public.company c where c.id = v_company_id) then
    raise exception 'Company not found';
  end if;
  if v_asset_name = '' then raise exception 'Asset name is required'; end if;
  if v_storage_path = '' then raise exception 'Storage path is required'; end if;

  if v_id is not null then
    update public.noc_company_asset set
      asset_name = v_asset_name,
      is_default = v_is_default,
      is_active = v_is_active
    where id = v_id
    returning * into v_asset;
    if v_asset.id is null then raise exception 'Asset not found'; end if;
  else
    insert into public.noc_company_asset
      (company_id, asset_type, asset_name, storage_path, mime_type, is_default, is_active)
    values
      (v_company_id, v_asset_type, v_asset_name, v_storage_path, v_mime_type, v_is_default, v_is_active)
    returning * into v_asset;
  end if;

  -- one default per company + kind; the FIRST asset of a kind auto-defaults —
  -- without this rule a company's first footer/sign & seal upload stored
  -- is_default=false, never auto-selected onto NOCs and looked "missing"
  if v_is_default or (
    select count(*) = 0 from public.noc_company_asset a
    where a.company_id = v_asset.company_id and a.asset_type = v_asset.asset_type
      and a.is_active and a.id <> v_asset.id
  ) then
    update public.noc_company_asset a set is_default = (a.id = v_asset.id)
    where a.company_id = v_asset.company_id and a.asset_type = v_asset.asset_type;
  end if;

  select * into v_asset from public.noc_company_asset where id = v_asset.id;
  return jsonb_build_object(
    'id', v_asset.id,
    'company_id', v_asset.company_id,
    'company_name', (select c.name from public.company c where c.id = v_asset.company_id),
    'asset_type', v_asset.asset_type,
    'asset_name', v_asset.asset_name,
    'storage_path', v_asset.storage_path,
    'data_url', null,
    'mime_type', v_asset.mime_type,
    'is_default', v_asset.is_default,
    'is_active', v_asset.is_active,
    'created_at', v_asset.created_at
  );
end;
$$;

-- BACKFILL — every (company, kind) holding active assets but NO default gets
-- its oldest active asset as the default. Heals footers / stamps uploaded
-- while the auto-default rule was missing.
update public.noc_company_asset a
  set is_default = true
where a.is_active and not a.is_default
  and a.id = (
    select id from public.noc_company_asset x
    where x.company_id = a.company_id and x.asset_type = a.asset_type and x.is_active
    order by created_at limit 1
  )
  and not exists (
    select 1 from public.noc_company_asset d
    where d.company_id = a.company_id and d.asset_type = a.asset_type
      and d.is_default and d.is_active
  );

-- ---------------------------------------------------------------------------
-- 4. noc_record_json — expose the new columns (legacy keys out)
-- ---------------------------------------------------------------------------
create or replace function public.noc_record_json(r public.noc_record)
returns jsonb language sql stable
security definer set search_path = public
as $$
  select jsonb_build_object(
    'id', r.id,
    'noc_reference', r.noc_reference,
    'status', r.status,
    'issuing_company_id', r.issuing_company_id,
    'issuing_company_name', (select c.name from public.company c where c.id = r.issuing_company_id),
    'template_id', r.template_id,
    'template_version_id', r.template_version_id,
    'template_name', r.template_name_snapshot,
    'template_version', r.template_version_number,
    'recipient_company', r.recipient_company,
    'recipient_po_box', r.recipient_po_box,
    'recipient_location', r.recipient_location,
    'project_name', r.project_name,
    'branch_id', r.branch_id,
    'branch_name', (select b.name from public.branch b where b.id = r.branch_id),
    'created_site_id', r.created_site_id,
    'created_site_name', (select s.name from public.site s where s.id = r.created_site_id),
    'noc_date', to_char(r.noc_date, 'YYYY-MM-DD'),
    'subject', r.subject,
    'body_content', r.body_content,
    'closing_content', r.closing_content,
    'closing_company_name', r.closing_company_name,
    'letterhead_asset_id', r.letterhead_asset_id,
    'footer_asset_id', r.footer_asset_id,
    'sign_and_seal_asset_id', r.sign_and_seal_asset_id,
    'signature_name', r.signature_name,
    'signature_phone', r.signature_phone,
    'signature_email', r.signature_email,
    'layout_config', r.layout_config,
    'employees', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'id', ne.id,
        'noc_id', ne.noc_id,
        'employee_id', ne.employee_id,
        'serial_number', ne.serial_number,
        'employee_name', ne.employee_name_snapshot,
        'trade', ne.trade_snapshot,
        'company', ne.company_snapshot,
        'nationality', ne.nationality_snapshot,
        'passport_number', ne.passport_snapshot,
        'company_override', ne.company_override
      ) order by ne.serial_number), '[]'::jsonb)
      from public.noc_employee ne where ne.noc_id = r.id
    ),
    'created_by_name', (select coalesce(name, email) from public.profiles where id = r.created_by),
    'finalised_at', r.finalised_at,
    'created_at', r.created_at,
    'updated_at', r.updated_at
  );
$$;

-- ---------------------------------------------------------------------------
-- 5. save_noc_record — footer / sign-and-seal / closing company columns +
--    EDIT AFTER FINALISE (drafts as before; a finalised record keeps its
--    reference, finalisation date and auto-registered site; archived locks)
-- ---------------------------------------------------------------------------
create or replace function public.save_noc_record(p_payload jsonb)
returns jsonb language plpgsql
security definer set search_path = public
as $$
declare
  v_id uuid := nullif(p_payload->>'id', '')::uuid;
  v_company_id uuid := (p_payload->>'issuing_company_id')::uuid;
  v_template_id uuid := nullif(p_payload->>'template_id', '')::uuid;
  v_branch_id uuid := nullif(p_payload->>'branch_id', '')::uuid;
  v_status text;
  v_rec public.noc_record;
  v_tpl public.noc_template;
  v_emp jsonb;
  v_emp_row record;
  v_serial integer;
begin
  if not public.has_menu_permission('legal_docs') then
    raise exception 'Access denied';
  end if;
  if not exists (select 1 from public.company c where c.id = v_company_id) then
    raise exception 'Issuing company not found';
  end if;
  if coalesce(btrim(p_payload->>'recipient_company'), '') = '' then
    raise exception 'Recipient company is required';
  end if;
  if coalesce(btrim(p_payload->>'project_name'), '') = '' then
    raise exception 'Project name is required';
  end if;
  if (p_payload->>'noc_date') is null or (p_payload->>'noc_date') = '' then
    raise exception 'A valid NOC date is required';
  end if;
  if jsonb_array_length(coalesce(p_payload->'employees', '[]'::jsonb)) = 0 then
    raise exception 'Select at least one employee';
  end if;
  if v_branch_id is not null and not exists (select 1 from public.branch b where b.id = v_branch_id) then
    raise exception 'Branch not found';
  end if;
  -- an issued document never goes half-filled: finalised records validate at
  -- finalisation strictness (subject, declaration, branch — the same rules
  -- finalise_noc enforces)
  if v_id is not null then
    select status into v_status from public.noc_record where id = v_id;
    if v_status is null then raise exception 'NOC record not found'; end if;
    if v_status = 'archived' then
      raise exception 'This NOC is archived — restore it before editing';
    end if;
    if v_status = 'generated' then
      if coalesce(btrim(p_payload->>'subject'), '') = '' then raise exception 'Subject is required'; end if;
      if coalesce(btrim(p_payload->>'body_content'), '') = '' then raise exception 'The declaration paragraph is required'; end if;
      if v_branch_id is null then
        raise exception 'Select the branch this NOC is prepared for';
      end if;
    end if;
  end if;

  select * into v_tpl from public.noc_template where id = v_template_id;

  if v_id is not null then
    select * into v_rec from public.noc_record where id = v_id;

    update public.noc_record set
      issuing_company_id = v_company_id,
      template_id = v_tpl.id,
      template_version_id = (select tv.id from public.noc_template_version tv
                             where tv.template_id = v_tpl.id and tv.version_number = v_tpl.version),
      template_name_snapshot = coalesce(v_tpl.name, 'Custom NOC'),
      template_version_number = v_tpl.version,
      recipient_company = btrim(p_payload->>'recipient_company'),
      recipient_po_box = nullif(btrim(coalesce(p_payload->>'recipient_po_box', '')), ''),
      recipient_location = nullif(btrim(coalesce(p_payload->>'recipient_location', '')), ''),
      project_name = btrim(p_payload->>'project_name'),
      branch_id = v_branch_id,
      noc_date = (p_payload->>'noc_date')::date,
      subject = btrim(coalesce(p_payload->>'subject', '')),
      body_content = btrim(coalesce(p_payload->>'body_content', '')),
      closing_content = coalesce(nullif(btrim(coalesce(p_payload->>'closing_content', '')), ''), 'Thanks & Regards'),
      closing_company_name = nullif(btrim(coalesce(p_payload->>'closing_company_name', '')), ''),
      letterhead_asset_id = nullif(p_payload->>'letterhead_asset_id', '')::uuid,
      footer_asset_id = nullif(p_payload->>'footer_asset_id', '')::uuid,
      sign_and_seal_asset_id = nullif(p_payload->>'sign_and_seal_asset_id', '')::uuid,
      signature_name = nullif(btrim(coalesce(p_payload->>'signature_name', '')), ''),
      signature_phone = nullif(btrim(coalesce(p_payload->>'signature_phone', '')), ''),
      signature_email = nullif(btrim(coalesce(p_payload->>'signature_email', '')), ''),
      layout_config = coalesce(p_payload->'layout_config',
                               coalesce(v_tpl.layout_config, layout_config)),
      updated_at = now()
    where id = v_id
    returning * into v_rec;
  else
    insert into public.noc_record
      (status, issuing_company_id, template_id, template_version_id,
       template_name_snapshot, template_version_number,
       recipient_company, recipient_po_box, recipient_location, project_name, branch_id,
       noc_date, subject, body_content, closing_content, closing_company_name,
       letterhead_asset_id, footer_asset_id, sign_and_seal_asset_id,
       signature_name, signature_phone, signature_email, layout_config, created_by)
    values
      ('draft', v_company_id, v_tpl.id,
       (select tv.id from public.noc_template_version tv
        where tv.template_id = v_tpl.id and tv.version_number = v_tpl.version),
       coalesce(v_tpl.name, 'Custom NOC'), v_tpl.version,
       btrim(p_payload->>'recipient_company'),
       nullif(btrim(coalesce(p_payload->>'recipient_po_box', '')), ''),
       nullif(btrim(coalesce(p_payload->>'recipient_location', '')), ''),
       btrim(p_payload->>'project_name'),
       v_branch_id,
       (p_payload->>'noc_date')::date,
       btrim(coalesce(p_payload->>'subject', '')),
       btrim(coalesce(p_payload->>'body_content', '')),
       coalesce(nullif(btrim(coalesce(p_payload->>'closing_content', '')), ''), 'Thanks & Regards'),
       nullif(btrim(coalesce(p_payload->>'closing_company_name', '')), ''),
       nullif(p_payload->>'letterhead_asset_id', '')::uuid,
       nullif(p_payload->>'footer_asset_id', '')::uuid,
       nullif(p_payload->>'sign_and_seal_asset_id', '')::uuid,
       nullif(btrim(coalesce(p_payload->>'signature_name', '')), ''),
       nullif(btrim(coalesce(p_payload->>'signature_phone', '')), ''),
       nullif(btrim(coalesce(p_payload->>'signature_email', '')), ''),
       coalesce(p_payload->'layout_config',
                coalesce(v_tpl.layout_config, '{"letterhead_reserve_mm":42,"footer_reserve_mm":20}'::jsonb)),
       auth.uid())
    returning * into v_rec;
  end if;

  -- rebuild the employee snapshot rows (draft: refreshed on every save;
  -- finalised edits refresh them too — the site team itself only moves at
  -- finalisation, editing never re-registers sites or moves employees)
  delete from public.noc_employee where noc_id = v_rec.id;
  v_serial := 0;
  for v_emp in select * from jsonb_array_elements(p_payload->'employees')
  loop
    v_serial := v_serial + 1;
    select e.full_name as employee_name,
           coalesce(t.name, e.position) as trade,
           coalesce(nullif(btrim(coalesce(v_emp->>'company_override', '')), ''), e.company_name) as company,
           e.nationality, e.passport_number,
           nullif(btrim(coalesce(v_emp->>'company_override', '')), '') as override
    into v_emp_row
    from public.employee e
    left join public.trades t on t.id = e.trade_id
    where e.id = (v_emp->>'employee_id')::uuid;

    if v_emp_row.employee_name is null then
      raise exception 'A selected employee no longer exists on the roster';
    end if;

    insert into public.noc_employee
      (noc_id, employee_id, serial_number, employee_name_snapshot, trade_snapshot,
       company_snapshot, company_override, nationality_snapshot, passport_snapshot)
    values
      (v_rec.id, (v_emp->>'employee_id')::uuid, v_serial, v_emp_row.employee_name,
       v_emp_row.trade, v_emp_row.company, v_emp_row.override,
       v_emp_row.nationality, v_emp_row.passport_number);
  end loop;

  -- a finalised edit re-creates the generated-document metadata so the file
  -- names follow the (possibly renamed) recipient, exactly like finalisation
  if v_rec.status = 'generated' then
    delete from public.noc_document where noc_id = v_rec.id;
    insert into public.noc_document (noc_id, document_type, file_name, storage_path)
    values
      (v_rec.id, 'with_letterhead',
       v_rec.noc_reference || '-' || replace(v_rec.recipient_company, ' ', '-') || '-WITH-LETTERHEAD.PDF',
       'generated/' || v_rec.id::text || '/with-letterhead.pdf'),
      (v_rec.id, 'without_letterhead',
       v_rec.noc_reference || '-' || replace(v_rec.recipient_company, ' ', '-') || '-WITHOUT-LETTERHEAD.PDF',
       'generated/' || v_rec.id::text || '/without-letterhead.pdf');
  end if;

  return public.noc_record_json(v_rec);
end;
$$;

-- ---------------------------------------------------------------------------
-- 6. duplicate_noc — carry the footer, sign & seal and closing company name
-- ---------------------------------------------------------------------------
create or replace function public.duplicate_noc(p_id uuid)
returns jsonb language plpgsql
security definer set search_path = public
as $$
declare
  v_src public.noc_record;
  v_new_id uuid;
begin
  if not public.has_menu_permission('legal_docs') then
    raise exception 'Access denied';
  end if;
  select * into v_src from public.noc_record where id = p_id;
  if v_src.id is null then raise exception 'NOC record not found'; end if;

  insert into public.noc_record
    (status, issuing_company_id, template_id, template_version_id,
     template_name_snapshot, template_version_number,
     recipient_company, recipient_po_box, recipient_location, project_name, branch_id,
     noc_date, subject, body_content, closing_content, closing_company_name,
     letterhead_asset_id, footer_asset_id, sign_and_seal_asset_id,
     signature_name, signature_phone, signature_email, layout_config, created_by)
  values
    ('draft', v_src.issuing_company_id, v_src.template_id, v_src.template_version_id,
     v_src.template_name_snapshot, v_src.template_version_number,
     v_src.recipient_company, v_src.recipient_po_box, v_src.recipient_location, v_src.project_name,
     v_src.branch_id,
     v_src.noc_date, v_src.subject, v_src.body_content, v_src.closing_content, v_src.closing_company_name,
     v_src.letterhead_asset_id, v_src.footer_asset_id, v_src.sign_and_seal_asset_id,
     v_src.signature_name, v_src.signature_phone, v_src.signature_email,
     v_src.layout_config, auth.uid())
  returning id into v_new_id;

  insert into public.noc_employee
    (noc_id, employee_id, serial_number, employee_name_snapshot, trade_snapshot,
     company_snapshot, company_override, nationality_snapshot, passport_snapshot)
  select v_new_id, employee_id, serial_number, employee_name_snapshot, trade_snapshot,
         company_snapshot, company_override, nationality_snapshot, passport_snapshot
  from public.noc_employee where noc_id = p_id;

  return public.noc_record_json((select r from public.noc_record r where r.id = v_new_id));
end;
$$;
