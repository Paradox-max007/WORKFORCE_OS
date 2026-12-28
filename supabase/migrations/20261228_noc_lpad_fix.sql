-- ============================================================================
-- FIX: "function lpad(integer, integer, unknown) does not exist"
--
-- finalise_noc built the NOC reference with
--     lpad(coalesce(v_max, 0) + 1, 4, '0')
-- lpad() is declared lpad(text, integer, text) and PL/pgSQL performs no
-- implicit integer → text cast, so every finalisation aborted at runtime
-- (the function compiled fine — PL/pgSQL resolves calls lazily).
--
-- This migration re-creates finalise_noc with the counter cast to text:
--     lpad((coalesce(v_max, 0) + 1)::text, 4, '0')
-- Run this single file on the live database — nothing else is required.
-- ============================================================================
create or replace function public.finalise_noc(p_id uuid, p_payload jsonb default null)
returns jsonb language plpgsql
security definer set search_path = public
as $$
declare
  v_rec public.noc_record;
  v_year integer;
  v_max integer;
  v_reference text;
  v_site_id uuid;
  v_emp_rec record;
begin
  if not public.has_menu_permission('legal_docs') then
    raise exception 'Access denied';
  end if;

  select * into v_rec from public.noc_record where id = p_id;
  if v_rec.id is null then raise exception 'NOC record not found'; end if;
  if v_rec.status <> 'draft' then raise exception 'This NOC is already finalised'; end if;

  -- optional last edit (reuses the draft writer's validation + snapshots)
  if p_payload is not null then
    perform public.save_noc_record(p_payload || jsonb_build_object('id', p_id));
    select * into v_rec from public.noc_record where id = p_id;
  end if;

  -- finalisation validation (everything must be filled)
  if coalesce(v_rec.subject, '') = '' then raise exception 'Subject is required'; end if;
  if coalesce(v_rec.body_content, '') = '' then raise exception 'The declaration paragraph is required'; end if;
  if v_rec.branch_id is null then
    raise exception 'Select the branch this NOC is prepared for';
  end if;
  if not exists (select 1 from public.noc_employee ne where ne.noc_id = p_id) then
    raise exception 'Select at least one employee';
  end if;

  -- transactional reference numbering (concurrent finalisations serialize)
  v_year := extract(year from v_rec.noc_date)::integer;
  perform pg_advisory_xact_lock(hashtext('noc_reference_' || v_year::text));
  select max(nullif(regexp_replace(noc_reference, '^\D+\d{4}-(\d+)$', '\1'), '')::integer)
    into v_max
  from public.noc_record
  where noc_reference like 'NOC-' || v_year::text || '-%';
  -- lpad() takes (text, int, text) — PL/pgSQL does not implicitly cast
  -- integer → text, so the counter MUST be cast or finalisation dies with
  -- "function lpad(integer, integer, unknown) does not exist".
  v_reference := 'NOC-' || v_year::text || '-' || lpad((coalesce(v_max, 0) + 1)::text, 4, '0');

  update public.noc_record set
    noc_reference = v_reference,
    status = 'generated',
    finalised_at = now(),
    updated_at = now()
  where id = p_id
  returning * into v_rec;

  -- auto-register the project as a site (only when not a known site yet —
  -- case-insensitive name match, the same uniqueness rule as create_site)
  if not exists (
    select 1 from public.site s
    where lower(s.name) = lower(btrim(v_rec.project_name))
  ) then
    insert into public.site (name, client_name, project_name, supervisor, branch_id)
    values (btrim(v_rec.project_name),
            nullif(btrim(v_rec.recipient_company), ''),
            btrim(v_rec.project_name),
            null,
            v_rec.branch_id)
    returning id into v_site_id;

    update public.noc_record set created_site_id = v_site_id where id = p_id;

    -- the NOC's team → the new site (roster employees only; every move is
    -- logged in site_transfer with today's effective date, exactly like a
    -- move made from the employee form). Deploying to the new project ends
    -- any leadership of a previous site (same rule as update_site when a
    -- site is deactivated) — the NEW site starts leaderless; its team
    -- leader is set later from the site details.
    for v_emp_rec in
      select e.id as emp_id, e.current_site_id as prev_site
      from public.noc_employee ne
      join public.employee e on e.id = ne.employee_id
      where ne.noc_id = p_id
        and ne.employee_id is not null
        and e.status in ('active', 'on_leave', 'pending_deletion')
    loop
      if v_emp_rec.prev_site is distinct from v_site_id then
        update public.employee set
          current_site_id = v_site_id,
          is_team_leader = case when team_leader_site_id = v_site_id then is_team_leader else false end,
          team_leader_site_id = case when team_leader_site_id = v_site_id then team_leader_site_id else null end,
          updated_at = now()
        where id = v_emp_rec.emp_id;
        insert into public.site_transfer (employee_id, from_site_id, to_site_id, effective_date)
        values (v_emp_rec.emp_id, v_emp_rec.prev_site, v_site_id,
                (now() at time zone 'Asia/Dubai')::date);
      end if;
    end loop;
  end if;

  -- generated-document metadata (both output modes)
  delete from public.noc_document where noc_id = p_id;
  insert into public.noc_document (noc_id, document_type, file_name, storage_path)
  values
    (p_id, 'with_letterhead',
     v_reference || '-' || replace(v_rec.recipient_company, ' ', '-') || '-WITH-LETTERHEAD.PDF',
     'generated/' || p_id::text || '/with-letterhead.pdf'),
    (p_id, 'without_letterhead',
     v_reference || '-' || replace(v_rec.recipient_company, ' ', '-') || '-WITHOUT-LETTERHEAD.PDF',
     'generated/' || p_id::text || '/without-letterhead.pdf');

  return public.noc_record_json((select r from public.noc_record r where r.id = p_id));
end;
$$;
