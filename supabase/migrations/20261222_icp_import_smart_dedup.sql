-- ============================================================================
-- 20261222 — ICP import smart dedup (bulk paste / Excel)
-- ----------------------------------------------------------------------------
-- Replaces import_icp_records with the smart-date duplicate rule:
--   • a pasted row is a duplicate ONLY when BOTH the name (case- and
--     whitespace-insensitive) AND the unified number match an existing record
--     on the SAME company sheet (previously matched on the UID alone);
--   • a duplicate never rewrites the record any more — ONLY the expiry date
--     is touched, and only when it changes something:
--       existing expiry empty     → set it from the pasted row;
--       existing ≠ pasted date    → refresh to the pasted (latest) date;
--       identical date (or the paste carries none) → skip the row.
--   • calculated_expiry_date is a GENERATED column (actual − 5) so it follows
--     automatically; appointments, branch, class, expenses and the rest of
--     the workflow state are never touched by an import;
--   • the per-row 'mode' ('update' | 'skip') payload field is obsolete and
--     ignored — resolution is fully automatic and identical on every client.
-- ============================================================================

create or replace function public.import_icp_records(p_payload jsonb)
returns jsonb language plpgsql volatile
security definer set search_path = public
as $$
declare
  v_company_id uuid := (p_payload->>'company_id')::uuid;
  v_source text := coalesce(p_payload->>'source', 'icp_paste');
  v_company public.company;
  v_row jsonb;
  v_name text;
  v_uid text;
  v_in_date date;
  v_dup public.icp_tracking_record;
  v_emp uuid;
  v_created int := 0;
  v_updated int := 0;
  v_skipped int := 0;
  v_failed int := 0;
  v_outcomes jsonb := '[]'::jsonb;
  v_batch public.icp_import_batch;
begin
  if not public.has_menu_permission('legal_docs') then
    raise exception 'Access denied';
  end if;

  select * into v_company from public.company where id = v_company_id;
  if v_company.id is null then raise exception 'Company not found'; end if;

  for v_row in select * from jsonb_array_elements(p_payload->'rows') loop
    v_name := btrim(coalesce(v_row->>'employee_name', ''));
    v_uid  := btrim(coalesce(v_row->>'unified_number', ''));
    v_in_date := nullif(btrim(coalesce(v_row->>'actual_icp_expiry_date', '')), '')::date;

    if v_name = '' or (v_row->'errors')::text <> '[]'::text then
      v_failed := v_failed + 1;
      v_outcomes := v_outcomes || jsonb_build_object('name', v_name, 'uid', v_uid, 'outcome', 'failed');
      continue;
    end if;

    -- duplicate = same company sheet + same UID + same name (case/space-insensitive)
    select * into v_dup from public.icp_tracking_record
      where company_id = v_company_id
        and v_uid <> ''
        and btrim(unified_number) = v_uid
        and lower(btrim(employee_name)) = lower(v_name);

    if v_dup.id is not null then
      if v_in_date is not null
         and (v_dup.actual_icp_expiry_date is null or v_dup.actual_icp_expiry_date <> v_in_date) then
        -- ONLY the expiry date changes — calculated_expiry_date is generated,
        -- every workflow field (appointment, branch, class, expenses) stays
        update public.icp_tracking_record set
          actual_icp_expiry_date = v_in_date,
          updated_at             = now()
        where id = v_dup.id;
        insert into public.icp_history (record_id, employee_name, summary, changed_by)
        values (
          v_dup.id, v_name,
          case when v_dup.actual_icp_expiry_date is null
            then 'ICP import set the expiry date to ' || to_char(v_in_date, 'YYYY-MM-DD') || ' (was empty) — no other field changed'
            else 'ICP import updated the expiry date ' || to_char(v_dup.actual_icp_expiry_date, 'YYYY-MM-DD')
                 || ' → ' || to_char(v_in_date, 'YYYY-MM-DD') || ' (latest pasted date) — no other field changed'
          end,
          auth.uid()
        );
        v_updated := v_updated + 1;
        v_outcomes := v_outcomes || jsonb_build_object(
          'name', v_name, 'uid', v_uid,
          'outcome', case when v_dup.actual_icp_expiry_date is null then 'expiry date added' else 'expiry date updated' end
        );
      else
        v_skipped := v_skipped + 1;
        v_outcomes := v_outcomes || jsonb_build_object(
          'name', v_name, 'uid', v_uid,
          -- inside this branch a non-null v_in_date can only equal the
          -- existing date; a null paste date is always "no new expiry date"
          'outcome', case when v_in_date is not null
            then 'skipped — same expiry date'
            else 'skipped — no new expiry date'
          end
        );
      end if;
    else
      -- link a directory employee by exact name (same company preferred)
      select e.id into v_emp from public.employee e
        where lower(e.full_name) = lower(v_name)
        order by (case when e.company_name = v_company.name then 0 else 1 end), e.full_name
        limit 1;
      insert into public.icp_tracking_record (
        company_id, company_name, employee_id, employee_name, arabic_name,
        unified_number, profession, nationality, actual_icp_expiry_date,
        icp_status, tracking_status, created_by
      ) values (
        v_company_id, v_company.name, v_emp, v_name,
        nullif(btrim(coalesce(v_row->>'arabic_name', '')), ''),
        v_uid,
        nullif(btrim(coalesce(v_row->>'profession', '')), ''),
        nullif(btrim(coalesce(v_row->>'nationality', '')), ''),
        v_in_date,
        nullif(btrim(coalesce(v_row->>'icp_status', '')), ''),
        'pending', auth.uid()
      );
      v_created := v_created + 1;
      v_outcomes := v_outcomes || jsonb_build_object('name', v_name, 'uid', v_uid, 'outcome', 'created');
    end if;
  end loop;

  insert into public.icp_import_batch (
    company_id, company_name, source, imported_by, total_detected,
    successful, updated, skipped, failed, source_text, results_json
  ) values (
    v_company_id, v_company.name, v_source, auth.uid(),
    jsonb_array_length(p_payload->'rows'),
    v_created, v_updated, v_skipped, v_failed,
    coalesce(p_payload->>'raw_text', ''), v_outcomes::text
  ) returning * into v_batch;

  return jsonb_build_object(
    'created', v_created, 'updated', v_updated, 'skipped', v_skipped, 'failed', v_failed,
    'batch', jsonb_build_object(
      'id', v_batch.id, 'company_id', v_batch.company_id, 'company_name', v_batch.company_name,
      'source', v_batch.source,
      'imported_by_name', (select coalesce(name, email) from public.profiles where id = v_batch.imported_by),
      'imported_at', v_batch.imported_at, 'total_detected', v_batch.total_detected,
      'successful', v_batch.successful, 'updated', v_batch.updated, 'skipped', v_batch.skipped,
      'failed', v_batch.failed, 'source_text', v_batch.source_text, 'results_json', v_batch.results_json
    )
  );
end; $$;
