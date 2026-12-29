#!/usr/bin/env python3
"""Generate supabase/migrations/20270102c_multi_leaders_site_supervisors.sql:
employee supervisor designation columns + MULTIPLE team leaders / supervisors
per site (single-leader conflict removed) + delete_site cleanup + shared-sheet
supervisor flag."""
import sys
sys.path.insert(0, '/home/z/my-project/scripts')
from extract_sql_fn import extract  # noqa: E402

MIG = '/home/z/my-project/supabase/migrations/20261219b_employee_branch.sql'
SHEET_MIG = '/home/z/my-project/supabase/migrations/20261108b_attendance_paper_share.sql'

SUP_DECL = (
    "declare v_sup_site uuid := nullif(v_payload->>'supervisor_site_id','');\n"
    "declare v_is_sup boolean := coalesce((v_payload->>'is_site_supervisor')::boolean, false);\n"
)

CONFLICT_CREATE = """  if v_is_leader and v_leader_site is not null then
    select * into conflicting from public.employee
      where is_team_leader and team_leader_site_id = v_leader_site and status <> 'deleted' limit 1;
    if conflicting.id is not null then
      raise exception 'Another employee (%) is already the team leader of this site', conflicting.full_name;
    end if;
  end if;

"""

CONFLICT_UPDATE = """  if v_is_leader and v_leader_site is not null then
    select * into conflicting from public.employee
      where is_team_leader and team_leader_site_id = v_leader_site
        and status <> 'deleted' and id <> p_id limit 1;
    if conflicting.id is not null then
      raise exception 'Another employee (%) is already the team leader of this site', conflicting.full_name;
    end if;
  end if;

"""

SET_SUPERVISOR = """    is_site_supervisor  = case when (v_payload ? 'is_site_supervisor')
                                then coalesce((v_payload->>'is_site_supervisor')::boolean, false)
                                else public.employee.is_site_supervisor end,
    supervisor_site_id  = case when (v_payload ? 'is_site_supervisor')
                                then (case when coalesce((v_payload->>'is_site_supervisor')::boolean, false)
                                           then nullif(v_payload->>'supervisor_site_id','')::uuid
                                           else null end)
                                else public.employee.supervisor_site_id end,
"""


def patch_create(src: str) -> str:
    assert CONFLICT_CREATE in src
    out = src.replace(CONFLICT_CREATE, '')
    out = out.replace(
        "declare v_is_leader boolean := coalesce((v_payload->>'is_team_leader')::boolean, false);\n",
        "declare v_is_leader boolean := coalesce((v_payload->>'is_team_leader')::boolean, false);\n" + SUP_DECL,
    )
    out = out.replace(
        "    id_number, id_status, current_site_id, branch_id, rating, status, photo, is_team_leader, team_leader_site_id,\n",
        "    id_number, id_status, current_site_id, branch_id, rating, status, photo, is_team_leader, team_leader_site_id,\n"
        "    is_site_supervisor, supervisor_site_id,\n",
    )
    out = out.replace(
        "    v_site, v_branch, 5.0, 'active', nullif(v_payload->>'photo',''), v_is_leader, v_leader_site, v_camp,\n",
        "    v_site, v_branch, 5.0, 'active', nullif(v_payload->>'photo',''), v_is_leader, v_leader_site,\n"
        "    v_is_sup, case when v_is_sup then v_sup_site else null end,\n"
        "    v_camp,\n",
    )
    assert 'is_site_supervisor' in out
    return out


def patch_update(src: str) -> str:
    assert CONFLICT_UPDATE in src
    out = src.replace(CONFLICT_UPDATE, '')
    out = out.replace(
        "declare v_is_leader boolean := coalesce((v_payload->>'is_team_leader')::boolean, false);\n",
        "declare v_is_leader boolean := coalesce((v_payload->>'is_team_leader')::boolean, false);\n" + SUP_DECL,
    )
    out = out.replace(
        "    team_leader_site_id = case when v_is_leader then v_leader_site else null end,\n",
        "    team_leader_site_id = case when v_is_leader then v_leader_site else null end,\n"
        + SET_SUPERVISOR,
    )
    assert 'is_site_supervisor' in out
    return out


def patch_sheet_snapshot(src: str) -> str:
    old = ("      coalesce(coalesce((select t.name from public.trades t where t.id = emp.trade_id), emp.position), '') ilike '%supervisor%'\n"
           "        as is_supervisor,")
    new = ("      ( (emp.is_site_supervisor and emp.supervisor_site_id = p_link.site_id)\n"
           "        or coalesce(coalesce((select t.name from public.trades t where t.id = emp.trade_id), emp.position), '') ilike '%supervisor%' )\n"
           "        as is_supervisor,")
    assert old in src
    return src.replace(old, new)


HEADER = '''-- ============================================================================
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
'''

MID = '''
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
'''

FOOTER = '''
revoke execute on function public.build_shared_sheet_snapshot(uuid) from public;
grant execute on function public.build_shared_sheet_snapshot(uuid) to authenticated;
'''


def main() -> None:
    ce = patch_create(extract(MIG, 26))
    ue = patch_update(extract(MIG, 132))
    sheet = patch_sheet_snapshot(extract(SHEET_MIG, 34))

    out = (
        HEADER
        + '-- 2a. create_employee\n' + ce + '\n'
        + '-- 2b. update_employee (missing supervisor keys keep the stored values)\n' + ue + '\n'
        + MID + sheet + FOOTER
    )
    path = '/home/z/my-project/supabase/migrations/20270102c_multi_leaders_site_supervisors.sql'
    with open(path, 'w') as f:
        f.write(out)
    print(f'wrote {path} ({len(out.splitlines())} lines)')


if __name__ == '__main__':
    main()
