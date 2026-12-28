-- ============================================================================
-- 20261127b — UNIFORM MATERIALS: stock catalog + sizes + configurable renewal
-- ----------------------------------------------------------------------------
-- The Uniform Registry becomes a real stock room:
--   • public.uniform_material — the materials catalog admins manage (name,
--     needs_size flag, quantity available, active switch). Uniforms and shoes
--     ship with needs_size = true, so issuing them records a size.
--   • uniform_registry.line_items — every entry now stores the issued lines
--     as SNAPSHOTS [{material_id, material_name, qty, size}] (they survive
--     renames / deletes of the catalog entry). The legacy `items` boolean
--     record stays and is derived from the lines (material name → true).
--   • issuing DECREMENTS the stock (validated first), deleting an entry
--     RESTORES it, editing re-balances the delta — the Materials tab can
--     therefore show "how much we have" and "how much we distributed".
--   • renewal duration is no longer hardcoded 6 months: site_settings.
--     uniform_renewal_months (super-admin editable on the Settings page,
--     default 6) drives create / update expiry maths and the page copy.
--
-- Access mirrors the uniform entry RPCs: has_menu_permission('uniform_registry')
-- OR has_menu_permission('employees').
--
-- replica identity full on the new table + uniform_registry: with RLS enabled
-- and the DEFAULT replica identity, Supabase Realtime cannot evaluate the old
-- row's visibility and DROPS UPDATE/DELETE events (same lesson as 20261127 —
-- a stock decrement is an UPDATE and must reach open pages live).
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. uniform_material table
-- ---------------------------------------------------------------------------
create table if not exists public.uniform_material (
  id                 uuid primary key default gen_random_uuid(),
  name               text not null,
  -- true → issuing this material records a SIZE (shoes / uniforms)
  needs_size         boolean not null default false,
  quantity_available int not null default 0 check (quantity_available >= 0),
  is_active          boolean not null default true,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);
create index if not exists idx_uniform_material_name on public.uniform_material(name);

alter table public.uniform_material enable row level security;
alter table public.uniform_material replica identity full;

-- reads mirror medicine (writes go through the security-definer RPCs below)
drop policy if exists uniform_material_select on public.uniform_material;
create policy uniform_material_select on public.uniform_material
  for select using (public.is_staff());

do $$ begin
  alter publication supabase_realtime add table public.uniform_material;
exception when duplicate_object then null; end $$;

-- seed the default catalog once (admins can rename / extend / deactivate it)
-- (is_active falls back to its default true — the VALUES produce 3 columns,
-- so the target list must name exactly those 3)
insert into public.uniform_material (name, needs_size, quantity_available)
select name, needs_size, qty from (values
  ('Uniform',       true,  50),
  ('Shoes',         true,  50),
  ('Helmet',        false, 50),
  ('Bottle',        false, 50),
  ('Safety Jacket', false, 50),
  ('Mattress',      false, 50),
  ('Pillow',        false, 50)
) as seed(name, needs_size, qty)
where not exists (select 1 from public.uniform_material);

-- ---------------------------------------------------------------------------
-- 2. uniform_registry.line_items + realtime identity
-- ---------------------------------------------------------------------------
alter table public.uniform_registry
  add column if not exists line_items jsonb not null default '[]'::jsonb;
alter table public.uniform_registry replica identity full;

-- ---------------------------------------------------------------------------
-- 3. site_settings.uniform_renewal_months (super-admin editable, default 6)
-- ---------------------------------------------------------------------------
alter table public.site_settings
  add column if not exists uniform_renewal_months int not null default 6;
do $$ begin
  alter table public.site_settings
    add constraint uniform_renewal_months_range
    check (uniform_renewal_months between 1 and 60);
exception when duplicate_object then null; end $$;

-- ---------------------------------------------------------------------------
-- 4. save_uniform_material — add / edit a catalog entry
--    payload: { id?, name, needs_size?, quantity_available, is_active? }
-- ---------------------------------------------------------------------------
create or replace function public.save_uniform_material(p_payload jsonb)
returns public.uniform_material language plpgsql volatile
security definer set search_path = public
as $$
declare
  v_id uuid := nullif(p_payload->>'id', '')::uuid;
  v_name text := btrim(coalesce(p_payload->>'name', ''));
  v_size boolean := nullif(p_payload->>'needs_size', '')::boolean;
  v_qty int := (p_payload->>'quantity_available')::int;
  v_active boolean := nullif(p_payload->>'is_active', '')::boolean;
  v_mat public.uniform_material;
begin
  if not public.has_menu_permission('uniform_registry')
     and not public.has_menu_permission('employees') then
    raise exception 'Access denied';
  end if;
  if v_name is null or length(v_name) = 0 then
    raise exception 'Material name is required';
  end if;
  if v_qty is null or v_qty < 0 then
    raise exception 'Quantity available must be 0 or more';
  end if;
  if exists (select 1 from public.uniform_material
             where lower(name) = lower(v_name) and id is distinct from v_id) then
    raise exception '"%" already exists in the materials list', v_name;
  end if;

  if v_id is not null then
    update public.uniform_material set
      name = v_name,
      needs_size = coalesce(v_size, public.uniform_material.needs_size),
      quantity_available = v_qty,
      is_active = coalesce(v_active, public.uniform_material.is_active),
      updated_at = now()
    where id = v_id
    returning * into v_mat;
    if v_mat.id is null then raise exception 'Material not found'; end if;
    return v_mat;
  end if;

  insert into public.uniform_material (name, needs_size, quantity_available, is_active)
  values (v_name, coalesce(v_size, false), v_qty, coalesce(v_active, true))
  returning * into v_mat;
  return v_mat;
end; $$;

grant execute on function public.save_uniform_material(jsonb) to authenticated;

-- ---------------------------------------------------------------------------
-- 5. delete_uniform_material — remove a catalog entry (issued lines keep
--    their snapshots, so past tokens stay readable)
-- ---------------------------------------------------------------------------
create or replace function public.delete_uniform_material(p_id uuid)
returns void language plpgsql volatile
security definer set search_path = public
as $$
begin
  if not public.has_menu_permission('uniform_registry')
     and not public.has_menu_permission('employees') then
    raise exception 'Access denied';
  end if;
  if not exists (select 1 from public.uniform_material where id = p_id) then
    raise exception 'Material not found';
  end if;
  delete from public.uniform_material where id = p_id;
end; $$;

grant execute on function public.delete_uniform_material(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- 6. create_uniform_entry — with issued material LINES + stock decrement and
--    the configurable renewal duration
-- ---------------------------------------------------------------------------
create or replace function public.create_uniform_entry(
  p_employee_id uuid, p_document_type text, p_document_number text, p_items jsonb,
  p_site_name text default null, p_team_leader_name text default null,
  p_created_at timestamptz default now(), p_token_number int default null,
  p_is_renewal boolean default false, p_previous_token_id int default null,
  p_line_items jsonb default '[]'::jsonb
)
returns public.uniform_registry language plpgsql volatile
security definer set search_path = public
as $$
declare
  result public.uniform_registry;
  emp public.employee;
  v_uniform_id int;
  v_token int;
  v_months int;
  v_items jsonb := case when jsonb_typeof(p_items) = 'string'
                        then (p_items #>> '{}')::jsonb else p_items end;
  v_lines jsonb := case when jsonb_typeof(p_line_items) = 'string'
                        then (p_line_items #>> '{}')::jsonb else p_line_items end;
  line jsonb;
  v_mat public.uniform_material;
  v_qty int;
begin
  if not public.has_menu_permission('uniform_registry') and not public.has_menu_permission('employees') then
    raise exception 'Access denied';
  end if;
  if p_document_type not in ('id','passport') then raise exception 'Invalid document type'; end if;
  select * into emp from public.employee where id = p_employee_id;
  if emp.id is null then raise exception 'Employee not found'; end if;

  -- validate every issued line BEFORE touching the stock (nothing is
  -- deducted when any line is invalid)
  if v_lines is not null and jsonb_typeof(v_lines) = 'array' then
    for line in select * from jsonb_array_elements(v_lines) loop
      v_qty := (line->>'qty')::int;
      if v_qty is null or v_qty < 1 then
        raise exception 'Quantity must be at least 1 for %', coalesce(line->>'material_name', 'every material');
      end if;
      select * into v_mat from public.uniform_material where id = (line->>'material_id')::uuid;
      if v_mat.id is null or not v_mat.is_active then
        raise exception 'Material "%" not found or inactive', coalesce(line->>'material_name', line->>'material_id');
      end if;
      if v_qty > v_mat.quantity_available then
        raise exception 'Only % × % left in stock', v_mat.quantity_available, v_mat.name;
      end if;
    end loop;
  else
    v_lines := '[]'::jsonb;
  end if;

  -- derive the legacy items record from the lines (material name → true);
  -- keep the caller's flags when there are none (legacy clients)
  if jsonb_array_length(v_lines) > 0 then
    select jsonb_object_agg(l->>'material_name', 'true'::jsonb) into v_items
    from jsonb_array_elements(v_lines) l;
  end if;

  select coalesce(max(uniform_id),0) + 1 into v_uniform_id from public.uniform_registry;
  select coalesce(max(token_number),0) + 1 into v_token from public.uniform_registry;
  if p_token_number is not null and p_token_number > 0 then v_token := p_token_number; end if;
  if exists (select 1 from public.uniform_registry where uniform_id = v_uniform_id) then
    v_uniform_id := v_uniform_id + 1;
  end if;

  -- renewal duration: super-admin configurable (site_settings), default 6
  select coalesce(max(uniform_renewal_months), 6) into v_months from public.site_settings where id = 1;

  insert into public.uniform_registry
    (uniform_id, token_number, employee_id, employee_name, document_type, document_number,
     items, line_items, site_name, team_leader_name, is_renewal, previous_token_id,
     created_at, renewal_date)
  values
    (v_uniform_id, v_token, p_employee_id, emp.full_name, p_document_type, p_document_number,
     coalesce(v_items, '{}'::jsonb), v_lines, nullif(p_site_name,''), nullif(p_team_leader_name,''),
     p_is_renewal, p_previous_token_id, p_created_at, p_created_at + make_interval(months => v_months))
  returning * into result;

  -- decrement the stock per line
  for line in select * from jsonb_array_elements(v_lines) loop
    update public.uniform_material set
      quantity_available = quantity_available - (line->>'qty')::int,
      updated_at = now()
    where id = (line->>'material_id')::uuid;
  end loop;

  return result;
end; $$;

-- ---------------------------------------------------------------------------
-- 7. update_uniform_entry — re-balance the stock delta against the old lines
--    (old lines are restored first, the new lines are then deducted) and
--    recompute the expiry with the current renewal duration
-- ---------------------------------------------------------------------------
create or replace function public.update_uniform_entry(
  p_id uuid, p_token_number int, p_document_type text, p_document_number text,
  p_items jsonb, p_site_name text default null, p_team_leader_name text default null,
  p_created_at timestamptz default now(),
  p_line_items jsonb default null
)
returns public.uniform_registry language plpgsql volatile
security definer set search_path = public
as $$
declare
  result public.uniform_registry;
  old_row public.uniform_registry;
  v_months int;
  v_items jsonb := case when jsonb_typeof(p_items) = 'string'
                        then (p_items #>> '{}')::jsonb else p_items end;
  v_lines jsonb := case when jsonb_typeof(p_line_items) = 'string'
                        then (p_line_items #>> '{}')::jsonb else p_line_items end;
  line jsonb;
  v_mat public.uniform_material;
  v_qty int;
begin
  if not public.has_menu_permission('uniform_registry') and not public.has_menu_permission('employees') then
    raise exception 'Access denied';
  end if;
  if p_document_type not in ('id','passport') then raise exception 'Invalid document type'; end if;

  select * into old_row from public.uniform_registry
  where id = p_id and not is_deleted and not is_hidden;
  if old_row.id is null then raise exception 'Entry not found'; end if;

  select coalesce(max(uniform_renewal_months), 6) into v_months from public.site_settings where id = 1;

  if v_lines is not null and jsonb_typeof(v_lines) = 'array' then
    -- (a) give the old lines back to the stock
    if jsonb_typeof(old_row.line_items) = 'array' then
      for line in select * from jsonb_array_elements(old_row.line_items) loop
        update public.uniform_material set
          quantity_available = quantity_available + coalesce((line->>'qty')::int, 0),
          updated_at = now()
        where id = (line->>'material_id')::uuid;
      end loop;
    end if;

    -- (b) validate the new lines against the RESTORED stock
    for line in select * from jsonb_array_elements(v_lines) loop
      v_qty := (line->>'qty')::int;
      if v_qty is null or v_qty < 1 then
        raise exception 'Quantity must be at least 1 for %', coalesce(line->>'material_name', 'every material');
      end if;
      select * into v_mat from public.uniform_material where id = (line->>'material_id')::uuid;
      if v_mat.id is null or not v_mat.is_active then
        raise exception 'Material "%" not found or inactive', coalesce(line->>'material_name', line->>'material_id');
      end if;
      if v_qty > v_mat.quantity_available then
        raise exception 'Only % × % left in stock', v_mat.quantity_available, v_mat.name;
      end if;
    end loop;

    -- (c) derive the legacy flags + deduct the new lines
    select jsonb_object_agg(l->>'material_name', 'true'::jsonb) into v_items
    from jsonb_array_elements(v_lines) l;
    for line in select * from jsonb_array_elements(v_lines) loop
      update public.uniform_material set
        quantity_available = quantity_available - (line->>'qty')::int,
        updated_at = now()
      where id = (line->>'material_id')::uuid;
    end loop;
  else
    -- no lines supplied → keep the stored lines and flags untouched
    v_lines := old_row.line_items;
    v_items := coalesce(v_items, old_row.items);
  end if;

  update public.uniform_registry set
    token_number = p_token_number,
    document_type = p_document_type,
    document_number = p_document_number,
    items = coalesce(v_items, '{}'::jsonb),
    line_items = coalesce(v_lines, '[]'::jsonb),
    site_name = nullif(p_site_name,''),
    team_leader_name = nullif(p_team_leader_name,''),
    created_at = p_created_at,
    renewal_date = p_created_at + make_interval(months => v_months)
  where id = p_id and not is_deleted and not is_hidden
  returning * into result;
  if result.id is null then raise exception 'Entry not found'; end if;
  return result;
end; $$;

-- ---------------------------------------------------------------------------
-- 8. delete_uniform_entry — restore the issued stock, then soft-delete
-- ---------------------------------------------------------------------------
create or replace function public.delete_uniform_entry(p_id uuid)
returns void language plpgsql volatile
security definer set search_path = public
as $$
declare
  old_row public.uniform_registry;
  line jsonb;
begin
  if not public.has_menu_permission('uniform_registry') and not public.has_menu_permission('employees') then
    raise exception 'Access denied';
  end if;
  select * into old_row from public.uniform_registry
  where id = p_id and not is_deleted and not is_hidden;
  if old_row.id is null then return; end if;

  -- the issue is annulled → the units go back to the stock
  if jsonb_typeof(old_row.line_items) = 'array' then
    for line in select * from jsonb_array_elements(old_row.line_items) loop
      update public.uniform_material set
        quantity_available = quantity_available + coalesce((line->>'qty')::int, 0),
        updated_at = now()
      where id = (line->>'material_id')::uuid;
    end loop;
  end if;

  update public.uniform_registry set is_deleted = true where id = p_id and not is_deleted;
end; $$;

-- ---------------------------------------------------------------------------
-- 9. get_site_settings / update_site_settings — with uniform_renewal_months
--    (drop + recreate so the new parameter exists with a stable signature)
-- ---------------------------------------------------------------------------
drop function if exists public.update_site_settings(text, text, text, text, text, boolean, text, text, text);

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
    'updated_at', s.updated_at,
    'updated_by_name', v_actor);
end; $$;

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
  p_uniform_renewal_months int default null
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
    raise exception 'Logo is too large — use an image under ~1.5 MB';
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
                                    uniform_renewal_months, updated_at, updated_by)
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
    'updated_at', now(),
    'updated_by_name', v_actor);
end; $$;

grant execute on function public.update_site_settings(text, text, text, text, text, boolean, text, text, text, int) to authenticated;
