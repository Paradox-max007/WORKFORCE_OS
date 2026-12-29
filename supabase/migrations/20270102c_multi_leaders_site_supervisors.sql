-- ============================================================================
-- 20270102c — Multiple team leaders / supervisors per site (Sites page)
-- ----------------------------------------------------------------------------
-- The Sites page can now designate an employee as the site's TEAM LEADER or
-- SUPERVISOR directly from the crew list — and a site may have SEVERAL of
-- each:
--
--   • employee.is_site_supervisor + employee.supervisor_site_id — the new
--     SUPERVISOR designation (mirrors is_team_leader / team_leader_site_id);
--   • create_employee / update_employee accept both fields. update keeps the
--     stored designation when the key is MISSING in the payload (so the
--     employee form and site-move helpers never wipe it); sending
--     is_site_supervisor=false clears it;
--   • the SINGLE-team-leader conflict is REMOVED — multiple team leaders per
--     site are now allowed (the old "another employee is already the team
--     leader" error is gone);
--   • delete_site clears both designations for the deleted site;
--   • build_shared_sheet_snapshot: a shared digital sheet highlights the row
--     when the employee is the site's designated supervisor (explicit flag)
--     OR when the trade/position name still says "supervisor" (legacy
--     behaviour kept as a fallback).
--
-- Fully idempotent — safe to run any number of times.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. the designation columns (+ branch safety for pre-20261219b databases)
-- ---------------------------------------------------------------------------
alter table public.employee add column if not exists branch_id uuid references public.branch(id);
alter table public.employee add column if not exists is_site_supervisor boolean not null default false;
alter table public.employee add column if not exists supervisor_site_id uuid references public.site(id) on delete set null;

create index if not exists idx_employee_supervisor_site
  on public.employee(supervisor_site_id) where supervisor_site_id is not null;

comment on column public.employee.is_site_supervisor is
  'site SUPERVISOR designation (Sites page) — multiple supervisors per site allowed';
comment on column public.employee.supervisor_site_id is
  'the site this employee supervises (meaningful when is_site_supervisor)';

-- ---------------------------------------------------------------------------
-- 2. create_employee / update_employee — supervisor fields + NO single-leader
--    conflict (multiple team leaders / supervisors per site are allowed)
-- ---------------------------------------------------------------------------
-- 2a. create_employee
create or replace function public.create_employee(p_employee jsonb)
returns public.employee language plpgsql
security definer set search_path = public
as $$
declare result public.employee;
-- tolerate double-encoded payloads: an app build that sent JSON.stringify(p_employee)
-- delivers a jsonb STRING — unwrap it once, up front, so every `->>` below works
-- (declare defaults run before the body, so the unwrap must live HERE)
declare v_payload jsonb := case when jsonb_typeof(p_employee) = 'string'
                                 then (p_employee #>> '{}')::jsonb else p_employee end;
declare v_site uuid := nullif(v_payload->>'current_site_id','');
declare v_branch uuid := nullif(v_payload->>'branch_id','');
declare v_camp uuid := nullif(v_payload->>'camp_id','');
declare v_block text := nullif(btrim(coalesce(v_payload->>'camp_block','')), '');
declare v_room  text := nullif(btrim(coalesce(v_payload->>'camp_room','')), '');
declare v_leader_site uuid := nullif(v_payload->>'team_leader_site_id','');
declare v_is_leader boolean := coalesce((v_payload->>'is_team_leader')::boolean, false);
declare v_sup_site uuid := nullif(v_payload->>'supervisor_site_id','');
declare v_is_sup boolean := coalesce((v_payload->>'is_site_supervisor')::boolean, false);
-- historical opening balance: blank / missing / null → 0 (new employees)
declare v_opening numeric := coalesce(nullif(v_payload->>'opening_hours','')::numeric, 0);
-- manual employee ID: use it as-is; blank → auto-generate (PUL-YYYY-NNN)
declare v_code text := nullif(btrim(coalesce(v_payload->>'employee_code','')), '');
declare v_trade uuid := nullif(v_payload->>'trade_id','');
declare v_role text := coalesce(nullif(v_payload->>'salary_role',''), 'standard');
declare conflicting public.employee;
begin
  if not public.has_menu_permission('employees') then raise exception 'Access denied'; end if;

  if v_payload is null or jsonb_typeof(v_payload) <> 'object' then
    raise exception 'Invalid employee payload — expected a JSON object';
  end if;
  if coalesce(btrim(v_payload->>'full_name'), '') = '' then
    raise exception 'Full name is required';
  end if;
  if v_role not in ('standard','team_leader','supervisor') then
    raise exception 'Invalid salary role';
  end if;
  if v_trade is not null and not exists (select 1 from public.trades where id = v_trade and is_active) then
    raise exception 'The selected trade does not exist or is inactive';
  end if;

  if v_code is not null then
    select * into conflicting from public.employee
      where lower(employee_code) = lower(v_code) limit 1;
    if conflicting.id is not null then
      raise exception 'Employee ID "%" is already taken by % — use another ID or leave it blank to auto-generate', v_code, conflicting.full_name;
    end if;
  end if;

  if v_site is not null and not exists (select 1 from public.site where id = v_site and is_active) then
    raise exception 'The selected site does not exist or is inactive';
  end if;
  if v_branch is not null and not exists (select 1 from public.branch where id = v_branch) then
    raise exception 'The selected branch does not exist';
  end if;
  if v_camp is not null and not exists (select 1 from public.camp where id = v_camp and is_active) then
    raise exception 'The selected camp does not exist or is inactive';
  end if;
  if v_camp is null then
    v_block := null;
    v_room := null;
  end if;

  if v_opening < 0 or v_opening <> v_opening then
    raise exception 'Previous working hours cannot be negative';
  end if;
  if v_opening > 9999999999.99 then
    raise exception 'Previous working hours are unrealistically large';
  end if;

  insert into public.employee (
    full_name, employee_code, nationality, date_of_birth, phone, email, address,
    emergency_contact, position, join_date, company_name, passport_number, passport_status,
    id_number, id_status, current_site_id, branch_id, rating, status, photo, is_team_leader, team_leader_site_id,
    is_site_supervisor, supervisor_site_id,
    camp_id, camp_block, camp_room, opening_hours, trade_id, salary_role
  ) values (
    btrim(v_payload->>'full_name'), coalesce(v_code, public.next_employee_code()),
    nullif(v_payload->>'nationality',''), (v_payload->>'date_of_birth')::date,
    nullif(v_payload->>'phone',''), nullif(v_payload->>'email',''), nullif(v_payload->>'address',''),
    nullif(v_payload->>'emergency_contact',''), nullif(v_payload->>'position',''),
    (v_payload->>'join_date')::date, nullif(v_payload->>'company_name',''),
    nullif(v_payload->>'passport_number',''), nullif(v_payload->>'passport_status',''),
    nullif(v_payload->>'id_number',''), nullif(v_payload->>'id_status',''),
    v_site, v_branch, 5.0, 'active', nullif(v_payload->>'photo',''), v_is_leader, v_leader_site,
    v_is_sup, case when v_is_sup then v_sup_site else null end,
    v_camp,
    v_block, v_room, round(v_opening, 2), v_trade, v_role
  ) returning * into result;

  -- first salary assignment runs from the join date (or today when unknown)
  if v_trade is not null then
    insert into public.employee_salary_assignment (employee_id, trade_id, salary_role, effective_from, created_by)
    values (result.id, v_trade, v_role,
            coalesce(result.join_date, (now() at time zone 'Asia/Dubai')::date), auth.uid());
  end if;

  return result;
end; $$;

-- 2b. update_employee (missing supervisor keys keep the stored values)
create or replace function public.update_employee(p_id uuid, p_employee jsonb, p_effective_date date default null)
returns public.employee language plpgsql
security definer set search_path = public
as $$
declare result public.employee;
-- tolerate double-encoded payloads (see create_employee)
declare v_payload jsonb := case when jsonb_typeof(p_employee) = 'string'
                                 then (p_employee #>> '{}')::jsonb else p_employee end;
declare v_site uuid := nullif(v_payload->>'current_site_id','');
declare v_branch uuid := nullif(v_payload->>'branch_id','');
declare v_camp uuid := nullif(v_payload->>'camp_id','');
declare v_block text := nullif(btrim(coalesce(v_payload->>'camp_block','')), '');
declare v_room  text := nullif(btrim(coalesce(v_payload->>'camp_room','')), '');
declare v_leader_site uuid := nullif(v_payload->>'team_leader_site_id','');
declare v_is_leader boolean := coalesce((v_payload->>'is_team_leader')::boolean, false);
declare v_sup_site uuid := nullif(v_payload->>'supervisor_site_id','');
declare v_is_sup boolean := coalesce((v_payload->>'is_site_supervisor')::boolean, false);
declare v_opening numeric := nullif(v_payload->>'opening_hours','')::numeric;
declare v_trade uuid := nullif(v_payload->>'trade_id','');
declare v_role text := coalesce(nullif(v_payload->>'salary_role',''), 'standard');
declare v_prev_site uuid;
declare v_prev_opening numeric;
declare v_prev_trade uuid;
declare v_prev_role text;
declare v_eff date := coalesce(p_effective_date, (now() at time zone 'Asia/Dubai')::date);
declare conflicting public.employee;
begin
  if not public.has_menu_permission('employees') then raise exception 'Access denied'; end if;

  if v_payload is null or jsonb_typeof(v_payload) <> 'object' then
    raise exception 'Invalid employee payload — expected a JSON object';
  end if;
  if v_role not in ('standard','team_leader','supervisor') then
    raise exception 'Invalid salary role';
  end if;
  if v_trade is not null and not exists (select 1 from public.trades where id = v_trade) then
    raise exception 'The selected trade does not exist';
  end if;

  if v_site is not null and not exists (select 1 from public.site where id = v_site and is_active) then
    raise exception 'The selected site does not exist or is inactive';
  end if;
  if v_branch is not null and not exists (select 1 from public.branch where id = v_branch) then
    raise exception 'The selected branch does not exist';
  end if;
  if v_camp is not null and not exists (select 1 from public.camp where id = v_camp and is_active) then
    raise exception 'The selected camp does not exist or is inactive';
  end if;
  if v_camp is null then
    v_block := null;
    v_room := null;
  end if;

  select current_site_id, opening_hours, trade_id, salary_role
    into v_prev_site, v_prev_opening, v_prev_trade, v_prev_role
  from public.employee where id = p_id;

  if v_opening is not null then
    if v_opening < 0 or v_opening <> v_opening then
      raise exception 'Previous working hours cannot be negative';
    end if;
    if v_opening > 9999999999.99 then
      raise exception 'Previous working hours are unrealistically large';
    end if;
    if v_opening <> v_prev_opening and not public.is_super_admin() then
      raise exception 'Only super admins can adjust the historical opening balance';
    end if;
  end if;

  update public.employee set
    full_name         = coalesce(nullif(btrim(coalesce(v_payload->>'full_name','')), ''), public.employee.full_name),
    nationality       = nullif(v_payload->>'nationality',''),
    date_of_birth     = (v_payload->>'date_of_birth')::date,
    phone             = nullif(v_payload->>'phone',''),
    email             = nullif(v_payload->>'email',''),
    address           = nullif(v_payload->>'address',''),
    emergency_contact = nullif(v_payload->>'emergency_contact',''),
    position          = nullif(v_payload->>'position',''),
    join_date         = (v_payload->>'join_date')::date,
    company_name      = nullif(v_payload->>'company_name',''),
    passport_number   = nullif(v_payload->>'passport_number',''),
    passport_status   = nullif(v_payload->>'passport_status',''),
    id_number         = nullif(v_payload->>'id_number',''),
    id_status         = nullif(v_payload->>'id_status',''),
    current_site_id   = v_site,
    branch_id         = case when (v_payload ? 'branch_id')
                             then nullif(v_payload->>'branch_id','')::uuid
                             else public.employee.branch_id end,
    camp_id           = v_camp,
    camp_block        = v_block,
    camp_room         = v_room,
    photo             = nullif(v_payload->>'photo',''),
    is_team_leader    = v_is_leader,
    team_leader_site_id = case when v_is_leader then v_leader_site else null end,
    is_site_supervisor  = case when (v_payload ? 'is_site_supervisor')
                                then coalesce((v_payload->>'is_site_supervisor')::boolean, false)
                                else public.employee.is_site_supervisor end,
    supervisor_site_id  = case when (v_payload ? 'is_site_supervisor')
                                then (case when coalesce((v_payload->>'is_site_supervisor')::boolean, false)
                                           then nullif(v_payload->>'supervisor_site_id','')::uuid
                                           else null end)
                                else public.employee.supervisor_site_id end,
    opening_hours     = coalesce(round(v_opening, 2), public.employee.opening_hours),
    trade_id          = v_trade,
    salary_role       = v_role,
    updated_at        = now()
  where id = p_id returning * into result;

  -- log the site move (site → site, site → idle, idle → site)
  if v_prev_site is distinct from v_site then
    insert into public.site_transfer (employee_id, from_site_id, to_site_id, effective_date)
    values (p_id, v_prev_site, v_site, v_eff);
  end if;

  -- trade / salary-role change → replace the assignment from the effective
  -- date (old work keeps the old classification)
  if v_prev_trade is distinct from v_trade or v_prev_role is distinct from v_role then
    perform public.apply_employee_assignment(p_id, v_trade, v_role, v_eff);
  end if;

  return result;
end; $$;


-- ---------------------------------------------------------------------------
-- 3. delete_site — a deleted site ends every designation that pointed at it
-- ---------------------------------------------------------------------------
drop function if exists public.delete_site(uuid);

create or replace function public.delete_site(p_id uuid)
returns void language plpgsql
security definer set search_path = public
as $$
begin
  if not public.has_menu_permission('sites') then raise exception 'Access denied'; end if;
  update public.employee set current_site_id = null where current_site_id = p_id;
  update public.employee set is_team_leader = false, team_leader_site_id = null where team_leader_site_id = p_id;
  update public.employee set is_site_supervisor = false, supervisor_site_id = null where supervisor_site_id = p_id;
  delete from public.site where id = p_id;
end; $$;

grant execute on function public.delete_site(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- 4. shared digital sheets — designated supervisors highlight like the A4 paper
-- ---------------------------------------------------------------------------
create or replace function public.build_shared_sheet_snapshot(
  p_link_id uuid
)
returns jsonb language plpgsql
security definer set search_path = public
as $$
declare
  p_link public.attendance_share_link%rowtype;
  v_year int;
  v_month int;
  v_days int;
  v_first date;
  v_last date;
  v_employees jsonb := '[]'::jsonb;
  v_total_hours numeric := 0;
  v_total_absents int := 0;
begin
  select * into p_link from public.attendance_share_link where id = p_link_id;
  if p_link.id is null then
    raise exception 'Link not found';
  end if;

  v_year := (split_part(p_link.month_key, '-', 1))::int;
  v_month := (split_part(p_link.month_key, '-', 2))::int;
  v_days := extract(day from (make_date(v_year, v_month, 1) + interval '1 month - 1 day'))::int;
  v_first := make_date(v_year, v_month, 1);
  v_last := make_date(v_year, v_month, v_days);

  select coalesce(jsonb_agg(jsonb_build_object(
      'id', e.id, 'name', e.full_name, 'code', e.employee_code, 'trade', e.trade,
      'is_team_leader', e.is_team_leader, 'is_supervisor', e.is_supervisor,
      'cells', e.cells, 'markable', e.markable,
      'total_hours', e.total_hours, 'absents', e.absents)
    order by e.full_name), '[]'::jsonb)
  into v_employees
  from (
    select emp.id, emp.full_name,
      coalesce((select t.name from public.trades t where t.id = emp.trade_id), emp.position) as trade,
      emp.employee_code,
      (emp.is_team_leader and emp.team_leader_site_id = p_link.site_id) as is_team_leader,
      ( (emp.is_site_supervisor and emp.supervisor_site_id = p_link.site_id)
        or coalesce(coalesce((select t.name from public.trades t where t.id = emp.trade_id), emp.position), '') ilike '%supervisor%' )
        as is_supervisor,
      (select coalesce(jsonb_object_agg(to_char(a.date, 'YYYY-MM-DD'),
          case
            when a.status = 'absent' then 'A'
            when a.status = 'present' and a.hours is not null then a.hours::text
            when a.note is not null then a.note
            else ''
          end), '{}'::jsonb)
       from public.attendance a
       where a.employee_id = emp.id
         and a.date >= v_first and a.date <= v_last
         and not a.is_hidden) as cells,
      (select coalesce(jsonb_agg(to_char(d, 'YYYY-MM-DD') order by d), '[]'::jsonb)
       from generate_series(v_first, v_last, interval '1 day') d
       where public.emp_site_on_date(emp.id, d::date) = p_link.site_id) as markable,
      (select coalesce(sum(a.hours), 0) from public.attendance a
       where a.employee_id = emp.id and a.date >= v_first and a.date <= v_last
         and not a.is_hidden and a.hours is not null) as total_hours,
      (select count(*) from public.attendance a
       where a.employee_id = emp.id and a.date >= v_first and a.date <= v_last
         and not a.is_hidden and a.status = 'absent') as absents
    from public.employee emp
    where emp.status <> 'deleted'
      and exists (
        select 1 from generate_series(v_first, v_last, interval '1 day') d
        where public.emp_site_on_date(emp.id, d::date) = p_link.site_id
      )
  ) e;

  select coalesce(sum((emp->>'total_hours')::numeric), 0),
         coalesce(sum((emp->>'absents')::int), 0)
  into v_total_hours, v_total_absents
  from jsonb_array_elements(v_employees) emp;

  return jsonb_build_object(
    'saved_at', now(),
    'site_name', p_link.site_name,
    'client_name', (select s.client_name from public.site s where s.id = p_link.site_id),
    'project_name', coalesce(nullif((select s.project_name from public.site s where s.id = p_link.site_id), ''), p_link.site_name),
    'month_key', p_link.month_key,
    'year', v_year, 'month', v_month, 'days', v_days,
    'employees', v_employees,
    'totals', jsonb_build_object('hours', round(v_total_hours, 2), 'absents', v_total_absents));
end; $$;

revoke execute on function public.build_shared_sheet_snapshot(uuid) from public;
grant execute on function public.build_shared_sheet_snapshot(uuid) to authenticated;
