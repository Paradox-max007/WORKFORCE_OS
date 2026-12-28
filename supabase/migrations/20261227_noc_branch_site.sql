-- ============================================================================
-- PULSE Workforce OS — 20261227 · NOC branch selection + auto site registration
-- ----------------------------------------------------------------------------
-- Business rule (NOC PRD addendum):
--   A NOC is prepared FOR A BRANCH. At finalisation the project becomes a
--   real site automatically when it is not a known site yet (case-insensitive
--   name match, same rule as create_site) — the site lands under that branch,
--   carries the NOC's employees as its team (team leader set later from the
--   site details) and every move is logged in site_transfer. No manual site
--   creation needed after issuing the NOC for a new project.
--
-- Objects touched:
--   noc_record          + branch_id, created_site_id
--   save_noc_record     accepts/validates branch_id
--   noc_record_json     returns branch + auto-registered-site info
--   finalise_noc        requires the branch, auto-registers the site + team
--   duplicate_noc       keeps the branch, forgets the registered site
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. Columns
-- ---------------------------------------------------------------------------
alter table public.noc_record
  add column if not exists branch_id uuid references public.branch(id) on delete set null;
alter table public.noc_record
  add column if not exists created_site_id uuid references public.site(id) on delete set null;

comment on column public.noc_record.branch_id is
  'The branch this NOC is prepared for — the auto-registered site lands under it';
comment on column public.noc_record.created_site_id is
  'Site auto-created by this NOC at finalisation (null = project was already a known site, or still a draft)';

create index if not exists idx_noc_record_branch on public.noc_record(branch_id);

-- ---------------------------------------------------------------------------
-- 2. noc_record_json — include the branch + registered-site info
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
-- 3. save_noc_record — accept + validate the branch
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
      branch_id = v_branch_id,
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
       recipient_company, recipient_po_box, recipient_location, project_name, branch_id,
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
       v_branch_id,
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
-- 4. finalise_noc — require the branch, then auto-register the project as a
--    site under it (direct DML — the sites-menu permission does not apply;
--    the NOC menu permission already gated this call) and move the NOC's
--    roster employees onto the new site as its team. Team leader is NOT set
--    here — it is assigned later from the site details, as usual.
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
  v_site_id uuid;
  v_emp_rec record;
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
  if v_rec.branch_id is null then
    raise exception 'Select the branch this NOC is prepared for';
  end if;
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
  -- lpad() takes (text, int, text) — PL/pgSQL does not implicitly cast
  -- integer → text, so the counter MUST be cast or finalisation dies with
  -- "function lpad(integer, integer, unknown) does not exist".
  v_reference := 'NOC-' || v_year::text || '-' || lpad((coalesce(v_max, 0) + 1)::text, 4, '0');

  update public.noc_record set
    noc_reference = v_reference,
    status = 'generated',
    finalised_at = now(),
    updated_at = now()
  where id = p_id
  returning * into v_rec;

  -- auto-register the project as a site (only when not a known site yet —
  -- case-insensitive name match, the same uniqueness rule as create_site)
  if not exists (
    select 1 from public.site s
    where lower(s.name) = lower(btrim(v_rec.project_name))
  ) then
    insert into public.site (name, client_name, project_name, supervisor, branch_id)
    values (btrim(v_rec.project_name),
            nullif(btrim(v_rec.recipient_company), ''),
            btrim(v_rec.project_name),
            null,
            v_rec.branch_id)
    returning id into v_site_id;

    update public.noc_record set created_site_id = v_site_id where id = p_id;

    -- the NOC's team → the new site (roster employees only; every move is
    -- logged in site_transfer with today's effective date, exactly like a
    -- move made from the employee form). Deploying to the new project ends
    -- any leadership of a previous site (same rule as update_site when a
    -- site is deactivated) — the NEW site starts leaderless; its team
    -- leader is set later from the site details.
    for v_emp_rec in
      select e.id as emp_id, e.current_site_id as prev_site
      from public.noc_employee ne
      join public.employee e on e.id = ne.employee_id
      where ne.noc_id = p_id
        and ne.employee_id is not null
        and e.status in ('active', 'on_leave', 'pending_deletion')
    loop
      if v_emp_rec.prev_site is distinct from v_site_id then
        update public.employee set
          current_site_id = v_site_id,
          is_team_leader = case when team_leader_site_id = v_site_id then is_team_leader else false end,
          team_leader_site_id = case when team_leader_site_id = v_site_id then team_leader_site_id else null end,
          updated_at = now()
        where id = v_emp_rec.emp_id;
        insert into public.site_transfer (employee_id, from_site_id, to_site_id, effective_date)
        values (v_emp_rec.emp_id, v_emp_rec.prev_site, v_site_id,
                (now() at time zone 'Asia/Dubai')::date);
      end if;
    end loop;
  end if;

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

  return public.noc_record_json((select r from public.noc_record r where r.id = p_id));
end;
$$;

-- ---------------------------------------------------------------------------
-- 5. duplicate_noc — the corrected copy keeps the branch context but forgets
--    any site the original auto-registered (its own finalisation decides)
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
     noc_date, subject, body_content, closing_content,
     letterhead_asset_id, seal_asset_id, signature_asset_id,
     signature_name, signature_phone, signature_email, layout_config, created_by)
  values
    ('draft', v_src.issuing_company_id, v_src.template_id, v_src.template_version_id,
     v_src.template_name_snapshot, v_src.template_version_number,
     v_src.recipient_company, v_src.recipient_po_box, v_src.recipient_location, v_src.project_name,
     v_src.branch_id,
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
