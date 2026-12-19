-- ============================================================================
-- PULSE Workforce OS — Migration 2026-12-19b: Explicit employee branch
-- ----------------------------------------------------------------------------
-- The Add / Edit Employee form has a Branch picker. Until now it only
-- narrowed the site list — the employee's displayed branch was ALWAYS the
-- branch of their current site, so editing the branch never stuck.
--
-- This migration gives the employee an EXPLICIT branch:
--   1. employee.branch_id (nullable, FK → branch) — set from the form and
--      saved on every create / edit;
--   2. create_employee / update_employee persist branch_id from the jsonb
--      payload (update semantics: a MISSING key keeps the stored value, so
--      the site-move helpers never wipe a branch; null clears it);
--   3. listEmployees / listCancelledEmployees (prod-api.ts) prefer the
--      explicit branch and fall back to the current site's branch.
--
-- Fully idempotent — safe to run any number of times.
-- Run in the Supabase SQL editor (or psql) against the project database.
-- ============================================================================

-- 1. the column + lookup index
alter table public.employee add column if not exists branch_id uuid references public.branch(id);
create index if not exists idx_employee_branch on public.employee(branch_id) where branch_id is not null;

-- 2. create_employee — persist the picked branch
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

  if v_is_leader and v_leader_site is not null then
    select * into conflicting from public.employee
      where is_team_leader and team_leader_site_id = v_leader_site and status <> 'deleted' limit 1;
    if conflicting.id is not null then
      raise exception 'Another employee (%) is already the team leader of this site', conflicting.full_name;
    end if;
  end if;

  insert into public.employee (
    full_name, employee_code, nationality, date_of_birth, phone, email, address,
    emergency_contact, position, join_date, company_name, passport_number, passport_status,
    id_number, id_status, current_site_id, branch_id, rating, status, photo, is_team_leader, team_leader_site_id,
    camp_id, camp_block, camp_room, opening_hours, trade_id, salary_role
  ) values (
    btrim(v_payload->>'full_name'), coalesce(v_code, public.next_employee_code()),
    nullif(v_payload->>'nationality',''), (v_payload->>'date_of_birth')::date,
    nullif(v_payload->>'phone',''), nullif(v_payload->>'email',''), nullif(v_payload->>'address',''),
    nullif(v_payload->>'emergency_contact',''), nullif(v_payload->>'position',''),
    (v_payload->>'join_date')::date, nullif(v_payload->>'company_name',''),
    nullif(v_payload->>'passport_number',''), nullif(v_payload->>'passport_status',''),
    nullif(v_payload->>'id_number',''), nullif(v_payload->>'id_status',''),
    v_site, v_branch, 5.0, 'active', nullif(v_payload->>'photo',''), v_is_leader, v_leader_site, v_camp,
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

-- 3. update_employee — a MISSING branch_id key keeps the stored branch (the
--    site-move helpers omit it); null CLEARS it back to the site's branch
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

  if v_is_leader and v_leader_site is not null then
    select * into conflicting from public.employee
      where is_team_leader and team_leader_site_id = v_leader_site
        and status <> 'deleted' and id <> p_id limit 1;
    if conflicting.id is not null then
      raise exception 'Another employee (%) is already the team leader of this site', conflicting.full_name;
    end if;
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
