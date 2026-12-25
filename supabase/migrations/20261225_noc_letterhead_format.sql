-- ============================================================================
-- 20261225_noc_letterhead_format — NOC reference-letter restyle
-- ----------------------------------------------------------------------------
-- The NOC output now follows the reference letter's format: built-in vector
-- letterhead (ASM-style branding) for the soft copy when no artwork is
-- uploaded, footer tagline bar on every page, the Sn.No Continues | Name |
-- Trade | Company | Nationality | Passport table and the stacked closing
-- block. This migration:
--   1. updates the layout_config column defaults (36mm header band, 14mm
--      footer band, the reference letter's footer tagline);
--   2. backfills the tagline onto existing templates / NOC records so their
--      soft copies carry the footer bar (reserves stay as issued — only
--      templates still on the old default shape move to the new reserves);
--   3. refreshes save_noc_template's fallback defaults (new layout shape +
--      the reference letter's "Thanks & Regard" closing).
-- ============================================================================

-- 1) new column defaults -------------------------------------------------------
alter table public.noc_template
  alter column layout_config set default
    '{"letterhead_reserve_mm":36,"footer_reserve_mm":14,"footer_tagline":"Combination of Skills, Strength, Life & Ethics"}'::jsonb;

alter table public.noc_record
  alter column layout_config set default
    '{"letterhead_reserve_mm":36,"footer_reserve_mm":14,"footer_tagline":"Combination of Skills, Strength, Life & Ethics"}'::jsonb;

-- 2) backfill -------------------------------------------------------------------
-- templates still on the old default layout move to the new reserves + tagline
update public.noc_template
   set layout_config = layout_config
     || '{"letterhead_reserve_mm":36,"footer_reserve_mm":14,"footer_tagline":"Combination of Skills, Strength, Life & Ethics"}'::jsonb
 where layout_config->>'letterhead_reserve_mm' = '42'
   and layout_config->>'footer_reserve_mm' = '20';

-- every NOC (draft or issued) gains the footer tagline key; reserves keep
-- their frozen values so issued documents never reflow
update public.noc_record
   set layout_config = layout_config
     || '{"footer_tagline":"Combination of Skills, Strength, Life & Ethics"}'::jsonb
 where not (layout_config ? 'footer_tagline');

-- 3) save_noc_template fallbacks (exact refresh of the 20261225 version with
--    the restyled defaults; body otherwise identical) ---------------------------
create or replace function public.save_noc_template(p_payload jsonb)
returns jsonb language plpgsql
security definer set search_path = public
as $$
declare
  v_id uuid := nullif(p_payload->>'id', '')::uuid;
  v_company_id uuid := nullif(p_payload->>'company_id', '')::uuid;
  v_name text := btrim(coalesce(p_payload->>'name', ''));
  v_subject text := btrim(coalesce(p_payload->>'subject', ''));
  v_body text := btrim(coalesce(p_payload->>'body_content', ''));
  v_closing text := coalesce(nullif(btrim(p_payload->>'closing_content'), ''), 'Thanks & Regard');
  v_description text := nullif(btrim(coalesce(p_payload->>'description', '')), '');
  v_layout jsonb := coalesce(
    p_payload->'layout_config',
    '{"letterhead_reserve_mm":36,"footer_reserve_mm":14,"footer_tagline":"Combination of Skills, Strength, Life & Ethics"}'::jsonb);
  v_is_active boolean := coalesce((p_payload->>'is_active')::boolean, true);
  v_tpl public.noc_template;
begin
  if not public.has_menu_permission('noc') then
    raise exception 'Access denied';
  end if;
  if v_name is null or v_name = '' then raise exception 'Template name is required'; end if;
  if v_subject is null or v_subject = '' then raise exception 'Subject is required'; end if;
  if v_body is null or v_body = '' then raise exception 'Body content is required'; end if;
  if v_company_id is not null and not exists (select 1 from public.company c where c.id = v_company_id) then
    raise exception 'Issuing company not found';
  end if;

  if v_id is not null then
    select * into v_tpl from public.noc_template where id = v_id;
    if v_tpl.id is null then raise exception 'Template not found'; end if;

    update public.noc_template set
      name = v_name,
      description = v_description,
      company_id = v_company_id,
      subject = v_subject,
      body_content = v_body,
      closing_content = v_closing,
      layout_config = v_layout,
      is_active = v_is_active,
      version = v_tpl.version + 1,       -- every save bumps the version
      updated_at = now()
    where id = v_id
    returning * into v_tpl;

    insert into public.noc_template_version
      (template_id, version_number, template_name, subject, body_content,
       closing_content, layout_config, created_by)
    values
      (v_tpl.id, v_tpl.version, v_tpl.name, v_tpl.subject, v_tpl.body_content,
       v_tpl.closing_content, v_tpl.layout_config, auth.uid());
  else
    insert into public.noc_template
      (name, description, company_id, subject, body_content, closing_content,
       layout_config, is_active, version, created_by)
    values
      (v_name, v_description, v_company_id, v_subject, v_body, v_closing,
       v_layout, v_is_active, 1, auth.uid())
    returning * into v_tpl;

    insert into public.noc_template_version
      (template_id, version_number, template_name, subject, body_content,
       closing_content, layout_config, created_by)
    values
      (v_tpl.id, 1, v_tpl.name, v_tpl.subject, v_tpl.body_content,
       v_tpl.closing_content, v_tpl.layout_config, auth.uid());
  end if;

  return public.noc_template_json(v_tpl);
end;
$$;
