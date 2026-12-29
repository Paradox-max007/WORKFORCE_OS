-- ============================================================================
-- 20261231 — Camp rent due dates + notification switches
-- ----------------------------------------------------------------------------
-- CAMP RENT TRACKING (Camps page):
--   • camp.rent_due_date — the next rent due date of the accommodation.
--     Drives the coloured status chip on the Camps page (≤ 3 days = red,
--     ≤ 7 days = orange, otherwise green) and the hourly rent popup that
--     starts one week before the due date and repeats until the rent is
--     marked paid.
--   • create_camp / update_camp accept the due date (p_rent_due_date).
--   • mark_camp_rent_paid(p_next_due_date) — "mark paid" rolls the due date
--     EXACTLY one month after the PREVIOUS due date (2027-01-15 → 2027-02-15,
--     month-end clamped, e.g. 2027-01-31 → 2027-02-28), or accepts a manually
--     entered date.
--
-- NOTIFICATION SWITCHES (Site Settings → Notifications):
--   • site_settings.notif_icp_expiry_enabled / notif_camp_rent_enabled —
--     separate on/off switches for the ICP expiry popup and the camp rent
--     popup. They share NOTHING: separate toggles, separate snooze state.
--   • get_site_settings / update_site_settings carry the two switches.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. camp.rent_due_date
-- ---------------------------------------------------------------------------
alter table public.camp add column if not exists rent_due_date date;

comment on column public.camp.rent_due_date is
  'next rent due date (yyyy-mm-dd) — colours the Camps page chip and drives the hourly rent popup (<= 7 days); marking paid rolls it one month on';

-- ---------------------------------------------------------------------------
-- 2. create_camp / update_camp — carry the rent due date
--    (drop + recreate so the new parameter exists with a stable signature)
-- ---------------------------------------------------------------------------
drop function if exists public.create_camp(text, text, int, text);

create or replace function public.create_camp(
  p_name text, p_location text default null, p_capacity int default null,
  p_notes text default null, p_rent_due_date date default null
)
returns public.camp language plpgsql
security definer set search_path = public
as $$
declare result public.camp;
begin
  if not public.has_menu_permission('camps') then raise exception 'Access denied'; end if;
  if exists (select 1 from public.camp where lower(name) = lower(p_name)) then
    raise exception 'A camp with this name already exists';
  end if;
  if p_capacity is not null and p_capacity < 0 then raise exception 'Capacity cannot be negative'; end if;
  insert into public.camp (name, location, capacity, notes, rent_due_date)
  values (p_name, nullif(p_location,''), p_capacity, nullif(p_notes,''), p_rent_due_date)
  returning * into result;
  return result;
end; $$;

drop function if exists public.update_camp(uuid, text, text, int, text, boolean);

-- Update a camp. Deactivating keeps assignments (unlike sites) — camps are
-- living quarters; an inactive camp just stops accepting new assignments.
-- p_rent_due_date is the INTENDED value: a date sets it, null clears it.
create or replace function public.update_camp(
  p_id uuid, p_name text, p_location text, p_capacity int, p_notes text,
  p_is_active boolean, p_rent_due_date date default null
)
returns public.camp language plpgsql
security definer set search_path = public
as $$
declare result public.camp;
begin
  if not public.has_menu_permission('camps') then raise exception 'Access denied'; end if;
  if exists (select 1 from public.camp where lower(name) = lower(p_name) and id <> p_id) then
    raise exception 'A camp with this name already exists';
  end if;
  if p_capacity is not null and p_capacity < 0 then raise exception 'Capacity cannot be negative'; end if;
  update public.camp set
    name = p_name, location = nullif(p_location,''), capacity = p_capacity,
    notes = nullif(p_notes,''), is_active = p_is_active, rent_due_date = p_rent_due_date
  where id = p_id returning * into result;
  if result.id is null then raise exception 'Camp not found'; end if;
  return result;
end; $$;

grant execute on function public.create_camp(text, text, int, text, date) to authenticated;
grant execute on function public.update_camp(uuid, text, text, int, text, boolean, date) to authenticated;

-- ---------------------------------------------------------------------------
-- 3. mark_camp_rent_paid — roll the due date one month on (or set a manual
--    date). The popup keeps repeating until this happens.
-- ---------------------------------------------------------------------------
create or replace function public.mark_camp_rent_paid(
  p_id uuid,
  p_next_due_date date default null   -- null = exactly one month after the PREVIOUS due date
)
returns public.camp language plpgsql
security definer set search_path = public
as $$
declare
  c public.camp;
  v_next date;
begin
  if not public.has_menu_permission('camps') then raise exception 'Access denied'; end if;
  select * into c from public.camp where id = p_id;
  if c.id is null then raise exception 'Camp not found'; end if;
  if c.rent_due_date is null then
    raise exception 'This camp has no rent due date set — add one from Edit camp';
  end if;
  if p_next_due_date is null then
    -- EXACTLY one month after the previous due date (Jan 31 → Feb 28)
    v_next := (c.rent_due_date + interval '1 month')::date;
  else
    v_next := p_next_due_date;
  end if;
  update public.camp set rent_due_date = v_next where id = p_id returning * into c;
  return c;
end; $$;

grant execute on function public.mark_camp_rent_paid(uuid, date) to authenticated;

-- ---------------------------------------------------------------------------
-- 4. site_settings — the two popup switches (default ON)
-- ---------------------------------------------------------------------------
-- GUARD: uniform_renewal_months ships in 20261127b; databases that skipped
-- that migration lack the column, and the functions recreated below reference
-- it (runtime error: column "uniform_renewal_months" of relation
-- "site_settings" does not exist). Add it idempotently first.
alter table public.site_settings
  add column if not exists uniform_renewal_months int not null default 6;
do $$ begin
  alter table public.site_settings
    add constraint uniform_renewal_months_range
    check (uniform_renewal_months between 1 and 60);
exception when duplicate_object then null; end $$;

alter table public.site_settings
  add column if not exists notif_icp_expiry_enabled boolean not null default true;
alter table public.site_settings
  add column if not exists notif_camp_rent_enabled boolean not null default true;

-- ---------------------------------------------------------------------------
-- 5. get_site_settings / update_site_settings — carry the switches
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
    'updated_at', s.updated_at,
    'updated_by_name', v_actor);
end; $$;

drop function if exists public.update_site_settings(text, text, text, text, text, boolean, text, text, text, int);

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
  p_notif_camp_rent_enabled boolean default null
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
    'updated_at', now(),
    'updated_by_name', v_actor);
end; $$;

grant execute on function public.get_site_settings() to authenticated;
grant execute on function public.update_site_settings(text, text, text, text, text, boolean, text, text, text, int, boolean, boolean) to authenticated;
