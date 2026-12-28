-- ============================================================================
-- 20261224 — AUTOMATED NOC PREPARATION SYSTEM (PRD)
-- ----------------------------------------------------------------------------
-- No Objection Certificates inside the existing Legal / Documentation menu:
--   • public.noc_template         — master templates (versioned, editable)
--   • public.noc_template_version — frozen historical versions (old NOCs
--                                   keep the version they were issued from)
--   • public.noc_company_asset    — per-company letterheads / seals /
--                                   signatures (storage paths in noc-assets)
--   • public.noc_record           — draft & finalised NOCs (snapshots)
--   • public.noc_employee         — per-NOC employee snapshot rows
--   • public.noc_document         — generated PDF metadata (both modes)
--
-- Access: has_menu_permission('legal_docs') — same controlled menu as the
-- ICP tracker. RLS allows staff reads; every write goes through the
-- security-definer RPCs below (mirrored by the demo engine in
-- src/lib/data/demo-api.ts). Reference numbering NOC-YYYY-NNNN is assigned
-- transactionally inside finalise_noc under an advisory lock.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. Tables
-- ---------------------------------------------------------------------------
create table if not exists public.noc_template (
  id              uuid primary key default gen_random_uuid(),
  name            text not null,
  description     text,
  company_id      uuid references public.company(id) on delete set null, -- null = every company
  subject         text not null default 'NO OBJECTION CERTIFICATE',
  body_content    text not null,
  closing_content text not null default 'Thanks & Regards',
  layout_config   jsonb not null default '{"letterhead_reserve_mm":42,"footer_reserve_mm":20}'::jsonb,
  is_active       boolean not null default true,
  version         integer not null default 1,
  created_by      uuid references public.profiles(id) on delete set null,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);
create index if not exists idx_noc_template_company on public.noc_template(company_id);

create table if not exists public.noc_template_version (
  id             uuid primary key default gen_random_uuid(),
  template_id    uuid not null references public.noc_template(id) on delete cascade,
  version_number integer not null,
  template_name  text not null,
  subject        text not null,
  body_content   text not null,
  closing_content text not null,
  layout_config  jsonb not null,
  created_by     uuid references public.profiles(id) on delete set null,
  created_at     timestamptz not null default now(),
  unique (template_id, version_number)
);
create index if not exists idx_noc_template_version_template on public.noc_template_version(template_id);

create table if not exists public.noc_company_asset (
  id           uuid primary key default gen_random_uuid(),
  company_id   uuid not null references public.company(id) on delete cascade,
  asset_type   text not null check (asset_type in ('letterhead','seal','signature')),
  asset_name   text not null,
  storage_path text not null default '',   -- path inside the noc-assets bucket
  mime_type    text not null default 'image/png',
  is_default   boolean not null default false,
  is_active    boolean not null default true,
  created_at   timestamptz not null default now()
);
create index if not exists idx_noc_asset_company on public.noc_company_asset(company_id);
create index if not exists idx_noc_asset_company_type on public.noc_company_asset(company_id, asset_type);

create table if not exists public.noc_record (
  id                       uuid primary key default gen_random_uuid(),
  noc_reference            text unique,                    -- assigned at finalisation
  status                   text not null default 'draft' check (status in ('draft','generated','archived')),
  issuing_company_id       uuid not null references public.company(id) on delete restrict,
  template_id              uuid references public.noc_template(id) on delete set null,
  template_version_id      uuid references public.noc_template_version(id) on delete set null,
  template_name_snapshot   text not null default 'Custom NOC',
  template_version_number  integer,
  recipient_company        text not null default '',
  recipient_po_box         text,
  recipient_location       text,
  project_name             text not null default '',
  noc_date                 date not null default current_date,
  subject                  text not null default '',
  body_content             text not null default '',
  closing_content          text not null default 'Thanks & Regards',
  letterhead_asset_id      uuid references public.noc_company_asset(id) on delete set null,
  seal_asset_id            uuid references public.noc_company_asset(id) on delete set null,
  signature_asset_id       uuid references public.noc_company_asset(id) on delete set null,
  signature_name           text,
  signature_phone          text,
  signature_email          text,
  layout_config            jsonb not null default '{"letterhead_reserve_mm":42,"footer_reserve_mm":20}'::jsonb,
  created_by               uuid references public.profiles(id) on delete set null,
  finalised_at             timestamptz,
  created_at               timestamptz not null default now(),
  updated_at               timestamptz not null default now()
);
create index if not exists idx_noc_record_company on public.noc_record(issuing_company_id);
create index if not exists idx_noc_record_status on public.noc_record(status);
create index if not exists idx_noc_record_reference on public.noc_record(noc_reference);

create table if not exists public.noc_employee (
  id                   uuid primary key default gen_random_uuid(),
  noc_id               uuid not null references public.noc_record(id) on delete cascade,
  employee_id          uuid references public.employee(id) on delete set null,
  serial_number        integer not null,
  employee_name_snapshot text not null,
  trade_snapshot       text,
  company_snapshot     text,
  company_override     text,          -- the per-NOC override (null = live company)
  nationality_snapshot text,
  passport_snapshot    text,
  created_at           timestamptz not null default now()
);
create index if not exists idx_noc_employee_noc on public.noc_employee(noc_id);
create index if not exists idx_noc_employee_employee on public.noc_employee(employee_id);

create table if not exists public.noc_document (
  id            uuid primary key default gen_random_uuid(),
  noc_id        uuid not null references public.noc_record(id) on delete cascade,
  document_type text not null check (document_type in ('with_letterhead','without_letterhead')),
  storage_path  text,
  file_name     text not null,
  file_size     bigint,
  created_at    timestamptz not null default now()
);
create index if not exists idx_noc_document_noc on public.noc_document(noc_id);

-- ---------------------------------------------------------------------------
-- 2. RLS — staff reads; writes only through the security-definer RPCs
-- ---------------------------------------------------------------------------
alter table public.noc_template         enable row level security;
alter table public.noc_template_version enable row level security;
alter table public.noc_company_asset    enable row level security;
alter table public.noc_record           enable row level security;
alter table public.noc_employee         enable row level security;
alter table public.noc_document         enable row level security;

drop policy if exists noc_template_select on public.noc_template;
create policy noc_template_select on public.noc_template
  for select using (public.is_staff());
drop policy if exists noc_template_version_select on public.noc_template_version;
create policy noc_template_version_select on public.noc_template_version
  for select using (public.is_staff());
drop policy if exists noc_company_asset_select on public.noc_company_asset;
create policy noc_company_asset_select on public.noc_company_asset
  for select using (public.is_staff());
drop policy if exists noc_record_select on public.noc_record;
create policy noc_record_select on public.noc_record
  for select using (public.is_staff());
drop policy if exists noc_employee_select on public.noc_employee;
create policy noc_employee_select on public.noc_employee
  for select using (public.is_staff());
drop policy if exists noc_document_select on public.noc_document;
create policy noc_document_select on public.noc_document
  for select using (public.is_staff());

do $$ begin
  alter publication supabase_realtime add table public.noc_template;
  alter publication supabase_realtime add table public.noc_template_version;
  alter publication supabase_realtime add table public.noc_company_asset;
  alter publication supabase_realtime add table public.noc_record;
  alter publication supabase_realtime add table public.noc_document;
exception when duplicate_object then null; end $$;

-- ---------------------------------------------------------------------------
-- 3. Storage bucket — private noc-assets (letterheads / seals / signatures)
--    companies/{company_id}/{letterheads|seals|signatures}/<uuid>.<ext>
--    generated/{noc_id}/{with|without}-letterhead.pdf
-- ---------------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit)
values ('noc-assets', 'noc-assets', false, 10485760)
on conflict (id) do update
  set public = false,
      file_size_limit = 10485760;

drop policy if exists "noc assets: admins select" on storage.objects;
drop policy if exists "noc assets: admins insert" on storage.objects;
drop policy if exists "noc assets: admins update" on storage.objects;
drop policy if exists "noc assets: admins delete" on storage.objects;

create policy "noc assets: admins select"
  on storage.objects for select to authenticated
  using (
    bucket_id = 'noc-assets'
    and exists (select 1 from public.profiles p
                where p.id = auth.uid() and p.role in ('admin','super_admin'))
  );
create policy "noc assets: admins insert"
  on storage.objects for insert to authenticated
  with check (
    bucket_id = 'noc-assets'
    and exists (select 1 from public.profiles p
                where p.id = auth.uid() and p.role in ('admin','super_admin'))
  );
create policy "noc assets: admins update"
  on storage.objects for update to authenticated
  using (
    bucket_id = 'noc-assets'
    and exists (select 1 from public.profiles p
                where p.id = auth.uid() and p.role in ('admin','super_admin'))
  );
create policy "noc assets: admins delete"
  on storage.objects for delete to authenticated
  using (
    bucket_id = 'noc-assets'
    and exists (select 1 from public.profiles p
                where p.id = auth.uid() and p.role in ('admin','super_admin'))
  );

-- ---------------------------------------------------------------------------
-- 4. Shared JSON builders (camelCase keys matching the frontend types)
-- ---------------------------------------------------------------------------
create or replace function public.noc_template_json(t public.noc_template)
returns jsonb language sql stable
security definer set search_path = public
as $$
  select jsonb_build_object(
    'id', t.id,
    'name', t.name,
    'description', t.description,
    'company_id', t.company_id,
    'company_name', (select c.name from public.company c where c.id = t.company_id),
    'subject', t.subject,
    'body_content', t.body_content,
    'closing_content', t.closing_content,
    'layout_config', t.layout_config,
    'is_active', t.is_active,
    'version', t.version,
    'created_by_name', (select coalesce(name, email) from public.profiles where id = t.created_by),
    'created_at', t.created_at,
    'updated_at', t.updated_at
  );
$$;

create or replace function public.noc_template_version_json(v public.noc_template_version)
returns jsonb language sql stable
security definer set search_path = public
as $$
  select jsonb_build_object(
    'id', v.id,
    'template_id', v.template_id,
    'template_name', v.template_name,
    'version_number', v.version_number,
    'subject', v.subject,
    'body_content', v.body_content,
    'closing_content', v.closing_content,
    'layout_config', v.layout_config,
    'created_by_name', (select coalesce(name, email) from public.profiles where id = v.created_by),
    'created_at', v.created_at
  );
$$;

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
    'noc_date', to_char(r.noc_date, 'YYYY-MM-DD'),
    'subject', r.subject,
    'body_content', r.body_content,
    'closing_content', r.closing_content,
    'letterhead_asset_id', r.letterhead_asset_id,
    'seal_asset_id', r.seal_asset_id,
    'signature_asset_id', r.signature_asset_id,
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
-- 5. Employee directory search for the NOC builder (PRD §5 step 4)
--    name / code / passport / nationality / trade / company — active roster
-- ---------------------------------------------------------------------------
create or replace function public.search_noc_employees(p_query text default '')
returns jsonb language sql stable
security definer set search_path = public
as $$
  select coalesce(jsonb_agg(payload order by payload->>'full_name'), '[]'::jsonb)
  from (
    select jsonb_build_object(
        'id', e.id,
        'full_name', e.full_name,
        'employee_code', e.employee_code,
        'trade', coalesce(t.name, e.position),
        'nationality', e.nationality,
        'company_name', e.company_name,
        'passport_number', e.passport_number
      ) as payload
    from public.employee e
    left join public.trades t on t.id = e.trade_id
    where e.status = 'active'
      and (coalesce(p_query, '') = ''
           or e.full_name ilike '%' || p_query || '%'
           or e.employee_code ilike '%' || p_query || '%'
           or coalesce(e.passport_number, '') ilike '%' || p_query || '%'
           or coalesce(e.nationality, '') ilike '%' || p_query || '%'
           or coalesce(t.name, e.position, '') ilike '%' || p_query || '%'
           or coalesce(e.company_name, '') ilike '%' || p_query || '%')
    order by e.full_name
    limit 50
  ) hits;
$$;

-- ---------------------------------------------------------------------------
-- 6. Templates
-- ---------------------------------------------------------------------------
create or replace function public.list_noc_templates()
returns jsonb language sql stable
security definer set search_path = public
as $$
  select coalesce(jsonb_agg(public.noc_template_json(t) order by t.name), '[]'::jsonb)
  from public.noc_template t
  where public.has_menu_permission('legal_docs');
$$;

create or replace function public.save_noc_template(p_payload jsonb)
returns jsonb language plpgsql
security definer set search_path = public
as $$
declare
  v_id uuid := nullif(p_payload->>'id', '')::uuid;
  v_company_id uuid := nullif(p_payload->>'company_id', '')::uuid;
  v_name text := btrim(coalesce(p_payload->>'name', ''));
  v_subject text := btrim(coalesce(p_payload->>'subject', ''));
  v_body text := btrim(coalesce(p_payload->>'body_content', ''));
  v_closing text := coalesce(nullif(btrim(p_payload->>'closing_content'), ''), 'Thanks & Regards');
  v_description text := nullif(btrim(coalesce(p_payload->>'description', '')), '');
  v_layout jsonb := coalesce(p_payload->'layout_config', '{"letterhead_reserve_mm":42,"footer_reserve_mm":20}'::jsonb);
  v_is_active boolean := coalesce((p_payload->>'is_active')::boolean, true);
  v_tpl public.noc_template;
begin
  if not public.has_menu_permission('legal_docs') then
    raise exception 'Access denied';
  end if;
  if v_name is null or v_name = '' then raise exception 'Template name is required'; end if;
  if v_subject is null or v_subject = '' then raise exception 'Subject is required'; end if;
  if v_body is null or v_body = '' then raise exception 'Body content is required'; end if;
  if v_company_id is not null and not exists (select 1 from public.company c where c.id = v_company_id) then
    raise exception 'Issuing company not found';
  end if;

  if v_id is not null then
    select * into v_tpl from public.noc_template where id = v_id;
    if v_tpl.id is null then raise exception 'Template not found'; end if;

    update public.noc_template set
      name = v_name,
      description = v_description,
      company_id = v_company_id,
      subject = v_subject,
      body_content = v_body,
      closing_content = v_closing,
      layout_config = v_layout,
      is_active = v_is_active,
      version = v_tpl.version + 1,       -- every save bumps the version
      updated_at = now()
    where id = v_id
    returning * into v_tpl;

    insert into public.noc_template_version
      (template_id, version_number, template_name, subject, body_content,
       closing_content, layout_config, created_by)
    values
      (v_tpl.id, v_tpl.version, v_tpl.name, v_tpl.subject, v_tpl.body_content,
       v_tpl.closing_content, v_tpl.layout_config, auth.uid());
  else
    insert into public.noc_template
      (name, description, company_id, subject, body_content, closing_content,
       layout_config, is_active, version, created_by)
    values
      (v_name, v_description, v_company_id, v_subject, v_body, v_closing,
       v_layout, v_is_active, 1, auth.uid())
    returning * into v_tpl;

    insert into public.noc_template_version
      (template_id, version_number, template_name, subject, body_content,
       closing_content, layout_config, created_by)
    values
      (v_tpl.id, 1, v_tpl.name, v_tpl.subject, v_tpl.body_content,
       v_tpl.closing_content, v_tpl.layout_config, auth.uid());
  end if;

  return public.noc_template_json(v_tpl);
end;
$$;

create or replace function public.list_noc_template_versions(p_template_id uuid)
returns jsonb language sql stable
security definer set search_path = public
as $$
  select coalesce(jsonb_agg(public.noc_template_version_json(v) order by v.version_number desc), '[]'::jsonb)
  from public.noc_template_version v
  where v.template_id = p_template_id
    and public.has_menu_permission('legal_docs');
$$;

-- ---------------------------------------------------------------------------
-- 7. Company branding assets
-- ---------------------------------------------------------------------------
create or replace function public.list_noc_company_assets(p_company_id uuid)
returns jsonb language sql stable
security definer set search_path = public
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
      'id', a.id,
      'company_id', a.company_id,
      'company_name', (select c.name from public.company c where c.id = a.company_id),
      'asset_type', a.asset_type,
      'asset_name', a.asset_name,
      'storage_path', a.storage_path,
      'data_url', null,            -- signed URLs are resolved client-side
      'mime_type', a.mime_type,
      'is_default', a.is_default,
      'is_active', a.is_active,
      'created_at', a.created_at
    ) order by a.asset_type, a.asset_name), '[]'::jsonb)
  from public.noc_company_asset a
  where a.company_id = p_company_id
    and public.has_menu_permission('legal_docs');
$$;

create or replace function public.save_noc_company_asset(p_payload jsonb)
returns jsonb language plpgsql
security definer set search_path = public
as $$
declare
  v_id uuid := nullif(p_payload->>'id', '')::uuid;
  v_company_id uuid := (p_payload->>'company_id')::uuid;
  v_asset_type text := p_payload->>'asset_type';
  v_asset_name text := btrim(coalesce(p_payload->>'asset_name', ''));
  v_storage_path text := coalesce(p_payload->>'storage_path', '');
  v_mime_type text := coalesce(p_payload->>'mime_type', 'image/png');
  v_is_default boolean := coalesce((p_payload->>'is_default')::boolean, false);
  v_is_active boolean := coalesce((p_payload->>'is_active')::boolean, true);
  v_asset public.noc_company_asset;
begin
  if not public.has_menu_permission('legal_docs') then
    raise exception 'Access denied';
  end if;
  if v_asset_name is null or v_asset_name = '' then raise exception 'Asset name is required'; end if;
  if v_asset_type not in ('letterhead','seal','signature') then raise exception 'Invalid asset type'; end if;
  if not exists (select 1 from public.company c where c.id = v_company_id) then
    raise exception 'Company not found';
  end if;

  if v_id is not null then
    select * into v_asset from public.noc_company_asset where id = v_id;
    if v_asset.id is null then raise exception 'Asset not found'; end if;

    update public.noc_company_asset set
      asset_name = v_asset_name,
      storage_path = case when v_storage_path <> '' then v_storage_path else storage_path end,
      mime_type = v_mime_type,
      is_active = v_is_active
    where id = v_id
    returning * into v_asset;
  else
    insert into public.noc_company_asset
      (company_id, asset_type, asset_name, storage_path, mime_type, is_default, is_active)
    values
      (v_company_id, v_asset_type, v_asset_name, v_storage_path, v_mime_type, v_is_default, v_is_active)
    returning * into v_asset;
  end if;

  -- one default per company + kind (the first asset of a kind auto-defaults)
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
    'id', v_asset.id, 'company_id', v_asset.company_id,
    'company_name', (select c.name from public.company c where c.id = v_asset.company_id),
    'asset_type', v_asset.asset_type, 'asset_name', v_asset.asset_name,
    'storage_path', v_asset.storage_path, 'data_url', null,
    'mime_type', v_asset.mime_type, 'is_default', v_asset.is_default,
    'is_active', v_asset.is_active, 'created_at', v_asset.created_at);
end;
$$;

-- deactivate (archive) an asset — never a hard delete, issued NOCs may
-- still reference it
create or replace function public.delete_noc_company_asset(p_id uuid)
returns void language plpgsql
security definer set search_path = public
as $$
declare
  v_asset public.noc_company_asset;
begin
  if not public.has_menu_permission('legal_docs') then
    raise exception 'Access denied';
  end if;
  select * into v_asset from public.noc_company_asset where id = p_id;
  if v_asset.id is null then raise exception 'Asset not found'; end if;

  update public.noc_company_asset set is_active = false, is_default = false where id = p_id;

  -- promote the next active sibling so the company always has a default
  update public.noc_company_asset a set is_default = true
  where a.id = (
    select id from public.noc_company_asset
    where company_id = v_asset.company_id and asset_type = v_asset.asset_type
      and is_active and id <> p_id
    order by created_at limit 1
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- 8. NOC records — list / get
-- ---------------------------------------------------------------------------
create or replace function public.list_noc_records()
returns jsonb language sql stable
security definer set search_path = public
as $$
  select coalesce(jsonb_agg(public.noc_record_json(r)
    order by coalesce(r.finalised_at, r.created_at) desc), '[]'::jsonb)
  from public.noc_record r
  where public.has_menu_permission('legal_docs');
$$;

create or replace function public.get_noc_record(p_id uuid)
returns jsonb language plpgsql stable
security definer set search_path = public
as $$
declare
  v_rec public.noc_record;
begin
  select * into v_rec from public.noc_record where id = p_id;
  if v_rec.id is null or not public.has_menu_permission('legal_docs') then
    raise exception 'NOC record not found';
  end if;
  return public.noc_record_json(v_rec);
end;
$$;

-- ---------------------------------------------------------------------------
-- 9. save_noc_record — create / update a DRAFT (finalised NOCs are immutable)
--    Employee snapshot rows resolve the live directory data; the per-employee
--    company override wins over the profile's company (PRD §5).
-- ---------------------------------------------------------------------------
create or replace function public.save_noc_record(p_payload jsonb)
returns jsonb language plpgsql
security definer set search_path = public
as $$
declare
  v_id uuid := nullif(p_payload->>'id', '')::uuid;
  v_company_id uuid := (p_payload->>'issuing_company_id')::uuid;
  v_template_id uuid := nullif(p_payload->>'template_id', '')::uuid;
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

  select * into v_tpl from public.noc_template where id = v_template_id;

  if v_id is not null then
    select * into v_rec from public.noc_record where id = v_id;
    if v_rec.id is null then raise exception 'NOC record not found'; end if;
    if v_rec.status <> 'draft' then
      raise exception 'A finalised NOC is immutable — duplicate it to issue a corrected copy';
    end if;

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
      noc_date = (p_payload->>'noc_date')::date,
      subject = btrim(coalesce(p_payload->>'subject', '')),
      body_content = btrim(coalesce(p_payload->>'body_content', '')),
      closing_content = coalesce(nullif(btrim(coalesce(p_payload->>'closing_content', '')), ''), 'Thanks & Regards'),
      letterhead_asset_id = nullif(p_payload->>'letterhead_asset_id', '')::uuid,
      seal_asset_id = nullif(p_payload->>'seal_asset_id', '')::uuid,
      signature_asset_id = nullif(p_payload->>'signature_asset_id', '')::uuid,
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
       recipient_company, recipient_po_box, recipient_location, project_name,
       noc_date, subject, body_content, closing_content,
       letterhead_asset_id, seal_asset_id, signature_asset_id,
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
       (p_payload->>'noc_date')::date,
       btrim(coalesce(p_payload->>'subject', '')),
       btrim(coalesce(p_payload->>'body_content', '')),
       coalesce(nullif(btrim(coalesce(p_payload->>'closing_content', '')), ''), 'Thanks & Regards'),
       nullif(p_payload->>'letterhead_asset_id', '')::uuid,
       nullif(p_payload->>'seal_asset_id', '')::uuid,
       nullif(p_payload->>'signature_asset_id', '')::uuid,
       nullif(btrim(coalesce(p_payload->>'signature_name', '')), ''),
       nullif(btrim(coalesce(p_payload->>'signature_phone', '')), ''),
       nullif(btrim(coalesce(p_payload->>'signature_email', '')), ''),
       coalesce(p_payload->'layout_config',
                coalesce(v_tpl.layout_config, '{"letterhead_reserve_mm":42,"footer_reserve_mm":20}'::jsonb)),
       auth.uid())
    returning * into v_rec;
  end if;

  -- rebuild the employee snapshot rows (draft: refreshed on every save;
  -- finalise_noc freezes whatever is stored)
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

  return public.noc_record_json(v_rec);
end;
$$;

-- ---------------------------------------------------------------------------
-- 10. finalise_noc — freeze, assign NOC-YYYY-NNNN (transactional), record
--     the two generated-document rows. Optional payload applies a last edit
--     before the freeze (same shape as save_noc_record).
-- ---------------------------------------------------------------------------
create or replace function public.finalise_noc(p_id uuid, p_payload jsonb default null)
returns jsonb language plpgsql
security definer set search_path = public
as $$
declare
  v_rec public.noc_record;
  v_year integer;
  v_max integer;
  v_reference text;
begin
  if not public.has_menu_permission('legal_docs') then
    raise exception 'Access denied';
  end if;

  select * into v_rec from public.noc_record where id = p_id;
  if v_rec.id is null then raise exception 'NOC record not found'; end if;
  if v_rec.status <> 'draft' then raise exception 'This NOC is already finalised'; end if;

  -- optional last edit (reuses the draft writer's validation + snapshots)
  if p_payload is not null then
    perform public.save_noc_record(p_payload || jsonb_build_object('id', p_id));
    select * into v_rec from public.noc_record where id = p_id;
  end if;

  -- finalisation validation (everything must be filled)
  if coalesce(v_rec.subject, '') = '' then raise exception 'Subject is required'; end if;
  if coalesce(v_rec.body_content, '') = '' then raise exception 'The declaration paragraph is required'; end if;
  if not exists (select 1 from public.noc_employee ne where ne.noc_id = p_id) then
    raise exception 'Select at least one employee';
  end if;

  -- transactional reference numbering (concurrent finalisations serialize)
  v_year := extract(year from v_rec.noc_date)::integer;
  perform pg_advisory_xact_lock(hashtext('noc_reference_' || v_year::text));
  select max(nullif(regexp_replace(noc_reference, '^\D+\d{4}-(\d+)$', '\1'), '')::integer)
    into v_max
  from public.noc_record
  where noc_reference like 'NOC-' || v_year::text || '-%';
  v_reference := 'NOC-' || v_year::text || '-' || lpad((coalesce(v_max, 0) + 1)::text, 4, '0');

  update public.noc_record set
    noc_reference = v_reference,
    status = 'generated',
    finalised_at = now(),
    updated_at = now()
  where id = p_id
  returning * into v_rec;

  -- generated-document metadata (both output modes)
  delete from public.noc_document where noc_id = p_id;
  insert into public.noc_document (noc_id, document_type, file_name, storage_path)
  values
    (p_id, 'with_letterhead',
     v_reference || '-' || replace(v_rec.recipient_company, ' ', '-') || '-WITH-LETTERHEAD.PDF',
     'generated/' || p_id::text || '/with-letterhead.pdf'),
    (p_id, 'without_letterhead',
     v_reference || '-' || replace(v_rec.recipient_company, ' ', '-') || '-WITHOUT-LETTERHEAD.PDF',
     'generated/' || p_id::text || '/without-letterhead.pdf');

  return public.noc_record_json(v_rec);
end;
$$;

-- ---------------------------------------------------------------------------
-- 11. duplicate_noc / archive_noc / get_noc_documents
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
     recipient_company, recipient_po_box, recipient_location, project_name,
     noc_date, subject, body_content, closing_content,
     letterhead_asset_id, seal_asset_id, signature_asset_id,
     signature_name, signature_phone, signature_email, layout_config, created_by)
  values
    ('draft', v_src.issuing_company_id, v_src.template_id, v_src.template_version_id,
     v_src.template_name_snapshot, v_src.template_version_number,
     v_src.recipient_company, v_src.recipient_po_box, v_src.recipient_location, v_src.project_name,
     v_src.noc_date, v_src.subject, v_src.body_content, v_src.closing_content,
     v_src.letterhead_asset_id, v_src.seal_asset_id, v_src.signature_asset_id,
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

create or replace function public.archive_noc(p_id uuid, p_archive boolean default true)
returns jsonb language plpgsql
security definer set search_path = public
as $$
declare
  v_rec public.noc_record;
begin
  if not public.has_menu_permission('legal_docs') then
    raise exception 'Access denied';
  end if;
  select * into v_rec from public.noc_record where id = p_id;
  if v_rec.id is null then raise exception 'NOC record not found'; end if;

  update public.noc_record set
    status = case
      when p_archive then 'archived'
      when finalised_at is not null then 'generated'
      else 'draft'
    end,
    updated_at = now()
  where id = p_id
  returning * into v_rec;

  return public.noc_record_json(v_rec);
end;
$$;

create or replace function public.get_noc_documents(p_noc_id uuid)
returns jsonb language sql stable
security definer set search_path = public
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
      'id', d.id, 'noc_id', d.noc_id, 'document_type', d.document_type,
      'file_name', d.file_name, 'file_size', d.file_size,
      'storage_path', d.storage_path, 'created_at', d.created_at
    ) order by d.document_type), '[]'::jsonb)
  from public.noc_document d
  where d.noc_id = p_noc_id
    and public.has_menu_permission('legal_docs');
$$;

-- ---------------------------------------------------------------------------
-- 12. Permissions on the new functions
-- ---------------------------------------------------------------------------
revoke execute on all functions in schema public from anon;
grant execute on all functions in schema public to authenticated;
