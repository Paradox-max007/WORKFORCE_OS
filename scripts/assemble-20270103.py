#!/usr/bin/env python3
"""Generate supabase/migrations/20270103_site_settings_column_guards.sql —
the self-sufficient REPAIR file for hosted databases hitting
  column "uniform_renewal_months" of relation "site_settings" does not exist
(the DB skipped 20261127b, so the column never existed; the settings functions
recreated by 20261231 / 20270102b reference it). The file re-asserts every
site_settings column AND the LATEST get/update_site_settings signatures, so a
single run repairs ANY partial migration history."""

REPO = '/home/z/my-project'

with open(f'{REPO}/supabase/migrations/20270102b_salary_qualification_settings.sql') as f:
    mig_b = f.read()

# slice section 4 (settings RPCs) from 20270102b — keeps the two files identical
start = mig_b.index('-- ---------------------------------------------------------------------------\n-- 4. get_site_settings / update_site_settings')
SETTINGS_RPCS = mig_b[start:].rstrip('\n')

HEADER = '''-- ============================================================================
-- 20270103 — site_settings column guards (REPAIR for partial migration
--            histories)
-- ----------------------------------------------------------------------------
-- SYMPTOM (runtime, app toast or SQL editor):
--   column "uniform_renewal_months" of relation "site_settings" does not exist
--
-- CAUSE: uniform_renewal_months is added by 20261127b_uniform_materials.sql.
-- A hosted database whose migration history skipped 20261127b never got the
-- column, but the settings functions recreated by 20261231 / 20270102b
-- reference it — so get_site_settings / update_site_settings fail at runtime
-- (the app silently falls back to defaults for reads and toasts this error on
-- every save).
--
-- REPAIR (this file — safe to run on ANY database state, any number of times):
--   1. (re-)assert EVERY site_settings column the settings functions use:
--        uniform_renewal_months        (20261127b)
--        notif_icp_expiry_enabled      (20261231)
--        notif_camp_rent_enabled       (20261231)
--        salary_qualification_hours    (20270102b)
--        salary_qualification_months   (20270102b)
--   2. re-create get_site_settings / update_site_settings with the LATEST
--      signature (all parameters, incl. the notification switches and the
--      salary qualification rule) — repairing databases whose functions were
--      left on an older signature, whatever ran before.
--
-- NOTE: this file intentionally does NOT run 20261127b itself — that migration
-- also recreates the settings functions with an OLDER signature. Running IT
-- after 20261231/20270102b would downgrade them; this file is the correct
-- repair. If you also need the uniform material catalog (20261127b) on a
-- database that skipped it, run 20261127b FIRST and then THIS file again to
-- restore the newest function signatures.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. column guards — every column the settings functions reference
-- ---------------------------------------------------------------------------
alter table public.site_settings
  add column if not exists uniform_renewal_months int not null default 6;
alter table public.site_settings
  add column if not exists notif_icp_expiry_enabled boolean not null default true;
alter table public.site_settings
  add column if not exists notif_camp_rent_enabled boolean not null default true;
alter table public.site_settings
  add column if not exists salary_qualification_hours int not null default 1000;
alter table public.site_settings
  add column if not exists salary_qualification_months int not null default 6;

do $$ begin
  alter table public.site_settings
    add constraint uniform_renewal_months_range
    check (uniform_renewal_months between 1 and 60);
exception when duplicate_object then null; end $$;

do $$ begin
  alter table public.site_settings
    add constraint site_settings_qual_hours_range check (salary_qualification_hours between 1 and 99999);
exception when duplicate_object then null; end $$;

do $$ begin
  alter table public.site_settings
    add constraint site_settings_qual_months_range check (salary_qualification_months between 1 and 60);
exception when duplicate_object then null; end $$;

-- ---------------------------------------------------------------------------
-- 2. the settings RPCs — re-asserted at the LATEST signature
-- ---------------------------------------------------------------------------
'''

out = HEADER + SETTINGS_RPCS + '\n'
path = f'{REPO}/supabase/migrations/20270103_site_settings_column_guards.sql'
with open(path, 'w') as f:
    f.write(out)
print(f'wrote {path} ({len(out.splitlines())} lines)')
