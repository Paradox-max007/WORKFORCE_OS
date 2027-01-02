-- ============================================================================
-- 20270105 — ICP ID PRINTED status + restore the fee columns + conflict fixes
-- ----------------------------------------------------------------------------
-- Three things this migration ships:
--
-- 1. NEW TRACKING STATUS 'id_printed' ("ID Printed") — the ID card was
--    printed at ICP but is not in hand yet. Workflow semantics:
--      • appointment_taken  → OUT of every Due / Pending bucket (only
--        pending + on_hold rows stay due);
--      • id_printed and emirates_id_received → the process is FINISHED
--        (completed_at stamped, reminders stop, sort priority 5). A record
--        is only "completed" once the card is PRINTED or RECEIVED.
--    The check constraint, save_icp_record, list_icp_records and
--    process_icp_notifications all learn the new status.
--
-- 2. RESTORES the ICP fee / fines columns that the 20261225 menu-split
--    migration accidentally dropped when it recreated the ICP RPCs from the
--    pre-fees bodies: list_icp_records now returns icp_fee + fines again and
--    save_icp_record persists them, recomputing TOTAL EXPENSES server-side
--    (ILOE + WHI + ICP fee + FINES — a client-sent total is ignored, exactly
--    like the 20261219 behaviour). Nationality status-wording stripping is
--    back on every save too.
--
-- 3. SOFTENS the optimistic-concurrency dead end: the RPC keeps refusing a
--    save whose expected_updated_at is stale (real cross-user protection),
--    but the client now AUTO-RECOVERS — it refetches the row, re-applies the
--    user's edited fields on top and retries once (see the tracker page /
--    record dialog). The raised sentence is kept verbatim so the client can
--    recognise it.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. widen the tracking_status check constraint with 'id_printed'
-- ---------------------------------------------------------------------------
alter table public.icp_tracking_record
  drop constraint if exists icp_tracking_record_tracking_status_check;
alter table public.icp_tracking_record
  add constraint icp_tracking_record_tracking_status_check
  check (tracking_status in ('pending','appointment_taken','id_printed',
                             'emirates_id_received','cancelled','on_hold'));

-- ---------------------------------------------------------------------------
-- 2. list_icp_records — fees back + id_printed sorts as resolved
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
        'icp_fee', r.icp_fee,
        'fines', r.fines,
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
      -- future 3 · no expiry 4 · resolved 5 (id_printed counts as resolved —
      -- the card exists, only collection is left)
      (case
        when r.tracking_status in ('id_printed','emirates_id_received','cancelled') then 5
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

-- ---------------------------------------------------------------------------
-- 3. save_icp_record — fees restored (total computed server-side), the
--    id_printed status allowed, completion stamped for id_printed OR
--    emirates_id_received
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
  -- fee components → the total is ALWAYS ILOE + WHI + ICP fee + FINES
  v_iloe numeric := nullif(p_payload->>'iloe', '')::numeric;
  v_whi numeric := nullif(p_payload->>'whi', '')::numeric;
  v_icp_fee numeric := nullif(p_payload->>'icp_fee', '')::numeric;
  v_fines numeric := nullif(p_payload->>'fines', '')::numeric;
  v_total numeric := case
    when nullif(p_payload->>'iloe', '')::numeric is null
     and nullif(p_payload->>'whi', '')::numeric is null
     and nullif(p_payload->>'icp_fee', '')::numeric is null
     and nullif(p_payload->>'fines', '')::numeric is null then null
    else coalesce(nullif(p_payload->>'iloe', '')::numeric, 0)
       + coalesce(nullif(p_payload->>'whi', '')::numeric, 0)
       + coalesce(nullif(p_payload->>'icp_fee', '')::numeric, 0)
       + coalesce(nullif(p_payload->>'fines', '')::numeric, 0)
  end;
  -- nationality without the ICP listing's trailing status wording
  v_nationality text := nullif(btrim(regexp_replace(
    btrim(coalesce(p_payload->>'nationality', '')),
    '(\s+(NEARLY|ALMOST|ABOUT|CLOSE|TO|EXPIRE|EXPIRES|EXPIRING|EXPIRY|EXPIRED|ACTIVE|USED|UNUSED|INACTIVE|CANCELLED|CANCELED|VALID|SUSPENDED|RENEW|RENEWAL|CANCEL|PENDING))+$',
    '', 'gi')), '');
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
  if v_status not in ('pending','appointment_taken','id_printed','emirates_id_received','cancelled','on_hold') then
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

    -- optimistic concurrency — the client auto-merges + retries on this
    -- sentence (tracker / record dialog, 2027-01-05), so it is only a hard
    -- failure when the retry itself contends again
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
      nationality            = v_nationality,
      actual_icp_expiry_date = nullif(p_payload->>'actual_icp_expiry_date', '')::date,
      icp_status             = nullif(btrim(coalesce(p_payload->>'icp_status', '')), ''),
      branch_id              = v_branch_id,
      branch_name            = coalesce(v_branch.name, null),
      class                  = nullif(btrim(coalesce(p_payload->>'class', '')), ''),
      tracking_status        = v_status,
      appointment_date       = v_appt_date,
      iloe                   = v_iloe,
      whi                    = v_whi,
      icp_fee                = v_icp_fee,
      fines                  = v_fines,
      icp_id                 = nullif(btrim(coalesce(p_payload->>'icp_id', '')), ''),
      total_expenses         = v_total,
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
    -- completion stamping — the process is FINISHED when the ID card is
    -- PRINTED or RECEIVED (set once; cleared when the status leaves them)
    if v_rec.tracking_status in ('id_printed', 'emirates_id_received') then
      update public.icp_tracking_record set completed_at = coalesce(completed_at, now()) where id = v_rec.id;
      if v_prev_status = 'appointment_taken' then
        insert into public.icp_appointment (record_id, appointment_date, booked_by, previous_appointment_date, status, notes)
        values (v_rec.id, coalesce(v_rec.appointment_date, v_prev_date, current_date), auth.uid(), v_prev_date,
                'completed',
                case v_rec.tracking_status
                  when 'id_printed' then 'ID card printed — process finished'
                  else 'Emirates ID received — process finished'
                end);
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
                    'appointment_date','iloe','whi','icp_fee','fines','icp_id','total_expenses');
    insert into public.icp_history (record_id, employee_name, summary, changed_by)
    values (v_rec.id, v_rec.employee_name,
            coalesce(nullif(v_summary, ''), 'Record saved (no field changes)'), auth.uid());
  else
    insert into public.icp_tracking_record (
      company_id, company_name, employee_id, employee_name, arabic_name,
      unified_number, profession, nationality, actual_icp_expiry_date, icp_status,
      branch_id, branch_name, class, tracking_status, appointment_date,
      iloe, whi, icp_fee, fines, icp_id, total_expenses, created_by
    ) values (
      v_company_id, v_company.name, v_employee_id, v_name,
      nullif(btrim(coalesce(p_payload->>'arabic_name', '')), ''),
      coalesce(btrim(coalesce(p_payload->>'unified_number', '')), ''),
      nullif(btrim(coalesce(p_payload->>'profession', '')), ''),
      v_nationality,
      nullif(p_payload->>'actual_icp_expiry_date', '')::date,
      nullif(btrim(coalesce(p_payload->>'icp_status', '')), ''),
      v_branch_id, coalesce(v_branch.name, null),
      nullif(btrim(coalesce(p_payload->>'class', '')), ''),
      v_status, v_appt_date,
      v_iloe, v_whi, v_icp_fee, v_fines,
      nullif(btrim(coalesce(p_payload->>'icp_id', '')), ''),
      v_total,
      auth.uid()
    ) returning * into v_rec;

    if v_rec.tracking_status = 'appointment_taken' and v_rec.appointment_date is not null then
      update public.icp_tracking_record
        set appointment_booked_by = auth.uid(), appointment_booked_at = now()
        where id = v_rec.id;
      insert into public.icp_appointment (record_id, appointment_date, booked_by, previous_appointment_date, status, notes)
      values (v_rec.id, v_rec.appointment_date, auth.uid(), null, 'booked', 'Status set to Appointment Taken');
    end if;
    if v_rec.tracking_status in ('id_printed', 'emirates_id_received') then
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
    'iloe', r.iloe, 'whi', r.whi, 'icp_fee', r.icp_fee, 'fines', r.fines,
    'icp_id', r.icp_id,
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
-- 4. process_icp_notifications — id_printed stops the reminders (the card
--    exists; only collection is left)
-- ---------------------------------------------------------------------------
create or replace function public.process_icp_notifications()
returns int language plpgsql volatile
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
      and r.tracking_status not in ('appointment_taken','id_printed','emirates_id_received','cancelled')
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
        -- coalesce the UID: a record without one must not NULL the whole
        -- concatenation (it used to abort the entire hourly engine)
        'UID ' || coalesce(nullif(v_rec.unified_number, ''), '—') || ' · ' || v_rec.cname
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
-- 5. grants (same blanket pattern — anon gets nothing)
-- ---------------------------------------------------------------------------
revoke execute on all functions in schema public from anon;
grant execute on all functions in schema public to authenticated;
