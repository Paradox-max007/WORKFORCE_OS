#!/usr/bin/env python3
"""Sync supabase/schema.sql with the 20270102a/b/c migrations (fresh-install
path): new columns, camp replica identity, salary helpers + the three
settings-driven salary functions, the settings RPCs, and the employee /
delete_site / shared-sheet functions (multiple leaders + supervisors)."""
import sys
sys.path.insert(0, '/home/z/my-project/scripts')
from extract_sql_fn import extract  # noqa: E402

SCHEMA = '/home/z/my-project/supabase/schema.sql'
MIG_B = '/home/z/my-project/supabase/migrations/20270102b_salary_qualification_settings.sql'
MIG_C = '/home/z/my-project/supabase/migrations/20270102c_multi_leaders_site_supervisors.sql'


def read(p):
    with open(p) as f:
        return f.read()


def replace_once(hay, old, new, label):
    assert hay.count(old) == 1, f'{label}: expected 1 occurrence, found {hay.count(old)}'
    return hay.replace(old, new, 1)


def replace_fn(src, start_line, new_text, label):
    """replace the function definition starting at start_line with new_text"""
    old = extract(SCHEMA_ORIG := SCHEMA, start_line)
    assert src.count(old) == 1, f'{label}: old definition not unique ({src.count(old)})'
    return src.replace(old, new_text.rstrip('\n') + '\n', 1)


schema = read(SCHEMA)
mig_b = read(MIG_B)
mig_c = read(MIG_C)

# ---------------------------------------------------------------------------
# 1. employee CREATE TABLE — branch + supervisor designation columns
# ---------------------------------------------------------------------------
schema = replace_once(
    schema,
    """  is_team_leader      boolean not null default false,
  team_leader_site_id uuid references public.site(id) on delete set null,
""",
    """  is_team_leader      boolean not null default false,
  team_leader_site_id uuid references public.site(id) on delete set null,
  -- explicit employee branch (Add / Edit Employee form — 20261219b)
  branch_id           uuid references public.branch(id) on delete set null,
  -- site SUPERVISOR designation (Sites page — 20270102c); multiple per site
  is_site_supervisor  boolean not null default false,
  supervisor_site_id  uuid references public.site(id) on delete set null,
""",
    'employee table columns',
)

# ---------------------------------------------------------------------------
# 2. site_settings CREATE TABLE — the qualification rule columns
# ---------------------------------------------------------------------------
schema = replace_once(
    schema,
    """  -- popup alert switches (20261231) — ICP expiry + camp rent are independent
  notif_icp_expiry_enabled boolean not null default true,
  notif_camp_rent_enabled boolean not null default true,
  updated_at   timestamptz,
  updated_by   uuid
);""",
    """  -- popup alert switches (20261231) — ICP expiry + camp rent are independent
  notif_icp_expiry_enabled boolean not null default true,
  notif_camp_rent_enabled boolean not null default true,
  -- experienced (qualified) rate rule (20270102b) — Site Settings page
  salary_qualification_hours int not null default 1000 check (salary_qualification_hours between 1 and 99999),
  salary_qualification_months int not null default 6 check (salary_qualification_months between 1 and 60),
  updated_at   timestamptz,
  updated_by   uuid
);""",
    'site_settings columns',
)

# ---------------------------------------------------------------------------
# 3. camp replica identity (section 14 — realtime publication)
# ---------------------------------------------------------------------------
schema = replace_once(
    schema,
    """alter table public.employee         replica identity full;
alter table public.uniform_registry replica identity full;
alter table public.uniform_material replica identity full;""",
    """alter table public.employee         replica identity full;
alter table public.uniform_registry replica identity full;
alter table public.uniform_material replica identity full;
-- camp UPDATEs (rent due date / mark paid) must stream too — without this,
-- Realtime DROPS camp UPDATE events and the Camps page waits for a refresh
alter table public.camp              replica identity full;""",
    'camp replica identity',
)

# ---------------------------------------------------------------------------
# 4. the three salary functions + the threshold helpers
# ---------------------------------------------------------------------------
HELPERS = """
-- ---------------------------------------------------------------------------
-- Configurable salary qualification rule (20270102b) — the experienced
-- (qualified) rate applies at salary_qualification_hours lifetime hours OR
-- salary_qualification_months months of employment (Site Settings page).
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
"""

gese_old = extract(SCHEMA, 2575)
schema = replace_once(schema, gese_old, HELPERS + read('/tmp/gen_gese.sql').rstrip('\n'), 'get_employee_salary_eligibility')

cep_old = extract(SCHEMA, 7802)
schema = replace_once(schema, cep_old, read('/tmp/gen_cep.sql').rstrip('\n'), 'calculate_employee_payroll')

gss_old = extract(SCHEMA, 11022)
schema = replace_once(schema, gss_old, read('/tmp/gen_gss.sql').rstrip('\n'), 'get_salary_sheet')

# ---------------------------------------------------------------------------
# 5. get_site_settings / update_site_settings live ONLY in the migrations
#    (20261114 created them; 20270102b recreates them with the new params) —
#    schema.sql never carried them, so nothing to sync here.
# ---------------------------------------------------------------------------

# ---------------------------------------------------------------------------
# 6. create_employee / update_employee / delete_site / shared-sheet snapshot
# ---------------------------------------------------------------------------
def slice_between(text, start_marker, end_marker):
    i = text.index(start_marker)
    j = text.index(end_marker, i)
    return text[i:j]


ce_new = slice_between(mig_c, '-- 2a. create_employee\n', '\n-- 2b. update_employee')
ue_new = slice_between(mig_c, '-- 2b. update_employee (missing supervisor keys keep the stored values)\n', '\n-- ---------------------------------------------------------------------------\n-- 3. delete_site')
ce_old = extract(SCHEMA, 3642)
schema = replace_once(schema, ce_old, ce_new.rstrip('\n'), 'create_employee')
ue_old = extract(SCHEMA, 3742)
schema = replace_once(schema, ue_old, ue_new.rstrip('\n'), 'update_employee')

ds_new = slice_between(mig_c, 'drop function if exists public.delete_site(uuid);', 'grant execute on function public.delete_site(uuid) to authenticated;')
ds_old = extract(SCHEMA, 701)
schema = replace_once(schema, ds_old, ds_new.rstrip('\n') + '\ngrant execute on function public.delete_site(uuid) to authenticated;', 'delete_site')

bss_new = slice_between(mig_c, 'create or replace function public.build_shared_sheet_snapshot(', '\nrevoke execute on function public.build_shared_sheet_snapshot(uuid) from public;')
bss_old = extract(SCHEMA, 7476)
schema = replace_once(schema, bss_old, bss_new.rstrip('\n'), 'build_shared_sheet_snapshot')

with open(SCHEMA, 'w') as f:
    f.write(schema)
print('schema.sql synced OK')
