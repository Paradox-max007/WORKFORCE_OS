-- ============================================================================
-- 20261218 — ICP EXPIRY TRACKING & LEGAL DOCUMENTATION (PRD upgrade)
-- ----------------------------------------------------------------------------
-- Replaces the Excel-based ICP expiry tracking process with an integrated
-- system (see the "Final Development PRD: ICP Expiry Tracking & Legal
-- Documentation"):
--   • public.icp_tracking_record — the editable spreadsheet rows. Every row
--     belongs to ONE company sheet; "All Companies" is a consolidated query,
--     never a copy. calculated_expiry_date is a GENERATED column
--     (actual_icp_expiry_date - 5 calendar days) so a client-supplied value
--     is never trusted.
--   • public.icp_import_batch  — bulk import audit (original paste kept).
--   • public.icp_appointment   — append-only appointment history.
--   • public.icp_history       — append-only record change audit.
--   • public.icp_notification_log — hourly-cycle idempotency keys
--     (record × recipient × hour); doubles as the per-recipient delivery log.
--
-- Access: has_menu_permission('legal_docs') — same controlled menu as the
-- existing visa sheets. RLS allows staff reads; every write goes through the
-- security-definer RPCs below (mirrored by the demo engine in
-- src/lib/data/demo-api.ts).
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 0. notification type gains 'icp' (hourly expiry reminders)
-- ---------------------------------------------------------------------------
alter table public.notification drop constraint if exists notification_type_check;
alter table public.notification
  add constraint notification_type_check
  check (type in ('request','warning','fine','termination','icp'));

-- ---------------------------------------------------------------------------
-- 1. Tables
-- ---------------------------------------------------------------------------
create table if not exists public.icp_tracking_record (
  id                     uuid primary key default gen_random_uuid(),
  company_id             uuid not null references public.company(id),
  company_name           text not null,                 -- snapshot fallback
  employee_id            uuid references public.employee(id) on delete set null,
  employee_name          text not null,
  arabic_name            text,
  unified_number         text not null default '',      -- UID — TEXT, never numeric
  profession             text,
  nationality            text,
  actual_icp_expiry_date date,
  -- GENERATED: actual − 5 calendar days (PRD §5.1). Stored so it can be
  -- indexed and joined; cannot be written by any client.
  calculated_expiry_date date generated always as (actual_icp_expiry_date - 5) stored,
  icp_status             text,
  branch_id              uuid references public.branch(id) on delete set null,
  branch_name            text,                          -- snapshot fallback
  class                  text,
  tracking_status        text not null default 'pending'
                         check (tracking_status in ('pending','appointment_taken',
                                'emirates_id_received','cancelled','on_hold')),
  appointment_date       date,
  appointment_booked_by  uuid references public.profiles(id) on delete set null,
  appointment_booked_at  timestamptz,
  iloe                   numeric,
  whi                    numeric,
  icp_id                 text,
  total_expenses         numeric,
  completed_at           timestamptz,
  created_by             uuid references public.profiles(id) on delete set null,
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now()
);

create index if not exists idx_icp_record_company   on public.icp_tracking_record(company_id);
create index if not exists idx_icp_record_employee  on public.icp_tracking_record(employee_id);
create index if not exists idx_icp_record_uid       on public.icp_tracking_record(unified_number);
create index if not exists idx_icp_record_actual    on public.icp_tracking_record(actual_icp_expiry_date);
create index if not exists idx_icp_record_calc      on public.icp_tracking_record(calculated_expiry_date);
create index if not exists idx_icp_record_status    on public.icp_tracking_record(tracking_status);
create index if not exists idx_icp_record_branch    on public.icp_tracking_record(branch_id);
-- duplicate detection hot path (NOT unique — legitimate historical /
-- transferred records may repeat a company+UID pair; the import RPC decides)
create index if not exists idx_icp_record_company_uid on public.icp_tracking_record(company_id, unified_number);

create table if not exists public.icp_import_batch (
  id             uuid primary key default gen_random_uuid(),
  company_id     uuid not null references public.company(id),
  company_name   text not null,
  source         text not null check (source in ('icp_paste','excel')),
  imported_by    uuid references public.profiles(id) on delete set null,
  imported_at    timestamptz not null default now(),
  total_detected integer not null default 0,
  successful     integer not null default 0,
  updated        integer not null default 0,
  skipped        integer not null default 0,
  failed         integer not null default 0,
  source_text    text not null default '',
  results_json   text not null default '[]'
);
create index if not exists idx_icp_batch_company on public.icp_import_batch(company_id);

create table if not exists public.icp_appointment (
  id                         uuid primary key default gen_random_uuid(),
  record_id                  uuid not null references public.icp_tracking_record(id) on delete cascade,
  appointment_date           date not null,
  booked_at                  timestamptz not null default now(),
  booked_by                  uuid references public.profiles(id) on delete set null,
  previous_appointment_date  date,
  status                     text not null check (status in ('booked','rescheduled','cancelled','completed')),
  cancellation_reason        text,
  notes                      text
);
create index if not exists idx_icp_appt_record on public.icp_appointment(record_id);

create table if not exists public.icp_history (
  id            uuid primary key default gen_random_uuid(),
  record_id     uuid not null references public.icp_tracking_record(id) on delete cascade,
  employee_name text not null,
  summary       text not null,
  changed_by    uuid references public.profiles(id) on delete set null,
  changed_at    timestamptz not null default now()
);
create index if not exists idx_icp_history_record on public.icp_history(record_id);

-- one row per record × recipient × hourly cycle — the PK IS the cycle key,
-- making notification delivery idempotent (PRD §7.4)
create table if not exists public.icp_notification_log (
  id           text primary key,
  record_id    uuid not null references public.icp_tracking_record(id) on delete cascade,
  profile_id   uuid not null references public.profiles(id) on delete cascade,
  cycle_key    text not null,
  created_at   timestamptz not null default now(),
  delivered_at timestamptz
);
create index if not exists idx_icp_notif_log_record on public.icp_notification_log(record_id);

alter table public.icp_tracking_record  enable row level security;
alter table public.icp_import_batch     enable row level security;
alter table public.icp_appointment      enable row level security;
alter table public.icp_history          enable row level security;
alter table public.icp_notification_log enable row level security;

-- reads mirror legal_document (writes go through the security-definer RPCs)
drop policy if exists icp_tracking_record_select on public.icp_tracking_record;
create policy icp_tracking_record_select on public.icp_tracking_record
  for select using (public.is_staff());
drop policy if exists icp_import_batch_select on public.icp_import_batch;
create policy icp_import_batch_select on public.icp_import_batch
  for select using (public.is_staff());
drop policy if exists icp_appointment_select on public.icp_appointment;
create policy icp_appointment_select on public.icp_appointment
  for select using (public.is_staff());
drop policy if exists icp_history_select on public.icp_history;
create policy icp_history_select on public.icp_history
  for select using (public.is_staff());

do $$ begin
  alter publication supabase_realtime add table public.icp_tracking_record;
exception when duplicate_object then null; end $$;

-- ---------------------------------------------------------------------------
-- 2. list_icp_records — every sheet's rows with live names joined. The All
--    Companies view is this same list (client-side grouping by company_id).
-- ---------------------------------------------------------------------------
create or replace function public.list_icp_records()
returns jsonb language sql stable
security definer set search_path = public
as $$
  select coalesce(jsonb_agg(payload order by company, priority, employee), '[]'::jsonb)
  from (
    select jsonb_build_object(
        'id', r.id,
        'company_id', r.company_id,
        'company_name', coalesce(c.name, r.company_name),
        'employee_id', r.employee_id,
        'employee_name', r.employee_name,
        'arabic_name', r.arabic_name,
        'unified_number', r.unified_number,
        'profession', r.profession,
        'nationality', r.nationality,
        'actual_icp_expiry_date', to_char(r.actual_icp_expiry_date, 'YYYY-MM-DD'),
        'calculated_expiry_date', to_char(r.calculated_expiry_date, 'YYYY-MM-DD'),
        'icp_status', r.icp_status,
        'branch_id', r.branch_id,
        'branch_name', coalesce(b.name, r.branch_name),
        'class', r.class,
        'tracking_status', r.tracking_status,
        'appointment_date', to_char(r.appointment_date, 'YYYY-MM-DD'),
        'appointment_booked_by_name', (select coalesce(name, email) from public.profiles where id = r.appointment_booked_by),
        'appointment_booked_at', r.appointment_booked_at,
        'iloe', r.iloe,
        'whi', r.whi,
        'icp_id', r.icp_id,
        'total_expenses', r.total_expenses,
        'completed_at', r.completed_at,
        'created_by_name', (select coalesce(name, email) from public.profiles where id = r.created_by),
        'created_at', r.created_at,
        'updated_at', r.updated_at
      ) as payload,
      coalesce(c.name, r.company_name) as company,
      r.employee_name as employee,
      -- default sort priority (PRD §5.2): expired 0 · window 1 · ≤30d 2 ·
      -- future 3 · no expiry 4 · resolved 5 — the client re-sorts on click
      (case
        when r.tracking_status in ('emirates_id_received','cancelled') then 5
        when r.actual_icp_expiry_date is null then 4
        when r.actual_icp_expiry_date < current_date then 0
        when r.actual_icp_expiry_date <= current_date + 5 then 1
        when r.actual_icp_expiry_date <= current_date + 30 then 2
        else 3
      end) as priority
    from public.icp_tracking_record r
    left join public.company c on c.id = r.company_id
    left join public.branch b on b.id = r.branch_id
    where public.has_menu_permission('legal_docs')
  ) rows;
$$;

-- ---------------------------------------------------------------------------
-- 3. save_icp_record — add / edit one row (inline cell edit, dialog, status
--    workflow). Owns: the 5-day generated column, appointment stamping +
--    history, completion stamping, audit history and optimistic concurrency.
-- ---------------------------------------------------------------------------
create or replace function public.save_icp_record(p_payload jsonb)
returns jsonb language plpgsql volatile
security definer set search_path = public
as $$
declare
  v_id uuid := nullif(p_payload->>'id', '')::uuid;
  v_company_id uuid := (p_payload->>'company_id')::uuid;
  v_employee_id uuid := nullif(p_payload->>'employee_id', '')::uuid;
  v_branch_id uuid := nullif(p_payload->>'branch_id', '')::uuid;
  v_name text := btrim(coalesce(p_payload->>'employee_name', ''));
  v_status text := coalesce(p_payload->>'tracking_status', 'pending');
  v_appt_date date := nullif(p_payload->>'appointment_date', '')::date;
  v_expected_updated_at timestamptz := nullif(p_payload->>'expected_updated_at', '')::timestamptz;
  v_company public.company;
  v_branch public.branch;
  v_rec public.icp_tracking_record;
  v_out jsonb;
  v_old jsonb;
  v_new jsonb;
  v_prev_status text;
  v_prev_date date;
  v_summary text;
begin
  if not public.has_menu_permission('legal_docs') then
    raise exception 'Access denied';
  end if;

  select * into v_company from public.company where id = v_company_id;
  if v_company.id is null then raise exception 'Company not found'; end if;
  if v_name is null or length(v_name) = 0 then raise exception 'Worker name is required'; end if;
  if v_status not in ('pending','appointment_taken','emirates_id_received','cancelled','on_hold') then
    raise exception 'Invalid tracking status';
  end if;
  if v_status = 'appointment_taken' and v_appt_date is null then
    raise exception 'Appointment date is required when the status is Appointment Taken';
  end if;
  if v_branch_id is not null and not exists (select 1 from public.branch where id = v_branch_id) then
    raise exception 'Branch not found';
  end if;
  if v_branch_id is not null then select * into v_branch from public.branch where id = v_branch_id; end if;

  if v_id is not null then
    select * into v_rec from public.icp_tracking_record where id = v_id;
    if v_rec.id is null then raise exception 'Record not found'; end if;

    -- optimistic concurrency — refuse silent overwrites (PRD §8.4)
    if v_expected_updated_at is not null
       and extract(epoch from v_rec.updated_at) <> extract(epoch from v_expected_updated_at) then
      raise exception 'This row was changed by someone else while you were editing — reload the sheet and try again';
    end if;

    v_old := to_jsonb(v_rec);
    v_prev_status := v_rec.tracking_status;
    v_prev_date := v_rec.appointment_date;

    update public.icp_tracking_record set
      company_id             = v_company_id,
      company_name           = v_company.name,
      employee_id            = v_employee_id,
      employee_name          = v_name,
      arabic_name            = nullif(btrim(coalesce(p_payload->>'arabic_name', '')), ''),
      unified_number         = coalesce(btrim(coalesce(p_payload->>'unified_number', '')), ''),
      profession             = nullif(btrim(coalesce(p_payload->>'profession', '')), ''),
      nationality            = nullif(btrim(coalesce(p_payload->>'nationality', '')), ''),
      actual_icp_expiry_date = nullif(p_payload->>'actual_icp_expiry_date', '')::date,
      icp_status             = nullif(btrim(coalesce(p_payload->>'icp_status', '')), ''),
      branch_id              = v_branch_id,
      branch_name            = coalesce(v_branch.name, null),
      class                  = nullif(btrim(coalesce(p_payload->>'class', '')), ''),
      tracking_status        = v_status,
      appointment_date       = v_appt_date,
      iloe                   = nullif(p_payload->>'iloe', '')::numeric,
      whi                    = nullif(p_payload->>'whi', '')::numeric,
      icp_id                 = nullif(btrim(coalesce(p_payload->>'icp_id', '')), ''),
      total_expenses         = nullif(p_payload->>'total_expenses', '')::numeric,
      updated_at             = now()
    where id = v_id
    returning * into v_rec;

    -- ---- appointment workflow (PRD §6.2 / §6.3 — history is append-only) ----
    if v_rec.tracking_status = 'appointment_taken' and v_rec.appointment_date is not null then
      if v_prev_status <> 'appointment_taken' then
        update public.icp_tracking_record
          set appointment_booked_by = auth.uid(), appointment_booked_at = now()
          where id = v_rec.id;
        insert into public.icp_appointment (record_id, appointment_date, booked_by, previous_appointment_date, status, notes)
        values (v_rec.id, v_rec.appointment_date, auth.uid(), v_prev_date, 'booked',
                'Status set to Appointment Taken');
      elsif v_prev_date is distinct from v_rec.appointment_date then
        insert into public.icp_appointment (record_id, appointment_date, booked_by, previous_appointment_date, status, notes)
        values (v_rec.id, v_rec.appointment_date, auth.uid(), v_prev_date, 'rescheduled',
                'Appointment date changed');
      end if;
    end if;
    if v_prev_status = 'appointment_taken' and v_rec.tracking_status <> 'appointment_taken' then
      insert into public.icp_appointment (record_id, appointment_date, booked_by, previous_appointment_date, status, cancellation_reason)
      values (v_rec.id, coalesce(v_rec.appointment_date, v_prev_date, current_date), auth.uid(), v_prev_date,
              'cancelled', 'Status changed to ' || v_rec.tracking_status);
      update public.icp_tracking_record set appointment_booked_at = null where id = v_rec.id;
    end if;
    -- completion stamping (PRD §6.4) — set once, cleared when status leaves
    if v_rec.tracking_status = 'emirates_id_received' then
      update public.icp_tracking_record set completed_at = coalesce(completed_at, now()) where id = v_rec.id;
      if v_prev_status = 'appointment_taken' then
        insert into public.icp_appointment (record_id, appointment_date, booked_by, previous_appointment_date, status, notes)
        values (v_rec.id, coalesce(v_rec.appointment_date, v_prev_date, current_date), auth.uid(), v_prev_date,
                'completed', 'Emirates ID received — process finished');
      end if;
    else
      update public.icp_tracking_record set completed_at = null where id = v_rec.id;
    end if;

    -- ---- audit history (old → new diff) ----
    select * into v_rec from public.icp_tracking_record where id = v_rec.id;
    v_new := to_jsonb(v_rec);
    select string_agg(key || ': ' || coalesce(v_old->>key, '—') || ' → ' || coalesce(v_new->>key, '—'), ' · ')
      into v_summary
      from jsonb_object_keys(v_new) as key
      where v_old->key is distinct from v_new->key
        and key in ('employee_name','arabic_name','unified_number','profession','nationality',
                    'actual_icp_expiry_date','icp_status','branch_name','class','tracking_status',
                    'appointment_date','iloe','whi','icp_id','total_expenses');
    insert into public.icp_history (record_id, employee_name, summary, changed_by)
    values (v_rec.id, v_rec.employee_name,
            coalesce(nullif(v_summary, ''), 'Record saved (no field changes)'), auth.uid());
  else
    insert into public.icp_tracking_record (
      company_id, company_name, employee_id, employee_name, arabic_name,
      unified_number, profession, nationality, actual_icp_expiry_date, icp_status,
      branch_id, branch_name, class, tracking_status, appointment_date,
      iloe, whi, icp_id, total_expenses, created_by
    ) values (
      v_company_id, v_company.name, v_employee_id, v_name,
      nullif(btrim(coalesce(p_payload->>'arabic_name', '')), ''),
      coalesce(btrim(coalesce(p_payload->>'unified_number', '')), ''),
      nullif(btrim(coalesce(p_payload->>'profession', '')), ''),
      nullif(btrim(coalesce(p_payload->>'nationality', '')), ''),
      nullif(p_payload->>'actual_icp_expiry_date', '')::date,
      nullif(btrim(coalesce(p_payload->>'icp_status', '')), ''),
      v_branch_id, coalesce(v_branch.name, null),
      nullif(btrim(coalesce(p_payload->>'class', '')), ''),
      v_status, v_appt_date,
      nullif(p_payload->>'iloe', '')::numeric,
      nullif(p_payload->>'whi', '')::numeric,
      nullif(btrim(coalesce(p_payload->>'icp_id', '')), ''),
      nullif(p_payload->>'total_expenses', '')::numeric,
      auth.uid()
    ) returning * into v_rec;

    if v_rec.tracking_status = 'appointment_taken' and v_rec.appointment_date is not null then
      update public.icp_tracking_record
        set appointment_booked_by = auth.uid(), appointment_booked_at = now()
        where id = v_rec.id;
      insert into public.icp_appointment (record_id, appointment_date, booked_by, previous_appointment_date, status, notes)
      values (v_rec.id, v_rec.appointment_date, auth.uid(), null, 'booked', 'Status set to Appointment Taken');
    end if;
    if v_rec.tracking_status = 'emirates_id_received' then
      update public.icp_tracking_record set completed_at = now() where id = v_rec.id;
    end if;

    insert into public.icp_history (record_id, employee_name, summary, changed_by)
    values (v_rec.id, v_rec.employee_name,
            'Record added to the ' || v_company.name || ' sheet', auth.uid());
    select * into v_rec from public.icp_tracking_record where id = v_rec.id;
  end if;

  select jsonb_build_object(
    'id', r.id, 'company_id', r.company_id,
    'company_name', coalesce(c.name, r.company_name),
    'employee_id', r.employee_id, 'employee_name', r.employee_name,
    'arabic_name', r.arabic_name, 'unified_number', r.unified_number,
    'profession', r.profession, 'nationality', r.nationality,
    'actual_icp_expiry_date', to_char(r.actual_icp_expiry_date, 'YYYY-MM-DD'),
    'calculated_expiry_date', to_char(r.calculated_expiry_date, 'YYYY-MM-DD'),
    'icp_status', r.icp_status, 'branch_id', r.branch_id,
    'branch_name', coalesce(b.name, r.branch_name),
    'class', r.class, 'tracking_status', r.tracking_status,
    'appointment_date', to_char(r.appointment_date, 'YYYY-MM-DD'),
    'appointment_booked_by_name', (select coalesce(name, email) from public.profiles where id = r.appointment_booked_by),
    'appointment_booked_at', r.appointment_booked_at,
    'iloe', r.iloe, 'whi', r.whi, 'icp_id', r.icp_id,
    'total_expenses', r.total_expenses, 'completed_at', r.completed_at,
    'created_by_name', (select coalesce(name, email) from public.profiles where id = r.created_by),
    'created_at', r.created_at, 'updated_at', r.updated_at
  ) into v_out
  from public.icp_tracking_record r
  left join public.company c on c.id = r.company_id
  left join public.branch b on b.id = r.branch_id
  where r.id = v_rec.id;

  return v_out;
end; $$;

-- ---------------------------------------------------------------------------
-- 4. delete_icp_record
-- ---------------------------------------------------------------------------
create or replace function public.delete_icp_record(p_id uuid)
returns void language plpgsql volatile
security definer set search_path = public
as $$
begin
  if not public.has_menu_permission('legal_docs') then
    raise exception 'Access denied';
  end if;
  if not exists (select 1 from public.icp_tracking_record where id = p_id) then
    raise exception 'Record not found';
  end if;
  delete from public.icp_tracking_record where id = p_id;
end; $$;

-- ---------------------------------------------------------------------------
-- 5. import_icp_records — commit a validated batch. Duplicates are matched on
--    (company_id, unified_number); updates touch ONLY the approved ICP fields
--    (appointments / branch / class / expenses are never overwritten, PRD
--    §4.3). New rows auto-link a directory employee by exact name.
--    payload: { company_id, source, rows: [{ employee_name, arabic_name,
--      unified_number, profession, nationality, actual_icp_expiry_date,
--      icp_status, mode: 'update'|'skip' }], raw_text }
-- ---------------------------------------------------------------------------
create or replace function public.import_icp_records(p_payload jsonb)
returns jsonb language plpgsql volatile
security definer set search_path = public
as $$
declare
  v_company_id uuid := (p_payload->>'company_id')::uuid;
  v_source text := coalesce(p_payload->>'source', 'icp_paste');
  v_company public.company;
  v_row jsonb;
  v_name text;
  v_uid text;
  v_dup public.icp_tracking_record;
  v_mode text;
  v_emp uuid;
  v_created int := 0;
  v_updated int := 0;
  v_skipped int := 0;
  v_failed int := 0;
  v_outcomes jsonb := '[]'::jsonb;
  v_batch public.icp_import_batch;
begin
  if not public.has_menu_permission('legal_docs') then
    raise exception 'Access denied';
  end if;

  select * into v_company from public.company where id = v_company_id;
  if v_company.id is null then raise exception 'Company not found'; end if;

  for v_row in select * from jsonb_array_elements(p_payload->'rows') loop
    v_name := btrim(coalesce(v_row->>'employee_name', ''));
    v_uid  := btrim(coalesce(v_row->>'unified_number', ''));
    v_mode := coalesce(v_row->>'mode', 'update');

    if v_name = '' or (v_row->'errors')::text <> '[]'::text then
      v_failed := v_failed + 1;
      v_outcomes := v_outcomes || jsonb_build_object('name', v_name, 'uid', v_uid, 'outcome', 'failed');
      continue;
    end if;

    select * into v_dup from public.icp_tracking_record
      where company_id = v_company_id and unified_number = v_uid and v_uid <> '';

    if v_dup.id is not null then
      if v_mode = 'skip' then
        v_skipped := v_skipped + 1;
        v_outcomes := v_outcomes || jsonb_build_object('name', v_name, 'uid', v_uid, 'outcome', 'skipped duplicate');
      else
        update public.icp_tracking_record set
          employee_name          = v_name,
          arabic_name            = coalesce(nullif(btrim(coalesce(v_row->>'arabic_name', '')), ''), arabic_name),
          profession             = coalesce(nullif(btrim(coalesce(v_row->>'profession', '')), ''), profession),
          nationality            = coalesce(nullif(btrim(coalesce(v_row->>'nationality', '')), ''), nationality),
          icp_status             = coalesce(nullif(btrim(coalesce(v_row->>'icp_status', '')), ''), icp_status),
          actual_icp_expiry_date = coalesce(nullif(v_row->>'actual_icp_expiry_date', '')::date, actual_icp_expiry_date),
          updated_at             = now()
        where id = v_dup.id;
        insert into public.icp_history (record_id, employee_name, summary, changed_by)
        values (v_dup.id, v_name, 'ICP import updated the ICP fields', auth.uid());
        v_updated := v_updated + 1;
        v_outcomes := v_outcomes || jsonb_build_object('name', v_name, 'uid', v_uid, 'outcome', 'updated existing');
      end if;
    else
      -- link a directory employee by exact name (same company preferred)
      select e.id into v_emp from public.employee e
        where lower(e.full_name) = lower(v_name)
        order by (case when e.company_name = v_company.name then 0 else 1 end), e.full_name
        limit 1;
      insert into public.icp_tracking_record (
        company_id, company_name, employee_id, employee_name, arabic_name,
        unified_number, profession, nationality, actual_icp_expiry_date,
        icp_status, tracking_status, created_by
      ) values (
        v_company_id, v_company.name, v_emp, v_name,
        nullif(btrim(coalesce(v_row->>'arabic_name', '')), ''),
        v_uid,
        nullif(btrim(coalesce(v_row->>'profession', '')), ''),
        nullif(btrim(coalesce(v_row->>'nationality', '')), ''),
        nullif(v_row->>'actual_icp_expiry_date', '')::date,
        nullif(btrim(coalesce(v_row->>'icp_status', '')), ''),
        'pending', auth.uid()
      );
      v_created := v_created + 1;
      v_outcomes := v_outcomes || jsonb_build_object('name', v_name, 'uid', v_uid, 'outcome', 'created');
    end if;
  end loop;

  insert into public.icp_import_batch (
    company_id, company_name, source, imported_by, total_detected,
    successful, updated, skipped, failed, source_text, results_json
  ) values (
    v_company_id, v_company.name, v_source, auth.uid(),
    jsonb_array_length(p_payload->'rows'),
    v_created, v_updated, v_skipped, v_failed,
    coalesce(p_payload->>'raw_text', ''), v_outcomes::text
  ) returning * into v_batch;

  return jsonb_build_object(
    'created', v_created, 'updated', v_updated, 'skipped', v_skipped, 'failed', v_failed,
    'batch', jsonb_build_object(
      'id', v_batch.id, 'company_id', v_batch.company_id, 'company_name', v_batch.company_name,
      'source', v_batch.source,
      'imported_by_name', (select coalesce(name, email) from public.profiles where id = v_batch.imported_by),
      'imported_at', v_batch.imported_at, 'total_detected', v_batch.total_detected,
      'successful', v_batch.successful, 'updated', v_batch.updated, 'skipped', v_batch.skipped,
      'failed', v_batch.failed, 'source_text', v_batch.source_text, 'results_json', v_batch.results_json
    )
  );
end; $$;

-- ---------------------------------------------------------------------------
-- 6. list_icp_import_batches / list_icp_appointments / list_icp_history
-- ---------------------------------------------------------------------------
create or replace function public.list_icp_import_batches()
returns jsonb language sql stable
security definer set search_path = public
as $$
  select coalesce(jsonb_agg(payload order by imported_at desc), '[]'::jsonb)
  from (
    select jsonb_build_object(
        'id', b.id, 'company_id', b.company_id, 'company_name', b.company_name,
        'source', b.source,
        'imported_by_name', (select coalesce(name, email) from public.profiles where id = b.imported_by),
        'imported_at', b.imported_at, 'total_detected', b.total_detected,
        'successful', b.successful, 'updated', b.updated, 'skipped', b.skipped,
        'failed', b.failed, 'source_text', b.source_text, 'results_json', b.results_json
      ) as payload, b.imported_at
    from public.icp_import_batch b
    where public.has_menu_permission('legal_docs')
  ) rows;
$$;

create or replace function public.list_icp_appointments(p_record_id uuid default null)
returns jsonb language sql stable
security definer set search_path = public
as $$
  select coalesce(jsonb_agg(payload order by booked_at desc), '[]'::jsonb)
  from (
    select jsonb_build_object(
        'id', a.id, 'record_id', a.record_id,
        'appointment_date', to_char(a.appointment_date, 'YYYY-MM-DD'),
        'booked_at', a.booked_at,
        'booked_by_name', (select coalesce(name, email) from public.profiles where id = a.booked_by),
        'previous_appointment_date', to_char(a.previous_appointment_date, 'YYYY-MM-DD'),
        'status', a.status, 'cancellation_reason', a.cancellation_reason, 'notes', a.notes
      ) as payload, a.booked_at
    from public.icp_appointment a
    where public.has_menu_permission('legal_docs')
      and (p_record_id is null or a.record_id = p_record_id)
  ) rows;
$$;

create or replace function public.list_icp_history(p_record_id uuid default null)
returns jsonb language sql stable
security definer set search_path = public
as $$
  select coalesce(jsonb_agg(payload order by changed_at desc), '[]'::jsonb)
  from (
    select jsonb_build_object(
        'id', h.id, 'record_id', h.record_id, 'employee_name', h.employee_name,
        'summary', h.summary,
        'changed_by_name', (select coalesce(name, email) from public.profiles where id = h.changed_by),
        'changed_at', h.changed_at
      ) as payload, h.changed_at
    from public.icp_history h
    where public.has_menu_permission('legal_docs')
      and (p_record_id is null or h.record_id = p_record_id)
  ) rows;
$$;

-- ---------------------------------------------------------------------------
-- 7. icp_process_notifications — the hourly engine (PRD §7). One in-app
--    notification per record × recipient × hour; the cycle-key PK makes
--    duplicate scheduler runs harmless. Eligibility is EXACTLY:
--    actual expiry present AND current_date >= actual-5 AND current_date <
--    actual AND status NOT IN (appointment_taken, emirates_id_received,
--    cancelled). Callable by the secret-protected cron route (service role)
--    or by an authenticated user with Legal / Documentation access.
-- ---------------------------------------------------------------------------
create or replace function public.icp_process_notifications()
returns integer language plpgsql volatile
security definer set search_path = public
as $$
declare
  v_count int := 0;
  v_cycle text;
  v_rec record;
  v_profile public.profiles;
begin
  -- service role (cron route) passes; authenticated users need the menu
  if auth.uid() is not null and not public.has_menu_permission('legal_docs') then
    raise exception 'Access denied';
  end if;

  for v_rec in
    select r.*, coalesce(c.name, r.company_name) as cname
    from public.icp_tracking_record r
    left join public.company c on c.id = r.company_id
    where r.actual_icp_expiry_date is not null
      and current_date >= (r.actual_icp_expiry_date - 5)
      and current_date < r.actual_icp_expiry_date
      and r.tracking_status not in ('appointment_taken','emirates_id_received','cancelled')
  loop
    for v_profile in
      select p.* from public.profiles p
      where p.role = 'super_admin'
         or exists (select 1 from public.menu_permission mp
                    where mp.profile_id = p.id and mp.menu_key = 'legal_docs' and mp.allowed)
    loop
      v_cycle := 'icp:' || v_rec.id || ':' || v_profile.id || ':'
                 || to_char(now(), 'YYYYMMDDHH24');
      begin
        insert into public.icp_notification_log (id, record_id, profile_id, cycle_key, delivered_at)
        values (v_cycle, v_rec.id, v_profile.id, v_cycle, now());
      exception when unique_violation then
        continue; -- this hourly cycle was already delivered
      end;
      insert into public.notification (profile_id, title, message, type)
      values (
        v_profile.id,
        'ICP expiring — ' || v_rec.employee_name,
        'UID ' || nullif(v_rec.unified_number, '') || ' · ' || v_rec.cname
        || coalesce(' · ' || v_rec.branch_name, '')
        || ' — actual ICP expiry ' || to_char(v_rec.actual_icp_expiry_date, 'YYYY-MM-DD')
        || ', alerts began ' || to_char(v_rec.calculated_expiry_date, 'YYYY-MM-DD')
        || ' (expiry − 5 days). Status: ' || replace(initcap(replace(v_rec.tracking_status, '_', ' ')), ' ', ' ')
        || '. Open Legal / Documentation → ICP Expiry to book the appointment.',
        'icp'
      );
      v_count := v_count + 1;
    end loop;
  end loop;
  return v_count;
end; $$;

-- ---------------------------------------------------------------------------
-- 8. grants (same blanket pattern as the base schema — anon gets nothing)
-- ---------------------------------------------------------------------------
revoke execute on all functions in schema public from anon;
grant execute on all functions in schema public to authenticated;
