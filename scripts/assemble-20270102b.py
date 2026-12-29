#!/usr/bin/env python3
"""Assemble supabase/migrations/20270102b_salary_qualification_settings.sql
from the generated salary-engine functions + hand-written DDL/RPC parts."""

HEADER = '''-- ============================================================================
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
'''

SETTINGS_RPC = '''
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
'''


def main() -> None:
    with open('/tmp/gen_gese.sql') as f:
        gese = f.read()
    with open('/tmp/gen_cep.sql') as f:
        cep = f.read()
    with open('/tmp/gen_gss.sql') as f:
        gss = f.read()

    parts = [
        HEADER,
        '-- 3a. eligibility snapshot (Employee Details tooltip + Payroll header)\n',
        gese, '\n',
        '-- 3b. the calculation engine (payroll generation / drafts)\n',
        cep, '\n',
        '-- 3c. the salary sheet read model (six_month_date / threshold_date)\n',
        gss, '\n',
        SETTINGS_RPC,
    ]
    out = ''.join(parts)
    path = '/home/z/my-project/supabase/migrations/20270102b_salary_qualification_settings.sql'
    with open(path, 'w') as f:
        f.write(out)
    print(f'wrote {path} ({len(out.splitlines())} lines)')


if __name__ == '__main__':
    main()
