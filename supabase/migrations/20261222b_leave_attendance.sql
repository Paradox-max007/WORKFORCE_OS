-- ============================================================================
-- 20261222b — Approved-leave guard on attendance marking + ON LEAVE status
-- ----------------------------------------------------------------------------
-- An APPROVED leave application now drives two things (mirroring the client
-- engine in src/lib/leave.ts):
--
--   1. The employee's DISPLAYED status becomes ON LEAVE from the leave's
--      start date until its end date. This is COMPUTED client-side on every
--      employee read (listEmployees folds the approved leaves) — nothing is
--      stored, so the status appears exactly on the leave's first day and
--      reverts to Active the day after the leave ends. No RPC change needed.
--
--   2. Every day covered by an approved leave is NOT markable: the
--      attendance sheet renders the leave run as ONE merged, non-editable
--      "ON LEAVE · LEAVE-XXXXXXXX" cell. mark_attendance now refuses any
--      value on a covered day (clearing included — the ON LEAVE cell is the
--      source of truth for that day), and bulk_mark_attendance SKIPS covered
--      entries instead of failing the whole batch.
-- ============================================================================

create or replace function public.mark_attendance(
  p_employee_id uuid, p_date date, p_value text default null
)
returns public.attendance language plpgsql
security definer set search_path = public
as $$
declare
  result public.attendance;
  prev public.attendance;
  v_hours numeric := null;
  v_status text;
  v_note text := null;
  ot_delta numeric := 0;
  walk date;
  absent_dates date[] := array[p_date];
  v_emp_site uuid;
  v_trimmed text;
  v_leave public.leave_request;
begin
  if not public.has_menu_permission('attendance') and not public.has_menu_permission('employees') then
    raise exception 'Access denied';
  end if;

  -- approved leave covers this day → the sheet shows a merged ON LEAVE cell
  -- (with the leave reference); the day is not markable, not even clearable
  select * into v_leave from public.leave_request
    where employee_id = p_employee_id
      and status = 'approved'
      and is_hidden = false
      and p_date between start_date and end_date
    limit 1;
  if v_leave.id is not null then
    raise exception 'This employee is on approved leave (%) on this date — the day is marked ON LEAVE automatically and cannot be edited',
      'LEAVE-' || upper(replace(v_leave.id::text, '-', ''));
  end if;

  -- site-scoped marking is DATE-EFFECTIVE: normal admins may only mark days
  -- the employee belonged to one of their assigned sites on (an employee
  -- moved mid-month stays markable at the old site for the days before the
  -- move and at the new site afterwards). Idle days remain super-admin only.
  select public.emp_site_on_date(p_employee_id, p_date) into v_emp_site;
  if not public.is_super_admin() then
    if v_emp_site is null then
      raise exception 'This employee has no site on this date — only super admins can mark idle employees';
    end if;
    if not exists (
      select 1 from public.admin_site where profile_id = auth.uid() and site_id = v_emp_site
    ) then
      raise exception 'Access denied — you can only mark attendance for your assigned sites';
    end if;
  end if;

  -- parse the cell value
  v_trimmed := btrim(coalesce(p_value, ''));
  if v_trimmed = '' then
    -- cleared cell: remove the record entirely
    delete from public.attendance where employee_id = p_employee_id and date = p_date;
    return prev;
  elsif lower(v_trimmed) = 'a' then
    -- ONLY "A" marks a day absent — any other free text never does
    v_status := 'absent';
  else
    -- numeric → hours; anything else → free-text marker (present, no hours)
    begin
      v_hours := v_trimmed::numeric;
    exception when others then
      v_hours := null;
    end;
    if v_hours is not null then
      if v_hours < 0 or v_hours > 24 then
        raise exception 'Hours must be between 0 and 24';
      end if;
      v_status := 'present';
    else
      if length(v_trimmed) > 40 then
        raise exception 'Free-text markers are limited to 40 characters — only A counts as absent';
      end if;
      v_status := 'present';
      v_note := v_trimmed;
    end if;
  end if;

  select * into prev from public.attendance
    where employee_id = p_employee_id and date = p_date;
  if prev.id is not null then
    ot_delta := greatest(0, coalesce(v_hours,0) - 8) - greatest(0, coalesce(prev.hours,0) - 8);
  else
    ot_delta := greatest(0, coalesce(v_hours,0) - 8);
  end if;

  insert into public.attendance (employee_id, date, status, hours, note)
  values (p_employee_id, p_date, v_status,
          case when v_status = 'present' then v_hours else null end,
          v_note)
  on conflict (employee_id, date) do update set
    status = excluded.status,
    hours = excluded.hours,
    note = excluded.note
  returning * into result;

  -- rating: +/- 0.2 stars per overtime-hour delta (hours above 8/day)
  if ot_delta <> 0 then
    update public.employee set rating = public.clamp_rating(rating + 0.2 * ot_delta) where id = p_employee_id;
  end if;

  -- auto-warning: 3 consecutive absences (walking back, skipping Fridays)
  if v_status = 'absent' then
    walk := p_date - 1;
    while walk >= p_date - 7 loop
      if extract(isodow from walk) = 5 then walk := walk - 1; continue; end if;
      exit when not exists (
        select 1 from public.attendance
        where employee_id = p_employee_id and date = walk and status = 'absent' and not is_hidden
      );
      absent_dates := walk || absent_dates;
      walk := walk - 1;
    end loop;

    if array_length(absent_dates, 1) >= 3 then
      insert into public.warning (employee_id, reason, is_auto_generated, absent_dates, created_by)
      values (p_employee_id,
              'Auto-generated: ' || array_length(absent_dates,1) || ' consecutive absences detected (' ||
              (select string_agg(to_char(d,'YYYY-MM-DD'), ', ') from unnest(absent_dates) d) || ')',
              true, to_jsonb(absent_dates), auth.uid());
      update public.employee set rating = public.clamp_rating(rating - 0.5) where id = p_employee_id;
      perform public.notify_super_admins(
        'Auto-Generated Warning',
        (select full_name || ' (' || employee_code || ') was absent 3+ consecutive days' from public.employee where id = p_employee_id),
        'warning'
      );
    end if;
  end if;

  return result;
end; $$;

-- Bulk day entry: same engine per entry, but approved-leave days are SKIPPED
-- (the sheet shows their merged ON LEAVE cell) instead of failing the batch.
create or replace function public.bulk_mark_attendance(p_entries jsonb)
returns integer language plpgsql
security definer set search_path = public
as $$
declare
  entry jsonb;
  v_emp uuid;
  v_date date;
  v_value text;
  applied integer := 0;
begin
  if not public.has_menu_permission('attendance') and not public.has_menu_permission('employees') then
    raise exception 'Access denied';
  end if;

  if p_entries is null or jsonb_typeof(p_entries) <> 'array' then
    raise exception 'p_entries must be a JSON array';
  end if;

  for entry in select * from jsonb_array_elements(p_entries) loop
    v_emp := null; v_date := null; v_value := null;
    begin
      v_emp := (entry->>'employee_id')::uuid;
      v_date := (entry->>'date')::date;
      v_value := entry->>'value';
    exception when others then
      raise exception 'Invalid bulk entry: %', entry::text;
    end;

    if v_emp is null or v_date is null then
      raise exception 'Invalid bulk entry (missing employee_id or date): %', entry::text;
    end if;

    -- approved-leave days are never markable — skip instead of failing
    if exists (
      select 1 from public.leave_request
      where employee_id = v_emp
        and status = 'approved'
        and is_hidden = false
        and v_date between start_date and end_date
    ) then
      continue;
    end if;

    perform public.mark_attendance(v_emp, v_date, v_value);
    applied := applied + 1;
  end loop;

  return applied;
end; $$;
