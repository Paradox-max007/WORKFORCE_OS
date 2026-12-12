-- ============================================================================
-- 20261212 — LEGAL / DOCUMENTATION (new sidebar menu, controlled access)
-- ----------------------------------------------------------------------------
-- Per-company visa & legal sheets for the new-employee visa process:
--   • public.legal_document — one row per employee visa file: passport,
--     entry & visa, ICP residence file (Emirates ID, medical fitness,
--     stamping) and MOHRE labour (work permit, labour card), plus a status.
--
-- The page renders ONE SHEET PER COMPANY (like the tabs of an Excel
-- workbook): the company picker switches the visible sheet. Rows may link
-- to an employee directory row (employee_id) OR stay free text — incoming
-- new joiners usually do not exist in the directory yet.
--
-- Access: has_menu_permission('legal_docs') — a new super-admin
-- toggleable permission (default OFF for normal admins).
--
-- History-safe: the company name is snapshotted on the row (company_name)
-- and the live name is joined at read time with the snapshot as fallback;
-- employee name / code are stored on the row (the link is set-null on
-- employee delete, so the visa file survives).
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. Table
-- ---------------------------------------------------------------------------
create table if not exists public.legal_document (
  id                    uuid primary key default gen_random_uuid(),
  company_id            uuid not null references public.company(id),
  -- sheet snapshot (fallback when the live company row is gone)
  company_name          text not null,
  -- optional link to the employee directory (new joiners may not have one)
  employee_id           uuid references public.employee(id) on delete set null,
  employee_name         text not null,
  employee_code         text,
  nationality           text,
  -- passport
  passport_number       text,
  passport_issue_date   date,
  passport_expiry_date  date,
  -- entry & visa
  profession            text,      -- as printed on the visa
  visa_type             text,
  entry_date            date,       -- date the employee entered the UAE
  -- ICP — residence file
  icp_file_number       text,
  medical_fitness_date  date,
  emirates_id_number    text,
  emirates_id_expiry    date,
  visa_stamping_date    date,
  visa_valid_until      date,
  -- MOHRE — labour
  work_permit_number    text,
  work_permit_issue_date date,
  work_permit_expiry    date,
  labour_card_number    text,
  -- bookkeeping
  status                text not null default 'in_process'
                        check (status in ('in_process', 'approved', 'rejected', 'completed')),
  remarks               text,
  created_by            uuid references public.profiles(id) on delete set null,
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now()
);
create index if not exists idx_legal_document_company on public.legal_document(company_id);
create index if not exists idx_legal_document_employee on public.legal_document(employee_id);
create unique index if not exists uq_legal_document_company_name
  on public.legal_document(company_id, lower(employee_name));

alter table public.legal_document enable row level security;

-- reads mirror warning / fine / termination_letter (writes go through the
-- security-definer RPCs below)
drop policy if exists legal_document_select on public.legal_document;
create policy legal_document_select on public.legal_document
  for select using (public.is_staff());

do $$ begin
  alter publication supabase_realtime add table public.legal_document;
exception when duplicate_object then null; end $$;

-- ---------------------------------------------------------------------------
-- 2. save_legal_document — add / edit a row of one company's sheet
--    payload: { id?, company_id, employee_id?, employee_name, employee_code?,
--               nationality?, passport fields…, status, remarks? }
-- ---------------------------------------------------------------------------
create or replace function public.save_legal_document(p_payload jsonb)
returns jsonb language plpgsql volatile
security definer set search_path = public
as $$
declare
  v_id uuid := nullif(p_payload->>'id', '')::uuid;
  v_company_id uuid := (p_payload->>'company_id')::uuid;
  v_employee_id uuid := nullif(p_payload->>'employee_id', '')::uuid;
  v_name text := btrim(coalesce(p_payload->>'employee_name', ''));
  v_status text := coalesce(p_payload->>'status', 'in_process');
  v_company public.company;
  v_rec public.legal_document;
begin
  if not public.has_menu_permission('legal_docs') then
    raise exception 'Access denied';
  end if;

  select * into v_company from public.company where id = v_company_id;
  if v_company.id is null then
    raise exception 'Company not found';
  end if;
  if v_name is null or length(v_name) = 0 then
    raise exception 'Employee name is required';
  end if;
  if v_status not in ('in_process', 'approved', 'rejected', 'completed') then
    raise exception 'Invalid status';
  end if;
  if v_employee_id is not null and not exists (
    select 1 from public.employee e where e.id = v_employee_id) then
    raise exception 'Linked employee not found';
  end if;

  if exists (select 1 from public.legal_document
             where company_id = v_company_id
               and id is distinct from v_id
               and lower(employee_name) = lower(v_name)) then
    raise exception '% already has a file on the % sheet', v_name, v_company.name;
  end if;

  if v_id is not null then
    update public.legal_document set
      company_id          = v_company_id,
      company_name        = v_company.name,
      employee_id         = v_employee_id,
      employee_name       = v_name,
      employee_code       = nullif(btrim(coalesce(p_payload->>'employee_code', '')), ''),
      nationality         = nullif(btrim(coalesce(p_payload->>'nationality', '')), ''),
      passport_number     = nullif(btrim(coalesce(p_payload->>'passport_number', '')), ''),
      passport_issue_date = nullif(p_payload->>'passport_issue_date', '')::date,
      passport_expiry_date = nullif(p_payload->>'passport_expiry_date', '')::date,
      profession          = nullif(btrim(coalesce(p_payload->>'profession', '')), ''),
      visa_type           = nullif(btrim(coalesce(p_payload->>'visa_type', '')), ''),
      entry_date          = nullif(p_payload->>'entry_date', '')::date,
      icp_file_number     = nullif(btrim(coalesce(p_payload->>'icp_file_number', '')), ''),
      medical_fitness_date = nullif(p_payload->>'medical_fitness_date', '')::date,
      emirates_id_number  = nullif(btrim(coalesce(p_payload->>'emirates_id_number', '')), ''),
      emirates_id_expiry  = nullif(p_payload->>'emirates_id_expiry', '')::date,
      visa_stamping_date  = nullif(p_payload->>'visa_stamping_date', '')::date,
      visa_valid_until    = nullif(p_payload->>'visa_valid_until', '')::date,
      work_permit_number  = nullif(btrim(coalesce(p_payload->>'work_permit_number', '')), ''),
      work_permit_issue_date = nullif(p_payload->>'work_permit_issue_date', '')::date,
      work_permit_expiry  = nullif(p_payload->>'work_permit_expiry', '')::date,
      labour_card_number  = nullif(btrim(coalesce(p_payload->>'labour_card_number', '')), ''),
      status              = v_status,
      remarks             = nullif(btrim(coalesce(p_payload->>'remarks', '')), ''),
      updated_at          = now()
    where id = v_id
    returning * into v_rec;
    if v_rec.id is null then raise exception 'Record not found'; end if;
  else
    insert into public.legal_document (
      company_id, company_name, employee_id, employee_name, employee_code,
      nationality, passport_number, passport_issue_date, passport_expiry_date,
      profession, visa_type, entry_date, icp_file_number, medical_fitness_date,
      emirates_id_number, emirates_id_expiry, visa_stamping_date, visa_valid_until,
      work_permit_number, work_permit_issue_date, work_permit_expiry, labour_card_number,
      status, remarks, created_by
    ) values (
      v_company_id, v_company.name, v_employee_id, v_name,
      nullif(btrim(coalesce(p_payload->>'employee_code', '')), ''),
      nullif(btrim(coalesce(p_payload->>'nationality', '')), ''),
      nullif(btrim(coalesce(p_payload->>'passport_number', '')), ''),
      nullif(p_payload->>'passport_issue_date', '')::date,
      nullif(p_payload->>'passport_expiry_date', '')::date,
      nullif(btrim(coalesce(p_payload->>'profession', '')), ''),
      nullif(btrim(coalesce(p_payload->>'visa_type', '')), ''),
      nullif(p_payload->>'entry_date', '')::date,
      nullif(btrim(coalesce(p_payload->>'icp_file_number', '')), ''),
      nullif(p_payload->>'medical_fitness_date', '')::date,
      nullif(btrim(coalesce(p_payload->>'emirates_id_number', '')), ''),
      nullif(p_payload->>'emirates_id_expiry', '')::date,
      nullif(p_payload->>'visa_stamping_date', '')::date,
      nullif(p_payload->>'visa_valid_until', '')::date,
      nullif(btrim(coalesce(p_payload->>'work_permit_number', '')), ''),
      nullif(p_payload->>'work_permit_issue_date', '')::date,
      nullif(p_payload->>'work_permit_expiry', '')::date,
      nullif(btrim(coalesce(p_payload->>'labour_card_number', '')), ''),
      v_status,
      nullif(btrim(coalesce(p_payload->>'remarks', '')), ''),
      auth.uid()
    ) returning * into v_rec;
  end if;

  return jsonb_build_object(
    'id', v_rec.id,
    'company_id', v_rec.company_id,
    'company_name', v_company.name,
    'employee_id', v_rec.employee_id,
    'employee_name', v_rec.employee_name,
    'employee_code', v_rec.employee_code,
    'nationality', v_rec.nationality,
    'passport_number', v_rec.passport_number,
    'passport_issue_date', v_rec.passport_issue_date,
    'passport_expiry_date', v_rec.passport_expiry_date,
    'profession', v_rec.profession,
    'visa_type', v_rec.visa_type,
    'entry_date', v_rec.entry_date,
    'icp_file_number', v_rec.icp_file_number,
    'medical_fitness_date', v_rec.medical_fitness_date,
    'emirates_id_number', v_rec.emirates_id_number,
    'emirates_id_expiry', v_rec.emirates_id_expiry,
    'visa_stamping_date', v_rec.visa_stamping_date,
    'visa_valid_until', v_rec.visa_valid_until,
    'work_permit_number', v_rec.work_permit_number,
    'work_permit_issue_date', v_rec.work_permit_issue_date,
    'work_permit_expiry', v_rec.work_permit_expiry,
    'labour_card_number', v_rec.labour_card_number,
    'status', v_rec.status,
    'remarks', v_rec.remarks,
    'created_by_name', (select coalesce(name, email) from public.profiles where id = v_rec.created_by),
    'created_at', v_rec.created_at,
    'updated_at', v_rec.updated_at
  );
end; $$;

-- ---------------------------------------------------------------------------
-- 3. delete_legal_document — remove a visa file row from a company sheet
-- ---------------------------------------------------------------------------
create or replace function public.delete_legal_document(p_id uuid)
returns void language plpgsql volatile
security definer set search_path = public
as $$
begin
  if not public.has_menu_permission('legal_docs') then
    raise exception 'Access denied';
  end if;
  if not exists (select 1 from public.legal_document where id = p_id) then
    raise exception 'Record not found';
  end if;
  delete from public.legal_document where id = p_id;
end; $$;

-- ---------------------------------------------------------------------------
-- 4. list_legal_documents — every sheet's rows: live company name (snapshot
--    fallback) + author name, ordered by company then employee. Gated on
--    the legal_docs permission (super admins always pass).
-- ---------------------------------------------------------------------------
create or replace function public.list_legal_documents()
returns jsonb language sql stable
security definer set search_path = public
as $$
  select coalesce(jsonb_agg(payload order by company, employee), '[]'::jsonb)
  from (
    select jsonb_build_object(
        'id', r.id,
        'company_id', r.company_id,
        'company_name', coalesce(c.name, r.company_name),
        'employee_id', r.employee_id,
        'employee_name', r.employee_name,
        'employee_code', r.employee_code,
        'nationality', r.nationality,
        'passport_number', r.passport_number,
        'passport_issue_date', r.passport_issue_date,
        'passport_expiry_date', r.passport_expiry_date,
        'profession', r.profession,
        'visa_type', r.visa_type,
        'entry_date', r.entry_date,
        'icp_file_number', r.icp_file_number,
        'medical_fitness_date', r.medical_fitness_date,
        'emirates_id_number', r.emirates_id_number,
        'emirates_id_expiry', r.emirates_id_expiry,
        'visa_stamping_date', r.visa_stamping_date,
        'visa_valid_until', r.visa_valid_until,
        'work_permit_number', r.work_permit_number,
        'work_permit_issue_date', r.work_permit_issue_date,
        'work_permit_expiry', r.work_permit_expiry,
        'labour_card_number', r.labour_card_number,
        'status', r.status,
        'remarks', r.remarks,
        'created_by_name', (select coalesce(name, email) from public.profiles where id = r.created_by),
        'created_at', r.created_at,
        'updated_at', r.updated_at
      ) as payload,
      coalesce(c.name, r.company_name) as company,
      r.employee_name as employee
    from public.legal_document r
    left join public.company c on c.id = r.company_id
    where public.has_menu_permission('legal_docs')
  ) rows;
$$;

-- ---------------------------------------------------------------------------
-- 5. grants (same blanket pattern as the base schema)
-- ---------------------------------------------------------------------------
revoke execute on all functions in schema public from anon;
grant execute on all functions in schema public to authenticated;
