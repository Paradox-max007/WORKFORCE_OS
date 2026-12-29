-- ============================================================================
-- 20270104 — CUSTOM RATES (Trade / Deduction Management → Custom Rates tab)
-- ----------------------------------------------------------------------------
-- USER REQUEST:
--   A third tab next to Trades and Deductions: pick an employee (search by
--   name or ID), set MULTIPLE trades for them with CUSTOM hourly rates, full
--   CRUD. Every other employee keeps following the global trade rate grid.
--   A trade priced by a custom rate shows in the Salary Sheet with a UNIQUE
--   color (teal) never used anywhere else in the system.
--
-- MODEL:
--   employee_trade_rate — effective-dated PER-EMPLOYEE × TRADE flat hourly
--   rate override. A custom rate replaces the WHOLE role × tier grid for
--   that employee on that trade (standard/leader/supervisor, below/qualified
--   all price at the custom rate) and the payroll engine does NOT split the
--   day's hours at the qualification boundary — one line, custom rate.
--
--   Editing follows the same philosophy as trade_rate_history: a change
--   closes the previous period and starts a new one from the effective date,
--   so historical payroll is never silently re-priced. Deleting a card
--   end-dates the open period (yesterday) — past work keeps its price, the
--   employee rejoins the global grid from today.
--
-- RPCs:
--   employee_rate_on(emp, trade, date)      — the effective custom rate
--   list_employee_trade_rates(p_employee_id)— open periods (names resolved
--                                             client-side from scoped lists)
--   upsert_employee_trade_rate(...)         — add / change a rate card
--   delete_employee_trade_rate(...)         — remove a rate card (end-date)
--
-- RECREATED with the custom-rate branch (latest 20270102b bodies + changes):
--   calculate_employee_payroll  — custom rate first, single unsplit line,
--                                 lines carry is_custom_rate
--   payroll_upsert_employee     — stores is_custom_rate on payroll_salary_line
--   get_salary_sheet            — emits is_custom_rate on every line
--   get_employee_salary_eligibility — current_rate honours the custom rate,
--                                 adds has_custom_rate
--
-- Idempotent — safe to run any number of times.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. The table + the payroll line marker
-- ---------------------------------------------------------------------------
create table if not exists public.employee_trade_rate (
  id             uuid primary key default gen_random_uuid(),
  employee_id    uuid not null references public.employee(id) on delete cascade,
  trade_id       uuid not null references public.trades(id) on delete cascade,
  hourly_rate    numeric(10,2) not null check (hourly_rate >= 0),
  effective_from date not null,
  effective_to   date,
  created_by     uuid,
  created_at     timestamptz not null default now(),
  -- single-day periods (from = to) are valid: closing a rate that started
  -- TODAY ahead of a change effective TOMORROW yields from = to = today
  check (effective_to is null or effective_to >= effective_from)
);
create index if not exists idx_emp_trade_rate_lookup
  on public.employee_trade_rate(employee_id, trade_id, effective_from);

-- heal the constraint on databases that already created the table with the
-- stricter > version (single-day periods must be allowed)
do $$
begin
  alter table public.employee_trade_rate
    drop constraint if exists employee_trade_rate_check;
  alter table public.employee_trade_rate
    add constraint employee_trade_rate_check
    check (effective_to is null or effective_to >= effective_from);
exception
  when duplicate_object then null;
end $$;

-- salary data is RPC-only (same policy-free stance as trade_rate_history)
alter table public.employee_trade_rate enable row level security;

-- snapshot marker: this line was priced by a CUSTOM (per-employee) rate —
-- the Salary Sheet paints it teal. Existing rows default to false.
alter table public.payroll_salary_line
  add column if not exists is_custom_rate boolean not null default false;

-- live updates for the Custom Rates tab (own-write notifications also fire)
do $$
begin
  alter publication supabase_realtime add table public.employee_trade_rate;
exception
  when duplicate_object then null; -- already in publication
end $$;

-- ---------------------------------------------------------------------------
-- 2. Effective-dated lookup (custom rate for employee × trade on a date)
-- ---------------------------------------------------------------------------
create or replace function public.employee_rate_on(
  p_employee_id uuid, p_trade_id uuid, p_date date
) returns numeric language sql stable
security definer set search_path = public
as $$
  select r.hourly_rate
  from public.employee_trade_rate r
  where r.employee_id = p_employee_id
    and r.trade_id = p_trade_id
    and r.effective_from <= p_date
    and (r.effective_to is null or r.effective_to >= p_date)
  order by r.effective_from desc limit 1;
$$;

-- ---------------------------------------------------------------------------
-- 3. list_employee_trade_rates — the Custom Rates tab's card list.
--    Returns the ACTIVE periods (in force today — open OR capped by a
--    future-scheduled change — plus future-scheduled ones); names are NOT
--    embedded (the client resolves them from its permission-scoped employee
--    list — no cross-branch name leakage). p_employee_id null → everyone.
-- ---------------------------------------------------------------------------
create or replace function public.list_employee_trade_rates(
  p_employee_id uuid default null
) returns jsonb language plpgsql stable
security definer set search_path = public
as $$
begin
  if not public.has_menu_permission('trade_management') then
    raise exception 'Access denied';
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'id', r.id,
      'employee_id', r.employee_id,
      'trade_id', r.trade_id,
      'trade_name', t.name,
      'hourly_rate', r.hourly_rate,
      'effective_from', r.effective_from,
      'effective_to', r.effective_to,
      'created_at', r.created_at
    ) order by r.effective_from)
    from public.employee_trade_rate r
    join public.trades t on t.id = r.trade_id
    where (r.effective_to is null or r.effective_to >= current_date)
      and (p_employee_id is null or r.employee_id = p_employee_id)
  ), '[]'::jsonb);
end; $$;

-- ---------------------------------------------------------------------------
-- 4. upsert_employee_trade_rate — add a card / change a rate.
--    Same period semantics as update_trade_rates: a rate scheduled for
--    exactly this date replaces the old one, a strictly future-scheduled
--    rate caps the new period, and the currently open period closes the day
--    before the new effective date.
-- ---------------------------------------------------------------------------
create or replace function public.upsert_employee_trade_rate(
  p_employee_id uuid, p_trade_id uuid,
  p_hourly_rate numeric, p_effective_from date default null
) returns void language plpgsql volatile
security definer set search_path = public
as $$
declare
  v_actor text;
  v_eff date := coalesce(p_effective_from, current_date);
  v_cap date;
begin
  if not public.has_menu_permission('trade_management') then
    raise exception 'Access denied';
  end if;
  if not exists (select 1 from public.employee e
                 where e.id = p_employee_id and e.status <> 'deleted') then
    raise exception 'Employee not found';
  end if;
  if not exists (select 1 from public.trades where id = p_trade_id) then
    raise exception 'Trade not found';
  end if;
  if p_hourly_rate is null or p_hourly_rate < 0 then
    raise exception 'Hourly rate must be 0 or more';
  end if;
  if v_eff < current_date and not public.is_super_admin() then
    raise exception 'Only super admins can backdate custom rate changes';
  end if;

  select coalesce(name, email) into v_actor from public.profiles where id = auth.uid();

  -- a rate scheduled for exactly this date is replaced by the new one
  delete from public.employee_trade_rate
   where employee_id = p_employee_id
     and trade_id = p_trade_id
     and effective_from = v_eff;

  -- a strictly future-scheduled rate caps the new period (it wins from its date)
  select min(effective_from) - 1 into v_cap
    from public.employee_trade_rate
   where employee_id = p_employee_id
     and trade_id = p_trade_id
     and effective_from > v_eff;

  -- close the currently open period the day before the new effective date
  update public.employee_trade_rate
     set effective_to = v_eff - 1
   where employee_id = p_employee_id
     and trade_id = p_trade_id
     and effective_from < v_eff
     and (effective_to is null or effective_to >= v_eff);

  insert into public.employee_trade_rate (
    employee_id, trade_id, hourly_rate, effective_from, effective_to, created_by
  ) values (
    p_employee_id, p_trade_id, round(p_hourly_rate, 2), v_eff, v_cap, auth.uid()
  );

  insert into public.payroll_audit_log (period_id, action, actor_id, actor_name, details)
  values (null, 'custom_rate', auth.uid(), v_actor,
          'Custom rate ' || round(p_hourly_rate, 2) || ' AED/h for '
          || (select full_name from public.employee where id = p_employee_id)
          || ' — ' || (select name from public.trades where id = p_trade_id)
          || ' effective ' || v_eff
          || case when v_cap is not null then ' (until ' || v_cap || ')' else '' end);
end; $$;

-- ---------------------------------------------------------------------------
-- 5. delete_employee_trade_rate — remove the card.
--    Future-scheduled periods are deleted outright; a period already in
--    force is end-dated yesterday — historical payroll keeps its price and
--    the employee rejoins the GLOBAL rate grid from today.
-- ---------------------------------------------------------------------------
create or replace function public.delete_employee_trade_rate(
  p_employee_id uuid, p_trade_id uuid
) returns void language plpgsql volatile
security definer set search_path = public
as $$
declare
  v_actor text;
begin
  if not public.has_menu_permission('trade_management') then
    raise exception 'Access denied';
  end if;

  select coalesce(name, email) into v_actor from public.profiles where id = auth.uid();

  delete from public.employee_trade_rate
   where employee_id = p_employee_id
     and trade_id = p_trade_id
     and effective_from >= current_date;

  update public.employee_trade_rate
     set effective_to = current_date - 1
   where employee_id = p_employee_id
     and trade_id = p_trade_id
     and effective_from < current_date
     and effective_to is null;

  insert into public.payroll_audit_log (period_id, action, actor_id, actor_name, details)
  values (null, 'custom_rate', auth.uid(), v_actor,
          'Custom rate removed for '
          || (select full_name from public.employee where id = p_employee_id)
          || ' — ' || (select name from public.trades where id = p_trade_id)
          || ' (global rate grid applies from today; past payroll keeps its price)');
end; $$;

-- ---------------------------------------------------------------------------
-- 6. calculate_employee_payroll — latest (20270102b) body + the custom-rate
--    branch: when a custom rate is in force for (employee, trade, date) it
--    prices the WHOLE day as ONE line (no role × tier split, no tier-split
--    at the qualification boundary) and the line carries is_custom_rate.
-- ---------------------------------------------------------------------------
create or replace function public.calculate_employee_payroll(
  p_employee_id uuid, p_year int, p_month int
) returns jsonb language plpgsql stable
security definer set search_path = public
as $$
declare
  -- configurable qualification rule (site_settings → Salary Qualification)
  v_qual_hours int := public.salary_qual_hours();
  v_qual_months int := public.salary_qual_months();
  emp record;
  v_month_start date := make_date(p_year, p_month, 1);
  v_month_end   date := (make_date(p_year, p_month, 1) + interval '1 month' - interval '1 day')::date;
  v_six_month date;
  v_cum numeric;              -- lifetime hours BEFORE the current record
  v_opening numeric;
  v_total_hours numeric := 0;
  v_opening_lifetime numeric := 0;
  v_closing_lifetime numeric := 0;
  v_b numeric; v_q numeric;   -- below-threshold / qualified hours of the record
  v_day_qualified boolean;
  v_rate numeric;
  v_custom numeric;           -- per-employee custom rate in force that day
  v_assignment jsonb;
  v_trade_id uuid; v_role text; v_trade_name text;
  v_site_id uuid; v_site_name text;
  r record;
  v_lines jsonb := '[]'::jsonb;
  v_line jsonb;
  v_unrated numeric := 0;
  v_unassigned numeric := 0;
  v_gross numeric := 0;
begin
  if not public.has_menu_permission('salary_sheet')
     and not public.has_menu_permission('payroll') then
    raise exception 'Access denied';
  end if;

  select e.* into emp from public.employee e
  where e.id = p_employee_id and e.status <> 'deleted';
  if emp.id is null then raise exception 'Employee not found'; end if;

  v_opening := coalesce(emp.opening_hours, 0);
  v_six_month := (coalesce(emp.join_date, emp.created_at::date) + make_interval(months => v_qual_months))::date;
  v_cum := v_opening;

  for r in
    select a.date, a.hours, public.emp_site_on_date(p_employee_id, a.date) as site_id
    from public.attendance a
    where a.employee_id = p_employee_id
      and not a.is_hidden
      and a.hours is not null and a.hours > 0
      and a.date <= v_month_end          -- history after the month cannot affect cumulation
    order by a.date
  loop
    -- resolve trade & role for THAT date (effective-dated, historical)
    v_assignment := public.emp_trade_on_date(p_employee_id, r.date);
    v_trade_id := (v_assignment->>'trade_id')::uuid;
    v_role     := v_assignment->>'salary_role';

    -- tier split at the qualification point
    --   • whole-day qualified on/after the months anniversary (start of day)
    --   • mid-record split when the hours threshold is crossed
    --   • already >= threshold cumulative (incl. opening) → qualified
    v_day_qualified := (r.date >= v_six_month) or (v_cum >= v_qual_hours);
    if v_day_qualified then
      v_b := 0; v_q := r.hours;
    elsif v_cum + r.hours >= v_qual_hours then
      v_b := v_qual_hours - v_cum;        -- hours still below the threshold
      v_q := r.hours - v_b;               -- remainder at the qualified rate
    else
      v_b := r.hours; v_q := 0;
    end if;
    v_cum := v_cum + r.hours;

    if r.date < v_month_start then
      v_opening_lifetime := v_cum;        -- lifetime balance entering the month
    else
      v_total_hours := v_total_hours + r.hours;
      v_closing_lifetime := v_cum;

      if v_trade_id is null then
        v_unassigned := v_unassigned + r.hours;
      else
        -- NULL-safe lookups via SCALAR SUBQUERIES. The old
        -- "select … into" left the target NULL when no row matched (idle
        -- days with no site, or a since-deleted site/trade row) — the
        -- coalesce inside the select list never ran, and
        -- payroll_upsert_employee then crashed on the NOT NULL
        -- site_name_snapshot the moment such an employee got a trade.
        v_trade_name := coalesce((select t.name from public.trades t where t.id = v_trade_id), 'No trade');
        v_site_name  := coalesce((select s.name from public.site s where s.id = r.site_id), 'No site');

        -- CUSTOM RATE in force for this employee × trade on this date?
        -- It overrides the whole role × tier grid: ONE line for all the
        -- day's hours (the tier label reflects the day's qualification).
        v_custom := public.employee_rate_on(p_employee_id, v_trade_id, r.date);
        if v_custom is not null then
          v_line := jsonb_build_object(
            'site_id', r.site_id, 'site_name', v_site_name, 'date', r.date,
            'trade_id', v_trade_id, 'trade_name', v_trade_name,
            'salary_role', v_role,
            'experience_tier', case when v_day_qualified then 'qualified' else 'below_threshold' end,
            'hours', round(r.hours, 2), 'hourly_rate', v_custom,
            'gross_amount', round(r.hours * v_custom, 2),
            'is_custom_rate', true);
          v_lines := v_lines || v_line;
          v_gross := v_gross + (v_line->>'gross_amount')::numeric;
        else
          -- below-threshold segment
          if v_b > 0 then
            v_rate := public.trade_rate_on(v_trade_id, v_role, 'below_threshold', r.date);
            if v_rate is null then v_unrated := v_unrated + v_b;
            else
              v_line := jsonb_build_object(
                'site_id', r.site_id, 'site_name', v_site_name, 'date', r.date,
                'trade_id', v_trade_id, 'trade_name', v_trade_name,
                'salary_role', v_role, 'experience_tier', 'below_threshold',
                'hours', round(v_b, 2), 'hourly_rate', v_rate,
                'gross_amount', round(v_b * v_rate, 2),
                'is_custom_rate', false);
              v_lines := v_lines || v_line;
              v_gross := v_gross + (v_line->>'gross_amount')::numeric;
            end if;
          end if;
          -- qualified segment
          if v_q > 0 then
            v_rate := public.trade_rate_on(v_trade_id, v_role, 'qualified', r.date);
            if v_rate is null then v_unrated := v_unrated + v_q;
            else
              v_line := jsonb_build_object(
                'site_id', r.site_id, 'site_name', v_site_name, 'date', r.date,
                'trade_id', v_trade_id, 'trade_name', v_trade_name,
                'salary_role', v_role, 'experience_tier', 'qualified',
                'hours', round(v_q, 2), 'hourly_rate', v_rate,
                'gross_amount', round(v_q * v_rate, 2),
                'is_custom_rate', false);
              v_lines := v_lines || v_line;
              v_gross := v_gross + (v_line->>'gross_amount')::numeric;
            end if;
          end if;
        end if;
      end if;
    end if;
  end loop;

  if v_opening_lifetime = 0 then v_opening_lifetime := v_opening; end if;
  if v_closing_lifetime = 0 then v_closing_lifetime := v_opening_lifetime; end if;

  return jsonb_build_object(
    'employee_id',              p_employee_id,
    'total_hours',              round(v_total_hours, 2),
    'opening_lifetime_hours',   round(v_opening_lifetime, 2),
    'closing_lifetime_hours',   round(v_closing_lifetime, 2),
    'below_threshold_hours',    0,  -- filled by the aggregates below
    'qualified_hours',          0,
    'unrated_hours',            round(v_unrated, 2),
    'unassigned_hours',         round(v_unassigned, 2),
    'gross_salary',             round(v_gross, 2),
    'lines',                    v_lines
  );
end; $$;

-- ---------------------------------------------------------------------------
-- 7. payroll_upsert_employee — latest body + stores is_custom_rate on the
--    payroll_salary_line snapshot rows.
-- ---------------------------------------------------------------------------
create or replace function public.payroll_upsert_employee(
  p_period public.payroll_period, p_employee_id uuid
) returns void language plpgsql volatile
security definer set search_path = public
as $$
declare
  emp record;
  calc jsonb;
  v_pe public.payroll_employee;
  v_pe_id uuid;
  v_site jsonb;
  v_line jsonb;
  v_role_hours numeric;
  v_tier_hours numeric;
  v_site_row jsonb;
  v_key text;
  v_sites jsonb := '{}'::jsonb;   -- coalesced site key → aggregate object
  v_agg jsonb;
begin
  if not public.has_menu_permission('salary_sheet')
     and not public.has_menu_permission('payroll') then
    raise exception 'Access denied';
  end if;

  select e.*, t.name as trade_name into emp
  from public.employee e left join public.trades t on t.id = e.trade_id
  where e.id = p_employee_id and e.status <> 'deleted';
  if emp.id is null then return; end if;

  calc := public.calculate_employee_payroll(p_employee_id, p_period.year, p_period.month);

  -- aggregate lines into site buckets
  for v_line in select * from jsonb_array_elements(calc->'lines') loop
    v_key := coalesce(v_line->>'site_id', '__none__');
    v_agg := v_sites->v_key;
    if v_agg is null then
      v_agg := jsonb_build_object(
        'site_id', (v_line->'site_id'),
        'site_name', coalesce(v_line->>'site_name', 'No site'),
        'total_hours', 0, 'below_threshold_hours', 0, 'qualified_hours', 0,
        'standard_hours', 0, 'team_leader_hours', 0, 'supervisor_hours', 0,
        'gross_salary', 0, 'has_missing_rate', false);
    end if;
    v_agg := jsonb_set(v_agg, '{total_hours}',
      to_jsonb(round(((v_agg->>'total_hours')::numeric + (v_line->>'hours')::numeric), 2)));
    v_tier_hours := (v_line->>'hours')::numeric;
    v_agg := jsonb_set(v_agg, array[(v_line->>'experience_tier') || '_hours'],
      to_jsonb(round(((v_agg->((v_line->>'experience_tier') || '_hours'))::numeric + v_tier_hours), 2)));
    v_role_hours := (v_agg->((v_line->>'salary_role') || '_hours'))::numeric + v_tier_hours;
    v_agg := jsonb_set(v_agg, array[(v_line->>'salary_role') || '_hours'], to_jsonb(round(v_role_hours, 2)));
    v_agg := jsonb_set(v_agg, '{gross_salary}',
      to_jsonb(round(((v_agg->>'gross_salary')::numeric + (v_line->>'gross_amount')::numeric), 2)));
    v_sites := jsonb_set(v_sites, array[v_key], v_agg);
  end loop;

  -- unassigned/unrated hours still appear under "No site" so hours reconcile
  if (calc->>'unassigned_hours')::numeric > 0 or (calc->>'unrated_hours')::numeric > 0 then
    v_agg := v_sites->'__none__';
    if v_agg is null then
      v_agg := jsonb_build_object(
        'site_id', null, 'site_name', 'No site',
        'total_hours', 0, 'below_threshold_hours', 0, 'qualified_hours', 0,
        'standard_hours', 0, 'team_leader_hours', 0, 'supervisor_hours', 0,
        'gross_salary', 0, 'has_missing_rate', false);
    end if;
    v_agg := jsonb_set(v_agg, '{total_hours}', to_jsonb(round(
      (v_agg->>'total_hours')::numeric + (calc->>'unassigned_hours')::numeric + (calc->>'unrated_hours')::numeric, 2)));
    if (calc->>'unrated_hours')::numeric > 0 then
      v_agg := jsonb_set(v_agg, '{has_missing_rate}', 'true');
    end if;
    v_sites := jsonb_set(v_sites, array['__none__'], v_agg);
  end if;

  -- upsert the employee settlement row (adjustments preserved)
  insert into public.payroll_employee (
    payroll_period_id, employee_id,
    opening_lifetime_hours, closing_lifetime_hours,
    total_hours, unrated_hours, unassigned_hours, gross_salary,
    trade_id_snapshot, salary_role_snapshot, net_salary
  ) values (
    p_period.id, p_employee_id,
    (calc->>'opening_lifetime_hours')::numeric, (calc->>'closing_lifetime_hours')::numeric,
    (calc->>'total_hours')::numeric,
    (calc->>'unrated_hours')::numeric, (calc->>'unassigned_hours')::numeric,
    (calc->>'gross_salary')::numeric,
    emp.trade_id, emp.salary_role,
    (calc->>'gross_salary')::numeric
  )
  on conflict (payroll_period_id, employee_id) do update set
    opening_lifetime_hours = excluded.opening_lifetime_hours,
    closing_lifetime_hours = excluded.closing_lifetime_hours,
    total_hours            = excluded.total_hours,
    unrated_hours          = excluded.unrated_hours,
    unassigned_hours       = excluded.unassigned_hours,
    gross_salary           = excluded.gross_salary,
    trade_id_snapshot      = excluded.trade_id_snapshot,
    salary_role_snapshot   = excluded.salary_role_snapshot,
    net_salary             = excluded.gross_salary
                              - public.payroll_employee.advance
                              - public.payroll_employee.deduction,
    updated_at             = now()
  returning * into v_pe;
  v_pe_id := v_pe.id;

  -- refresh the pure-calculation children (site rows + lines)
  delete from public.payroll_employee_site where payroll_employee_id = v_pe_id;
  delete from public.payroll_salary_line  where payroll_employee_id = v_pe_id;

  for v_key in select jsonb_object_keys(v_sites) loop
    v_site_row := v_sites->v_key;
    insert into public.payroll_employee_site (
      payroll_employee_id, site_id, site_name_snapshot,
      total_hours, below_threshold_hours, qualified_hours,
      standard_hours, team_leader_hours, supervisor_hours,
      gross_salary, has_missing_rate, calculation_details
    ) values (
      v_pe_id,
      nullif(v_key, '__none__')::uuid,
      coalesce(v_site_row->>'site_name', 'No site'),
      (v_site_row->>'total_hours')::numeric,
      (v_site_row->>'below_threshold_hours')::numeric,
      (v_site_row->>'qualified_hours')::numeric,
      (v_site_row->>'standard_hours')::numeric,
      (v_site_row->>'team_leader_hours')::numeric,
      (v_site_row->>'supervisor_hours')::numeric,
      (v_site_row->>'gross_salary')::numeric,
      coalesce((v_site_row->>'has_missing_rate')::boolean, false),
      v_site_row
    );
  end loop;

  for v_line in select * from jsonb_array_elements(calc->'lines') loop
    insert into public.payroll_salary_line (
      payroll_employee_id, site_id, site_name_snapshot, attendance_date,
      trade_id, trade_name_snapshot, salary_role_snapshot, experience_tier,
      hours, hourly_rate, gross_amount, is_custom_rate
    ) values (
      v_pe_id,
      (v_line->>'site_id')::uuid,
      coalesce(v_line->>'site_name', 'No site'),
      (v_line->>'date')::date,
      (v_line->>'trade_id')::uuid,
      coalesce(v_line->>'trade_name', 'No trade'),
      coalesce(v_line->>'salary_role', 'standard'),
      v_line->>'experience_tier',
      (v_line->>'hours')::numeric,
      (v_line->>'hourly_rate')::numeric,
      (v_line->>'gross_amount')::numeric,
      coalesce((v_line->>'is_custom_rate')::boolean, false)
    );
  end loop;
end; $$;

-- ---------------------------------------------------------------------------
-- 8. get_salary_sheet — latest body + is_custom_rate on every line JSON
--    (site-group rows, idle no-site rows, and the consolidated employees'
--    per-site lines).
-- ---------------------------------------------------------------------------
create or replace function public.get_salary_sheet(p_year int, p_month int)
returns jsonb language plpgsql volatile
security definer set search_path = public
as $$
declare
  -- configurable qualification rule (site_settings → Salary Qualification)
  v_qual_hours int := public.salary_qual_hours();
  v_qual_months int := public.salary_qual_months();
  v_period public.payroll_period;
  v_totals jsonb;
  v_sites jsonb := '[]'::jsonb;
  v_idle_rows jsonb := '[]'::jsonb;
  v_employees jsonb;
  v_audit jsonb;
  v_rows jsonb;
  v_group record;
begin
  if not public.has_menu_permission('salary_sheet')
     and not public.has_menu_permission('payroll') then
    raise exception 'Access denied';
  end if;

  select * into v_period from public.payroll_period
  where year = p_year and month = p_month;
  if v_period.id is null then
    return jsonb_build_object('exists', false, 'period', null, 'totals', null,
                              'sites', '[]'::jsonb, 'employees', '[]'::jsonb, 'audit', '[]'::jsonb);
  end if;

  -- drafts stay live: attendance edits recalculate on every view
  -- (manually edited settlements are skipped inside payroll_upsert_employee)
  if v_period.status = 'draft' then
    perform public.generate_payroll_period(p_year, p_month);
    select * into v_period from public.payroll_period where id = v_period.id;
  end if;

  select jsonb_build_object(
    'employees', count(*),
    'total_hours', round(coalesce(sum(total_hours), 0), 2),
    'gross_salary', round(coalesce(sum(gross_salary), 0), 2),
    'advances', round(coalesce(sum(advance), 0), 2),
    'deductions', round(coalesce(sum(deduction + absent_deduction), 0), 2),
    'net_payable', round(coalesce(sum(net_salary), 0), 2),
    'paid_count', count(*) filter (where payment_status = 'paid'),
    'unpaid_count', count(*) filter (where payment_status <> 'paid')
  ) into v_totals
  from public.payroll_employee where payroll_period_id = v_period.id;

  -- normal site groups (employee × site rows, gross at that site) — keyed by
  -- site id, never by name. The "no site" bucket is NOT a site group: it is
  -- part of Idle Employees below.
  for v_group in
    select s.site_id, s.site_name_snapshot as site_name,
           count(*)::int as employees,
           round(sum(s.total_hours), 2) as total_hours,
           round(sum(s.gross_salary), 2) as gross_salary,
           (select round(coalesce(sum(tc.time_card_hours), 0), 2)
            from public.payroll_time_card tc
            where tc.payroll_period_id = v_period.id
              and tc.site_id = s.site_id) as time_card_total,
           (select round(coalesce(sum(
                     (tc.time_card_hours - coalesce(ps.total_hours, 0)) *
                     (case when coalesce(ps.total_hours, 0) > 0 then ps.gross_salary / ps.total_hours
                           when pe.total_hours > 0 then pe.gross_salary / pe.total_hours
                           else 0 end)), 0), 2)
            from public.payroll_time_card tc
            join public.payroll_employee pe
              on pe.payroll_period_id = v_period.id and pe.employee_id = tc.employee_id
            left join public.payroll_employee_site ps
              on ps.payroll_employee_id = pe.id and ps.site_id = s.site_id
            where tc.payroll_period_id = v_period.id
              and tc.site_id = s.site_id) as time_card_amount_total
    from public.payroll_employee_site s
    join public.payroll_employee pe on pe.id = s.payroll_employee_id
    where pe.payroll_period_id = v_period.id
      and s.site_id is not null
    group by s.site_id, s.site_name_snapshot
    order by sum(s.gross_salary) desc nulls last
  loop
    select coalesce(jsonb_agg(jsonb_build_object(
      'site_id', r.site_id,
      'site_name', r.site_name_snapshot,
      'total_hours', r.total_hours,
      'below_threshold_hours', r.below_threshold_hours,
      'qualified_hours', r.qualified_hours,
      'standard_hours', r.standard_hours,
      'team_leader_hours', r.team_leader_hours,
      'supervisor_hours', r.supervisor_hours,
      'gross_salary', r.gross_salary,
      'has_missing_rate', r.has_missing_rate,
      'manually_edited', r.manually_edited,
      'time_card_hours', (select tc.time_card_hours
                          from public.payroll_time_card tc
                          where tc.payroll_period_id = v_period.id
                            and tc.site_id = r.site_id
                            and tc.employee_id = pe.employee_id),
      'time_card_amount', (select round((tc.time_card_hours - coalesce(r.total_hours, 0)) *
                          (case when r.total_hours > 0 then r.gross_salary / r.total_hours
                                when pe.total_hours > 0 then pe.gross_salary / pe.total_hours
                                else 0 end), 2)
                          from public.payroll_time_card tc
                          where tc.payroll_period_id = v_period.id
                            and tc.site_id = r.site_id
                            and tc.employee_id = pe.employee_id),
      'lines', (select coalesce(jsonb_agg(jsonb_build_object(
                  'site_id', l.site_id, 'site_name', l.site_name_snapshot,
                  'date', l.attendance_date, 'trade_id', l.trade_id,
                  'trade_name', l.trade_name_snapshot,
                  'salary_role', l.salary_role_snapshot,
                  'experience_tier', l.experience_tier,
                  'hours', l.hours, 'hourly_rate', l.hourly_rate,
                  'gross_amount', l.gross_amount,
                  'is_custom_rate', l.is_custom_rate) order by l.attendance_date), '[]'::jsonb)
                from public.payroll_salary_line l
                where l.payroll_employee_id = pe.id
                  and (l.site_id is not distinct from r.site_id)),
      'employee_id', pe.employee_id,
      'full_name', e.full_name,
      'employee_code', e.employee_code,
      'nationality', e.nationality,
      'photo', e.photo,
      'trade_name', t.name,
      'salary_role', pe.salary_role_snapshot,
      'synthetic', false
    ) order by e.full_name), '[]'::jsonb) into v_rows
    from public.payroll_employee_site r
    join public.payroll_employee pe on pe.id = r.payroll_employee_id
    join public.employee e on e.id = pe.employee_id
    left join public.trades t on t.id = pe.trade_id_snapshot
    where pe.payroll_period_id = v_period.id
      and (r.site_id is not distinct from v_group.site_id);

    v_sites := v_sites || jsonb_build_object(
      'site_id', v_group.site_id,
      'site_name', v_group.site_name,
      'employees', v_group.employees,
      'total_hours', v_group.total_hours,
      'gross_salary', v_group.gross_salary,
      'time_card_total', v_group.time_card_total,
      'time_card_amount_total', v_group.time_card_amount_total,
      'rows', v_rows,
      'idle', false
    );
  end loop;

  -- IDLE EMPLOYEES (always the LAST group):
  --   (a) employees with unassigned / unrated (no-site) hours — the hours are
  --       shown as idle hours, never attributed to an invented site;
  --   (b) employees whose CURRENT site is empty and who have no no-site row
  --       (synthetic zero rows — includes site-less employees with no
  --       attendance at all). Historical attendance of these employees keeps
  --       its original site attribution and stays in the site groups above.
  select coalesce(jsonb_agg(payload order by full_name), '[]'::jsonb) into v_idle_rows
  from (
    select jsonb_build_object(
        'site_id', null,
        'site_name', 'Idle Employees',
        'total_hours', r.total_hours,
        'below_threshold_hours', r.below_threshold_hours,
        'qualified_hours', r.qualified_hours,
        'standard_hours', r.standard_hours,
        'team_leader_hours', r.team_leader_hours,
        'supervisor_hours', r.supervisor_hours,
        'gross_salary', r.gross_salary,
        'has_missing_rate', r.has_missing_rate,
        'manually_edited', r.manually_edited,
        'lines', (select coalesce(jsonb_agg(jsonb_build_object(
                    'site_id', l.site_id, 'site_name', l.site_name_snapshot,
                    'date', l.attendance_date, 'trade_id', l.trade_id,
                    'trade_name', l.trade_name_snapshot,
                    'salary_role', l.salary_role_snapshot,
                    'experience_tier', l.experience_tier,
                    'hours', l.hours, 'hourly_rate', l.hourly_rate,
                    'gross_amount', l.gross_amount,
                    'is_custom_rate', l.is_custom_rate) order by l.attendance_date), '[]'::jsonb)
                  from public.payroll_salary_line l
                  where l.payroll_employee_id = pe.id
                    and l.site_id is null),
        'employee_id', pe.employee_id,
        'full_name', e.full_name,
        'employee_code', e.employee_code,
        'nationality', e.nationality,
        'photo', e.photo,
        'trade_name', t.name,
        'salary_role', pe.salary_role_snapshot,
        'synthetic', false
      ) as payload, e.full_name
    from public.payroll_employee_site r
    join public.payroll_employee pe on pe.id = r.payroll_employee_id
    join public.employee e on e.id = pe.employee_id
    left join public.trades t on t.id = pe.trade_id_snapshot
    where pe.payroll_period_id = v_period.id
      and r.site_id is null

    union all

    select jsonb_build_object(
        'site_id', null,
        'site_name', 'Idle Employees',
        'total_hours', 0,
        'below_threshold_hours', 0,
        'qualified_hours', 0,
        'standard_hours', 0,
        'team_leader_hours', 0,
        'supervisor_hours', 0,
        'gross_salary', 0,
        'has_missing_rate', false,
        'manually_edited', false,
        'lines', '[]'::jsonb,
        'employee_id', pe.employee_id,
        'full_name', e.full_name,
        'employee_code', e.employee_code,
        'nationality', e.nationality,
        'photo', e.photo,
        'trade_name', t.name,
        'salary_role', pe.salary_role_snapshot,
        'synthetic', true
      ) as payload, e.full_name
    from public.payroll_employee pe
    join public.employee e on e.id = pe.employee_id
    left join public.trades t on t.id = pe.trade_id_snapshot
    where pe.payroll_period_id = v_period.id
      and e.current_site_id is null
      and not exists (
        select 1 from public.payroll_employee_site s
        where s.payroll_employee_id = pe.id and s.site_id is null)
  ) idle;

  if v_idle_rows is not null and jsonb_array_length(v_idle_rows) > 0 then
    v_sites := v_sites || jsonb_build_object(
      'site_id', null,
      'site_name', 'Idle Employees',
      'employees', jsonb_array_length(v_idle_rows),
      'total_hours', (select coalesce(round(sum((x->>'total_hours')::numeric), 2), 0)
                      from jsonb_array_elements(v_idle_rows) x),
      'gross_salary', (select coalesce(round(sum((x->>'gross_salary')::numeric), 2), 0)
                       from jsonb_array_elements(v_idle_rows) x),
      'rows', v_idle_rows,
      'idle', true
    );
  end if;

  -- consolidated per-employee rows — ONE row per employee for the Payroll
  -- page; includes the qualification fields used by the hours tooltip and the
  -- payment method (payment_type + card_type) for the new column / filter.
  -- threshold_date = first date the lifetime cumulative (opening + all
  -- tracked attendance) reaches the configured hours threshold — computed
  -- chronologically.
  -- time_card_hours = Σ approved time card hours of the month (null → none
  -- entered); time_card_amount = Σ per-site (time card − attendance hours) ×
  -- rate — the difference added to the Payroll's net payable (positive) or
  -- carried to next month's advance (negative).
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', pe.id,
    'payroll_period_id', pe.payroll_period_id,
    'employee_id', pe.employee_id,
    'full_name', e.full_name,
    'employee_code', e.employee_code,
    'nationality', e.nationality,
    'photo', e.photo,
    'status', e.status,
    'camp_id', e.camp_id,
    'camp_name', c.name,
    'trade_id', pe.trade_id_snapshot,
    'trade_name', t.name,
    'payment_type', e.payment_type,
    'card_type', ct.name,
    'salary_role', pe.salary_role_snapshot,
    'manually_edited', pe.manually_edited,
    'total_hours', pe.total_hours,
    'opening_lifetime_hours', pe.opening_lifetime_hours,
    'closing_lifetime_hours', pe.closing_lifetime_hours,
    'below_threshold_hours', (select coalesce(sum(s.below_threshold_hours), 0)
                              from public.payroll_employee_site s
                              where s.payroll_employee_id = pe.id),
    'qualified_hours', (select coalesce(sum(s.qualified_hours), 0)
                        from public.payroll_employee_site s
                        where s.payroll_employee_id = pe.id),
    'unrated_hours', pe.unrated_hours,
    'unassigned_hours', pe.unassigned_hours,
    'gross_salary', pe.gross_salary,
    'advance', pe.advance,
    'advance_book_applied', pe.advance_book_applied,
    'advance_book_due', (select coalesce(jsonb_agg(jsonb_build_object(
        'id', r.id, 'amount', r.amount, 'given_date', r.given_date,
        'cut_year', r.cut_year, 'cut_month', r.cut_month, 'note', r.note)
        order by r.cut_year, r.cut_month, r.created_at), '[]'::jsonb)
      from public.advance_record r
      where r.employee_id = pe.employee_id
        and not exists (
          select 1 from public.payroll_period p2
          join public.payroll_employee pe2
            on pe2.payroll_period_id = p2.id and pe2.employee_id = r.employee_id
          where p2.year = r.cut_year and p2.month = r.cut_month
            and pe2.payment_status = 'paid'
            and r.applied_amount > 0)),
    'deduction', pe.deduction,
    'absent_deduction', pe.absent_deduction,
    'absent_deduction_edited', pe.absent_deduction_edited,
    'net_salary', pe.net_salary,
    'payment_status', pe.payment_status,
    'paid_at', pe.paid_at,
    'paid_by', pe.paid_by,
    'paid_by_name', (select coalesce(name, email) from public.profiles where id = pe.paid_by),
    'notes', pe.notes,
    'join_date', e.join_date,
    'six_month_date', (coalesce(e.join_date, e.created_at::date) + make_interval(months => v_qual_months))::date,
    'time_card_hours', (select round(sum(tc.time_card_hours), 2)
                        from public.payroll_time_card tc
                        where tc.payroll_period_id = v_period.id
                          and tc.employee_id = pe.employee_id),
    'time_card_amount', (select round(sum(
                          (tc.time_card_hours - coalesce(s.total_hours, 0)) *
                          (case when coalesce(s.total_hours, 0) > 0 then s.gross_salary / s.total_hours
                                when pe.total_hours > 0 then pe.gross_salary / pe.total_hours
                                else 0 end)), 2)
                        from public.payroll_time_card tc
                        left join public.payroll_employee_site s
                          on s.payroll_employee_id = pe.id and s.site_id = tc.site_id
                        where tc.payroll_period_id = v_period.id
                          and tc.employee_id = pe.employee_id),
    'threshold_date', (select min(t.d) from (
        select a.date as d,
               coalesce(e.opening_hours, 0)
                 + sum(a.hours) over (order by a.date
                                      rows between unbounded preceding and current row) as cum
        from public.attendance a
        where a.employee_id = pe.employee_id
          and not a.is_hidden
          and a.hours is not null and a.hours > 0
      ) t where t.cum >= v_qual_hours),
    'sites', (select coalesce(jsonb_agg(jsonb_build_object(
                'site_id', s.site_id, 'site_name', s.site_name_snapshot,
                'total_hours', s.total_hours,
                'below_threshold_hours', s.below_threshold_hours,
                'qualified_hours', s.qualified_hours,
                'standard_hours', s.standard_hours,
                'team_leader_hours', s.team_leader_hours,
                'supervisor_hours', s.supervisor_hours,
                'gross_salary', s.gross_salary,
                'has_missing_rate', s.has_missing_rate,
                'manually_edited', s.manually_edited,
                'time_card_hours', (select tc.time_card_hours
                                    from public.payroll_time_card tc
                                    where tc.payroll_period_id = v_period.id
                                      and tc.site_id = s.site_id
                                      and tc.employee_id = pe.employee_id),
                'time_card_amount', (select round((tc.time_card_hours - coalesce(s.total_hours, 0)) *
                                    (case when s.total_hours > 0 then s.gross_salary / s.total_hours
                                          when pe.total_hours > 0 then pe.gross_salary / pe.total_hours
                                          else 0 end), 2)
                                    from public.payroll_time_card tc
                                    where tc.payroll_period_id = v_period.id
                                      and tc.site_id = s.site_id
                                      and tc.employee_id = pe.employee_id),
                'lines', (select coalesce(jsonb_agg(jsonb_build_object(
                            'site_id', l.site_id, 'site_name', l.site_name_snapshot,
                            'date', l.attendance_date, 'trade_id', l.trade_id,
                            'trade_name', l.trade_name_snapshot,
                            'salary_role', l.salary_role_snapshot,
                            'experience_tier', l.experience_tier,
                            'hours', l.hours, 'hourly_rate', l.hourly_rate,
                            'gross_amount', l.gross_amount,
                            'is_custom_rate', l.is_custom_rate) order by l.attendance_date), '[]'::jsonb)
                          from public.payroll_salary_line l
                          where l.payroll_employee_id = pe.id
                            and (l.site_id is not distinct from s.site_id))
              ) order by s.gross_salary desc), '[]'::jsonb)
              from public.payroll_employee_site s where s.payroll_employee_id = pe.id)
  ) order by e.full_name), '[]'::jsonb) into v_employees
  from public.payroll_employee pe
  join public.employee e on e.id = pe.employee_id
  left join public.trades t on t.id = pe.trade_id_snapshot
  left join public.camp c on c.id = e.camp_id
  left join public.card_type ct on ct.id = e.card_type_id
  where pe.payroll_period_id = v_period.id;

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', a.id, 'action', a.action, 'actor_name', a.actor_name,
    'details', a.details, 'created_at', a.created_at
  ) order by a.created_at desc), '[]'::jsonb) into v_audit
  from public.payroll_audit_log a where a.period_id = v_period.id;

  return jsonb_build_object(
    'exists', true,
    'period', to_jsonb(v_period),
    'totals', v_totals,
    'sites', v_sites,
    'employees', v_employees,
    'audit', v_audit
  );
end; $$;

-- ---------------------------------------------------------------------------
-- 9. get_employee_salary_eligibility — latest body + the custom rate:
--    current_rate is the CUSTOM rate when one is in force today, and the
--    payload carries has_custom_rate so the Payroll / Details labels can
--    paint it teal.
-- ---------------------------------------------------------------------------
create or replace function public.get_employee_salary_eligibility(
  p_employee_id uuid, p_as_of date default null
) returns jsonb language plpgsql stable
security definer set search_path = public
as $$
declare
  -- configurable qualification rule (site_settings → Salary Qualification)
  v_qual_hours int := public.salary_qual_hours();
  v_qual_months int := public.salary_qual_months();
  emp record;
  v_as_of date := coalesce(p_as_of, (now() at time zone 'Asia/Dubai')::date);
  v_six_month date;
  v_threshold_date date;
  v_tracked numeric;
  v_lifetime numeric;
  v_opening numeric;
  v_qual_date date;
  v_reason text;
  v_current jsonb;
  v_current_rate numeric;
  v_tier text;
  v_custom_rate numeric;
begin
  if not public.has_menu_permission('salary_sheet')
     and not public.has_menu_permission('employees') then
    raise exception 'Access denied';
  end if;

  select e.*, t.name as trade_name into emp
  from public.employee e
  left join public.trades t on t.id = e.trade_id
  where e.id = p_employee_id and e.status <> 'deleted';
  if emp.id is null then raise exception 'Employee not found'; end if;

  v_opening := coalesce(emp.opening_hours, 0);

  -- configured calendar months from employment start (Postgres clamps
  -- month-end: Aug 31 + N months = clamped to the last day)
  v_six_month := (coalesce(emp.join_date, emp.created_at::date) + make_interval(months => v_qual_months))::date;

  -- first date where opening + cumulative attendance hours reach the threshold
  select d, cum into v_threshold_date, v_lifetime from (
    select a.date as d,
           v_opening + sum(a.hours) over (order by a.date) as cum
    from public.attendance a
    where a.employee_id = p_employee_id
      and not a.is_hidden and a.hours is not null and a.hours > 0
    order by a.date
  ) t where cum >= v_qual_hours order by d limit 1;

  select coalesce(sum(a.hours), 0) into v_tracked
  from public.attendance a
  where a.employee_id = p_employee_id
    and not a.is_hidden and a.hours is not null and a.hours > 0;

  v_lifetime := round(v_opening + v_tracked, 2);

  -- qualification = the EARLIER route (opening >= threshold → from employment start)
  if v_opening >= v_qual_hours then
    v_qual_date := coalesce(emp.join_date, emp.created_at::date);
    v_reason := 'opening_balance';
  else
    v_qual_date := least(v_six_month, coalesce(v_threshold_date, '9999-12-31'::date));
    if v_qual_date = '9999-12-31'::date then
      v_qual_date := null;
    elsif v_threshold_date is not null and v_threshold_date < v_six_month then
      v_reason := 'thousand_hours';
    else
      v_reason := 'six_months';
    end if;
  end if;

  -- current applicable rate — a CUSTOM rate (per-employee × trade) wins over
  -- the trade's role × tier grid cell
  v_current := public.emp_trade_on_date(p_employee_id, v_as_of);
  if (v_current->>'trade_id') is not null then
    v_custom_rate := public.employee_rate_on(
      p_employee_id, (v_current->>'trade_id')::uuid, v_as_of);
    if v_custom_rate is not null then
      v_current_rate := v_custom_rate;
    else
      v_tier := case when v_qual_date is not null and v_as_of >= v_qual_date
                     then 'qualified' else 'below_threshold' end;
      v_current_rate := public.trade_rate_on(
        (v_current->>'trade_id')::uuid, v_current->>'salary_role', v_tier, v_as_of);
    end if;
  end if;

  return jsonb_build_object(
    'employee_id',        emp.id,
    'full_name',          emp.full_name,
    'employee_code',      emp.employee_code,
    'join_date',          emp.join_date,
    'opening_hours',      round(v_opening, 2),
    'tracked_hours',      round(v_tracked, 2),
    'lifetime_hours',     v_lifetime,
    'six_month_date',     v_six_month,
    'threshold_hours',    v_qual_hours,
    'threshold_date',     v_threshold_date,
    'hours_to_threshold', greatest(0, round(v_qual_hours - v_lifetime, 2)),
    'progress_percent',   least(100, round(100.0 * v_lifetime / v_qual_hours, 1)),
    'qualified',          v_qual_date is not null and v_as_of >= v_qual_date,
    'qualification_date', v_qual_date,
    'qualification_reason', v_reason,
    'as_of',              v_as_of,
    'trade_id',           (v_current->>'trade_id'),
    'trade_name',         case when (v_current->>'trade_id') is not null
                               then coalesce((select name from public.trades where id = (v_current->>'trade_id')::uuid), null)
                          end,
    'salary_role',        coalesce(v_current->>'salary_role', emp.salary_role),
    'current_rate',       v_current_rate,
    'has_custom_rate',    v_custom_rate is not null
  );
end; $$;
