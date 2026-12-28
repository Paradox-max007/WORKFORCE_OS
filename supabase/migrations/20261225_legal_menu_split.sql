-- ============================================================================
-- 20261225 — LEGAL/DOCUMENTATION MENU SPLIT (ICP Expiry + NOC sub-menus)
-- ----------------------------------------------------------------------------
-- The single Legal/Documentation sidebar menu became a DROPDOWN with two
-- separately-permissioned sub-menus:
--   • icp_expiry — the ICP expiry tracker (per-company sheets, bulk paste,
--     appointment workflow, advance alerts, exports, worker vault);
--   • noc        — the No Objection Certificate system (templates, branding,
--     guided creation, finalisation, dual-mode PDF).
-- A super admin toggles each one independently from Admin Management →
-- Manage Permissions.
--
-- This migration:
--   1. splits every stored legal_docs permission row into BOTH new keys
--      (an explicit new-key row always wins), then removes the legacy rows;
--   2. re-gates every RPC that guarded on has_menu_permission('legal_docs'):
--      ICP functions → 'icp_expiry', NOC functions → 'noc', and the shared
--      legal_document sheet functions → either key (they only enrich the
--      Leave Requests / Notifications employee-info blocks).
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. Split the stored permission rows
-- ---------------------------------------------------------------------------
insert into public.menu_permission (profile_id, menu_key, allowed)
select mp.profile_id, k.new_key, true
from public.menu_permission mp
cross join (values ('icp_expiry'), ('noc')) as k(new_key)
where mp.menu_key = 'legal_docs' and mp.allowed
on conflict (profile_id, menu_key) do nothing;

-- legacy rows are consumed — the two new toggles are now authoritative
delete from public.menu_permission where menu_key = 'legal_docs';

-- ---------------------------------------------------------------------------
-- 2. ICP tracker RPCs — gated on icp_expiry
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
    where public.has_menu_permission('icp_expiry')
  ) rows;
$$;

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
  if not public.has_menu_permission('icp_expiry') then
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

create or replace function public.delete_icp_record(p_id uuid)
returns void language plpgsql volatile
security definer set search_path = public
as $$
begin
  if not public.has_menu_permission('icp_expiry') then
    raise exception 'Access denied';
  end if;
  if not exists (select 1 from public.icp_tracking_record where id = p_id) then
    raise exception 'Record not found';
  end if;
  delete from public.icp_tracking_record where id = p_id;
end; $$;

-- import_icp_records — smart-date dedup version (20261222), re-gated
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
  v_in_date date;
  v_dup public.icp_tracking_record;
  v_emp uuid;
  v_created int := 0;
  v_updated int := 0;
  v_skipped int := 0;
  v_failed int := 0;
  v_outcomes jsonb := '[]'::jsonb;
  v_batch public.icp_import_batch;
begin
  if not public.has_menu_permission('icp_expiry') then
    raise exception 'Access denied';
  end if;

  select * into v_company from public.company where id = v_company_id;
  if v_company.id is null then raise exception 'Company not found'; end if;

  for v_row in select * from jsonb_array_elements(p_payload->'rows') loop
    v_name := btrim(coalesce(v_row->>'employee_name', ''));
    v_uid  := btrim(coalesce(v_row->>'unified_number', ''));
    v_in_date := nullif(btrim(coalesce(v_row->>'actual_icp_expiry_date', '')), '')::date;

    if v_name = '' or (v_row->'errors')::text <> '[]'::text then
      v_failed := v_failed + 1;
      v_outcomes := v_outcomes || jsonb_build_object('name', v_name, 'uid', v_uid, 'outcome', 'failed');
      continue;
    end if;

    -- duplicate = same company sheet + same UID + same name (case/space-insensitive)
    select * into v_dup from public.icp_tracking_record
      where company_id = v_company_id
        and v_uid <> ''
        and btrim(unified_number) = v_uid
        and lower(btrim(employee_name)) = lower(v_name);

    if v_dup.id is not null then
      if v_in_date is not null
         and (v_dup.actual_icp_expiry_date is null or v_dup.actual_icp_expiry_date <> v_in_date) then
        -- ONLY the expiry date changes — calculated_expiry_date is generated,
        -- every workflow field (appointment, branch, class, expenses) stays
        update public.icp_tracking_record set
          actual_icp_expiry_date = v_in_date,
          updated_at             = now()
        where id = v_dup.id;
        insert into public.icp_history (record_id, employee_name, summary, changed_by)
        values (
          v_dup.id, v_name,
          case when v_dup.actual_icp_expiry_date is null
            then 'ICP import set the expiry date to ' || to_char(v_in_date, 'YYYY-MM-DD') || ' (was empty) — no other field changed'
            else 'ICP import updated the expiry date ' || to_char(v_dup.actual_icp_expiry_date, 'YYYY-MM-DD')
                 || ' → ' || to_char(v_in_date, 'YYYY-MM-DD') || ' (latest pasted date) — no other field changed'
          end,
          auth.uid()
        );
        v_updated := v_updated + 1;
        v_outcomes := v_outcomes || jsonb_build_object(
          'name', v_name, 'uid', v_uid,
          'outcome', case when v_dup.actual_icp_expiry_date is null then 'expiry date added' else 'expiry date updated' end
        );
      else
        v_skipped := v_skipped + 1;
        v_outcomes := v_outcomes || jsonb_build_object(
          'name', v_name, 'uid', v_uid,
          -- inside this branch a non-null v_in_date can only equal the
          -- existing date; a null paste date is always "no new expiry date"
          'outcome', case when v_in_date is not null
            then 'skipped — same expiry date'
            else 'skipped — no new expiry date'
          end
        );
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
        v_in_date,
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
    where public.has_menu_permission('icp_expiry')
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
    where public.has_menu_permission('icp_expiry')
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
    where public.has_menu_permission('icp_expiry')
      and (p_record_id is null or h.record_id = p_record_id)
  ) rows;
$$;

-- hourly engine — recipients are now the icp_expiry permission holders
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
  if auth.uid() is not null and not public.has_menu_permission('icp_expiry') then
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
                    where mp.profile_id = p.id and mp.menu_key = 'icp_expiry' and mp.allowed)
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
        || '. Open Legal/Documentation → ICP Expiry to book the appointment.',
        'icp'
      );
      v_count := v_count + 1;
    end loop;
  end loop;
  return v_count;
end; $$;

-- ---------------------------------------------------------------------------
-- 3. Shared legal_document sheet RPCs — the per-company visa sheets that
--    enrich the Leave Requests / Notifications employee-info blocks. They
--    follow EITHER legal sub-menu: an admin granted ICP Expiry or NOC keeps
--    the enrichment exactly as the old legal_docs grant did.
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
  if not (public.has_menu_permission('icp_expiry') or public.has_menu_permission('noc')) then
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

create or replace function public.delete_legal_document(p_id uuid)
returns void language plpgsql volatile
security definer set search_path = public
as $$
begin
  if not (public.has_menu_permission('icp_expiry') or public.has_menu_permission('noc')) then
    raise exception 'Access denied';
  end if;
  if not exists (select 1 from public.legal_document where id = p_id) then
    raise exception 'Record not found';
  end if;
  delete from public.legal_document where id = p_id;
end; $$;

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
    where public.has_menu_permission('icp_expiry') or public.has_menu_permission('noc')
  ) rows;
$$;

-- ---------------------------------------------------------------------------
-- 4. NOC system RPCs — gated on noc
-- ---------------------------------------------------------------------------
create or replace function public.list_noc_templates()
returns jsonb language sql stable
security definer set search_path = public
as $$
  select coalesce(jsonb_agg(public.noc_template_json(t) order by t.name), '[]'::jsonb)
  from public.noc_template t
  where public.has_menu_permission('noc');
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
  if not public.has_menu_permission('noc') then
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
    and public.has_menu_permission('noc');
$$;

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
    and public.has_menu_permission('noc');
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
  if not public.has_menu_permission('noc') then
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

create or replace function public.delete_noc_company_asset(p_id uuid)
returns void language plpgsql
security definer set search_path = public
as $$
declare
  v_asset public.noc_company_asset;
begin
  if not public.has_menu_permission('noc') then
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

create or replace function public.list_noc_records()
returns jsonb language sql stable
security definer set search_path = public
as $$
  select coalesce(jsonb_agg(public.noc_record_json(r)
    order by coalesce(r.finalised_at, r.created_at) desc), '[]'::jsonb)
  from public.noc_record r
  where public.has_menu_permission('noc');
$$;

create or replace function public.get_noc_record(p_id uuid)
returns jsonb language plpgsql stable
security definer set search_path = public
as $$
declare
  v_rec public.noc_record;
begin
  select * into v_rec from public.noc_record where id = p_id;
  if v_rec.id is null or not public.has_menu_permission('noc') then
    raise exception 'NOC record not found';
  end if;
  return public.noc_record_json(v_rec);
end;
$$;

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
  if not public.has_menu_permission('noc') then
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
  if not public.has_menu_permission('noc') then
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

create or replace function public.duplicate_noc(p_id uuid)
returns jsonb language plpgsql
security definer set search_path = public
as $$
declare
  v_src public.noc_record;
  v_new_id uuid;
begin
  if not public.has_menu_permission('noc') then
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
  if not public.has_menu_permission('noc') then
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
    and public.has_menu_permission('noc');
$$;

-- ---------------------------------------------------------------------------
-- 5. Grants (same blanket pattern as the base schema — anon gets nothing)
-- ---------------------------------------------------------------------------
revoke execute on all functions in schema public from anon;
grant execute on all functions in schema public to authenticated;
