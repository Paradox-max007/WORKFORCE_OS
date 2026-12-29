-- ============================================================================
-- 20270102b — Salary qualification rule becomes EDITABLE (Site Settings)
-- ----------------------------------------------------------------------------
-- The experienced (qualified) rate used to apply at a hardcoded 1,000
-- lifetime working hours OR 6 calendar months of employment. Both values now
-- live in site_settings and are edited on the Site Settings page
-- (Salary Qualification card, super admin only):
--
--   • site_settings.salary_qualification_hours  (default 1000, 1–99999)
--   • site_settings.salary_qualification_months (default 6, 1–60)
--
--   • salary_qual_hours() / salary_qual_months() — tiny stable helpers the
--     salary engine reads on every call (fallback to the defaults when no
--     settings row exists yet);
--   • get_employee_salary_eligibility / calculate_employee_payroll /
--     get_salary_sheet re-created with the CONFIGURED rule — eligibility
--     snapshots, the mid-record tier split and the Payroll hours tooltip all
--     follow it. Finalised payroll periods keep their frozen snapshots (only
--     drafts recalculate);
--   • get_site_settings / update_site_settings carry the two new values
--     (validated: hours 1–99999, months 1–60).
--
-- COLUMN GUARDS: the settings functions below reference EVERY column of
-- site_settings. Databases with a partial migration history may lack some
-- (e.g. a hosted DB that never ran 20261127b has no uniform_renewal_months —
-- the functions then fail at runtime with
-- 'column "uniform_renewal_months" of relation "site_settings" does not
-- exist'). Every column the functions reference is (re-)asserted
-- idempotently below, so this migration is safe on ANY database state.
--
-- Fully idempotent — safe to run any number of times.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. the settings columns — guards first, then the two NEW qualification
--    columns (defaults = the historical hardcoded rule)
-- ---------------------------------------------------------------------------
-- 1a. columns earlier migrations may not have added (guards)
alter table public.site_settings
  add column if not exists uniform_renewal_months int not null default 6;
alter table public.site_settings
  add column if not exists notif_icp_expiry_enabled boolean not null default true;
alter table public.site_settings
  add column if not exists notif_camp_rent_enabled boolean not null default true;

do $$ begin
  alter table public.site_settings
    add constraint uniform_renewal_months_range
    check (uniform_renewal_months between 1 and 60);
exception when duplicate_object then null; end $$;

-- 1b. the qualification rule
alter table public.site_settings
  add column if not exists salary_qualification_hours int not null default 1000;
alter table public.site_settings
  add column if not exists salary_qualification_months int not null default 6;

do $$ begin
  alter table public.site_settings
    add constraint site_settings_qual_hours_range check (salary_qualification_hours between 1 and 99999);
exception when duplicate_object then null; end $$;

do $$ begin
  alter table public.site_settings
    add constraint site_settings_qual_months_range check (salary_qualification_months between 1 and 60);
exception when duplicate_object then null; end $$;

comment on column public.site_settings.uniform_renewal_months is
  'how many MONTHS a uniform / material issue lasts before renewal (20261127b; guarded here for partial migration histories)';
comment on column public.site_settings.salary_qualification_hours is
  'lifetime working hours at which an employee qualifies for the experienced rate (Site Settings → Salary Qualification)';
comment on column public.site_settings.salary_qualification_months is
  'calendar months of employment after which the experienced rate applies (Site Settings → Salary Qualification)';

-- ---------------------------------------------------------------------------
-- 2. threshold helpers — read the singleton row, fall back to the defaults
-- ---------------------------------------------------------------------------
create or replace function public.salary_qual_hours()
returns int language sql stable
security definer set search_path = public
as $$
  select coalesce(
    (select salary_qualification_hours from public.site_settings where id = 1),
    1000);
$$;

create or replace function public.salary_qual_months()
returns int language sql stable
security definer set search_path = public
as $$
  select coalesce(
    (select salary_qualification_months from public.site_settings where id = 1),
    6);
$$;

revoke execute on function public.salary_qual_hours() from public;
revoke execute on function public.salary_qual_months() from public;
grant execute on function public.salary_qual_hours() to authenticated;
grant execute on function public.salary_qual_months() to authenticated;

-- ---------------------------------------------------------------------------
-- 3. the salary engine reads the CONFIGURED rule
-- ---------------------------------------------------------------------------
-- 3a. eligibility snapshot (Employee Details tooltip + Payroll header)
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

  -- current applicable rate (trade × role × current tier, as of v_as_of)
  v_current := public.emp_trade_on_date(p_employee_id, v_as_of);
  if (v_current->>'trade_id') is not null then
    v_tier := case when v_qual_date is not null and v_as_of >= v_qual_date
                   then 'qualified' else 'below_threshold' end;
    v_current_rate := public.trade_rate_on(
      (v_current->>'trade_id')::uuid, v_current->>'salary_role', v_tier, v_as_of);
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
    'current_rate',       v_current_rate
  );
end; $$;

-- 3b. the calculation engine (payroll generation / drafts)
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
              'gross_amount', round(v_b * v_rate, 2));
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
              'gross_amount', round(v_q * v_rate, 2));
            v_lines := v_lines || v_line;
            v_gross := v_gross + (v_line->>'gross_amount')::numeric;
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

-- 3c. the salary sheet read model (six_month_date / threshold_date)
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
                  'gross_amount', l.gross_amount) order by l.attendance_date), '[]'::jsonb)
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
                    'gross_amount', l.gross_amount) order by l.attendance_date), '[]'::jsonb)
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
                            'gross_amount', l.gross_amount) order by l.attendance_date), '[]'::jsonb)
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
-- 4. get_site_settings / update_site_settings carry the qualification rule
--    (drop + recreate so the new parameters exist with stable signatures)
-- ---------------------------------------------------------------------------
drop function if exists public.get_site_settings();

create or replace function public.get_site_settings()
returns jsonb language plpgsql stable
security definer set search_path = public
as $$
declare
  s public.site_settings;
  v_actor text;
begin
  if not public.is_staff() then raise exception 'Access denied'; end if;

  select * into s from public.site_settings where id = 1;
  if s.id is null then
    return jsonb_build_object(
      'project_name', 'PULSE Workforce',
      'company_name', 'PULSE WORKFORCE OS LLC.',
      'logo_url', null,
      'theme', 'dark',
      'accent', 'violet',
      'ai_enabled', false,
      'ai_base_url', 'https://api.openai.com/v1',
      'ai_model', 'gpt-4o-mini',
      'ai_api_key_masked', '',
      'uniform_renewal_months', 6,
      'notif_icp_expiry_enabled', true,
      'notif_camp_rent_enabled', true,
      'salary_qualification_hours', 1000,
      'salary_qualification_months', 6,
      'updated_at', null,
      'updated_by_name', null);
  end if;

  select coalesce(name, email) into v_actor from public.profiles where id = s.updated_by;
  return jsonb_build_object(
    'project_name', s.project_name,
    'company_name', s.company_name,
    'logo_url', s.logo_url,
    'theme', s.theme,
    'accent', s.accent,
    'ai_enabled', s.ai_enabled,
    'ai_base_url', s.ai_base_url,
    'ai_model', s.ai_model,
    'ai_api_key_masked', case when s.ai_api_key = '' then ''
                              else '••••••••' || right(s.ai_api_key, 4) end,
    'uniform_renewal_months', s.uniform_renewal_months,
    'notif_icp_expiry_enabled', s.notif_icp_expiry_enabled,
    'notif_camp_rent_enabled', s.notif_camp_rent_enabled,
    'salary_qualification_hours', s.salary_qualification_hours,
    'salary_qualification_months', s.salary_qualification_months,
    'updated_at', s.updated_at,
    'updated_by_name', v_actor);
end; $$;

drop function if exists public.update_site_settings(text, text, text, text, text, boolean, text, text, text, int, boolean, boolean);

create or replace function public.update_site_settings(
  p_project_name text,
  p_company_name text,
  p_logo_url     text,
  p_theme        text,
  p_accent       text,
  p_ai_enabled   boolean,
  p_ai_base_url  text,
  p_ai_model     text,
  p_ai_api_key   text,
  p_uniform_renewal_months int default null,
  p_notif_icp_expiry_enabled boolean default null,
  p_notif_camp_rent_enabled boolean default null,
  p_salary_qualification_hours int default null,
  p_salary_qualification_months int default null
) returns jsonb language plpgsql volatile
security definer set search_path = public
as $$
declare
  v_before public.site_settings;
  v_actor text;
  v_key text;
  v_logo text;
begin
  if not public.is_super_admin() then
    raise exception 'Only super admins can change site settings';
  end if;

  if p_theme is not null and p_theme not in ('dark', 'light') then
    raise exception 'Unknown theme';
  end if;
  if p_accent is not null and p_accent not in ('violet', 'emerald', 'amber', 'rose') then
    raise exception 'Unknown accent color';
  end if;
  if p_project_name is not null and length(btrim(p_project_name)) = 0 then
    raise exception 'Project name cannot be empty';
  end if;
  if p_project_name is not null and length(btrim(p_project_name)) > 60 then
    raise exception 'Project name is too long (max 60 characters)';
  end if;
  if p_company_name is not null and length(btrim(p_company_name)) = 0 then
    raise exception 'Company name cannot be empty';
  end if;
  if p_company_name is not null and length(btrim(p_company_name)) > 120 then
    raise exception 'Company name is too long (max 120 characters)';
  end if;
  -- logo: '' = reset to default (null), otherwise a data: or http(s): URL
  if p_logo_url is not null and p_logo_url <> ''
     and p_logo_url !~ '^(data:image/|https?://)' then
    raise exception 'Logo must be an image data URL or an http(s) URL';
  end if;
  if p_logo_url is not null and length(p_logo_url) > 2000000 then
    raise exception 'Logo is too large — use a file under ~1.5 MB';
  end if;
  if p_ai_base_url is not null and p_ai_base_url !~ '^https?://' then
    raise exception 'AI base URL must be a valid http(s) URL, e.g. https://api.openai.com/v1';
  end if;
  if p_ai_model is not null and length(btrim(p_ai_model)) = 0 then
    raise exception 'AI model cannot be empty';
  end if;
  if p_uniform_renewal_months is not null
     and (p_uniform_renewal_months < 1 or p_uniform_renewal_months > 60) then
    raise exception 'Uniform renewal duration must be between 1 and 60 months';
  end if;
  if p_salary_qualification_hours is not null
     and (p_salary_qualification_hours < 1 or p_salary_qualification_hours > 99999) then
    raise exception 'Salary qualification hours must be between 1 and 99999';
  end if;
  if p_salary_qualification_months is not null
     and (p_salary_qualification_months < 1 or p_salary_qualification_months > 60) then
    raise exception 'Salary qualification months must be between 1 and 60';
  end if;

  select * into v_before from public.site_settings where id = 1;

  -- resolve the effective key for the enable-guard
  v_key := coalesce(p_ai_api_key, v_before.ai_api_key);
  if p_ai_enabled is true and coalesce(v_key, '') = '' then
    raise exception 'Save an API key before enabling the AI assistant';
  end if;

  -- '' clears back to the default logo (null)
  v_logo := case when p_logo_url = '' then null else coalesce(p_logo_url, v_before.logo_url, null) end;

  insert into public.site_settings (id, project_name, company_name, logo_url, theme, accent,
                                    ai_enabled, ai_base_url, ai_model, ai_api_key,
                                    uniform_renewal_months,
                                    notif_icp_expiry_enabled, notif_camp_rent_enabled,
                                    salary_qualification_hours, salary_qualification_months,
                                    updated_at, updated_by)
  values (1,
    coalesce(nullif(btrim(coalesce(p_project_name, '')), ''), v_before.project_name, 'PULSE Workforce'),
    coalesce(nullif(btrim(coalesce(p_company_name, '')), ''), v_before.company_name, 'PULSE WORKFORCE OS LLC.'),
    v_logo,
    coalesce(p_theme, v_before.theme, 'dark'),
    coalesce(p_accent, v_before.accent, 'violet'),
    coalesce(p_ai_enabled, v_before.ai_enabled, false),
    coalesce(rtrim(p_ai_base_url, '/'), v_before.ai_base_url, 'https://api.openai.com/v1'),
    coalesce(nullif(btrim(coalesce(p_ai_model, '')), ''), v_before.ai_model, 'gpt-4o-mini'),
    coalesce(p_ai_api_key, v_before.ai_api_key, ''),
    coalesce(p_uniform_renewal_months, v_before.uniform_renewal_months, 6),
    coalesce(p_notif_icp_expiry_enabled, v_before.notif_icp_expiry_enabled, true),
    coalesce(p_notif_camp_rent_enabled, v_before.notif_camp_rent_enabled, true),
    coalesce(p_salary_qualification_hours, v_before.salary_qualification_hours, 1000),
    coalesce(p_salary_qualification_months, v_before.salary_qualification_months, 6),
    now(), auth.uid())
  on conflict (id) do update set
    project_name = excluded.project_name,
    company_name = excluded.company_name,
    logo_url     = excluded.logo_url,
    theme        = excluded.theme,
    accent       = excluded.accent,
    ai_enabled   = excluded.ai_enabled,
    ai_base_url  = excluded.ai_base_url,
    ai_model     = excluded.ai_model,
    ai_api_key   = excluded.ai_api_key,
    uniform_renewal_months = excluded.uniform_renewal_months,
    notif_icp_expiry_enabled = excluded.notif_icp_expiry_enabled,
    notif_camp_rent_enabled = excluded.notif_camp_rent_enabled,
    salary_qualification_hours = excluded.salary_qualification_hours,
    salary_qualification_months = excluded.salary_qualification_months,
    updated_at   = excluded.updated_at,
    updated_by   = excluded.updated_by;

  select coalesce(name, email) into v_actor from public.profiles where id = auth.uid();
  return jsonb_build_object(
    'project_name', (select project_name from public.site_settings where id = 1),
    'company_name', (select company_name from public.site_settings where id = 1),
    'logo_url', (select logo_url from public.site_settings where id = 1),
    'theme', (select theme from public.site_settings where id = 1),
    'accent', (select accent from public.site_settings where id = 1),
    'ai_enabled', (select ai_enabled from public.site_settings where id = 1),
    'ai_base_url', (select ai_base_url from public.site_settings where id = 1),
    'ai_model', (select ai_model from public.site_settings where id = 1),
    'ai_api_key_masked', (select case when ai_api_key = '' then ''
                                      else '••••••••' || right(ai_api_key, 4) end
                            from public.site_settings where id = 1),
    'uniform_renewal_months', (select uniform_renewal_months from public.site_settings where id = 1),
    'notif_icp_expiry_enabled', (select notif_icp_expiry_enabled from public.site_settings where id = 1),
    'notif_camp_rent_enabled', (select notif_camp_rent_enabled from public.site_settings where id = 1),
    'salary_qualification_hours', (select salary_qualification_hours from public.site_settings where id = 1),
    'salary_qualification_months', (select salary_qualification_months from public.site_settings where id = 1),
    'updated_at', now(),
    'updated_by_name', v_actor);
end; $$;

grant execute on function public.get_site_settings() to authenticated;
grant execute on function public.update_site_settings(text, text, text, text, text, boolean, text, text, text, int, boolean, boolean, int, int) to authenticated;
