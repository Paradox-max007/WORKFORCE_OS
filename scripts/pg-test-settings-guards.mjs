// Reproduces the PRODUCTION incident and validates the 20270103 repair:
//
//   [A] FAITHFUL REPRO of the user's hosted DB:
//       1. fresh schema, then DROP site_settings.uniform_renewal_months
//          (simulates a hosted DB whose history skipped 20261127b)
//       2. apply the ORIGINAL 20261231 + 20270102b (pre-fix, from git HEAD —
//          exactly what the user already ran) → they succeed (plpgsql does
//          not validate columns at creation) but
//       3. get_site_settings / update_site_settings FAIL at runtime with
//          'column "uniform_renewal_months" of relation "site_settings"
//          does not exist'  ← the reported error
//       4. apply 20270103_site_settings_column_guards.sql (the repair) →
//          both RPCs work, every column + the LATEST signature present
//       5. re-run 20270103 → still works (idempotent)
//
//   [B] HARDENED CHAIN on a DB missing ALL five columns:
//       drop uniform_renewal_months + both notif switches + both salary
//       columns → run the FULL migration chain (hardened 20261231 +
//       20270102b carry the guards) → RPCs work, salary engine reads the
//       configured rule.
import { createRequire } from 'module';
import { readFileSync, readdirSync, rmSync } from 'node:fs';
import { execSync } from 'node:child_process';

const require = createRequire('/tmp/pgtest/');
const { Client } = require('pg');
const { default: EmbeddedPostgres } = await import(
  '/tmp/pgtest/node_modules/embedded-postgres/dist/index.js'
);

const log = (...a) => console.log(...a);
let failures = 0;
const check = (label, cond, extra = '') => {
  if (cond) log(`  PASS  ${label}`);
  else {
    failures += 1;
    log(`  FAIL  ${label} ${extra}`);
  }
};

const PG_DIR = '/tmp/pgtest/data3';
const PORT = 5435;
rmSync(PG_DIR, { recursive: true, force: true });

const pg = new EmbeddedPostgres({
  databaseDir: PG_DIR, user: 'postgres', password: 'postgres',
  port: PORT, persistent: false,
});
await pg.initialise();
await pg.start();
await pg.createDatabase('pulse');

const db = new Client({
  host: 'localhost', port: PORT, user: 'postgres',
  password: 'postgres', database: 'pulse',
});
await db.connect();

const file = (p) => readFileSync(p, 'utf8');
// the PRE-FIX versions of 20261231 / 20270102b (what the user actually ran on
// their hosted DB). d62ee2b later hardened BOTH files in place, so HEAD no
// longer carries the original bodies — the repro pins each file to the last
// commit that still had the pre-fix body.
const gitShow = (p, ref) => execSync(`git show ${ref}:${p}`, { cwd: '/home/z/my-project' }).toString();

// ---------------------------------------------------------------------------
// 1. Supabase stubs + base schema
// ---------------------------------------------------------------------------
log('\n[1] stubs + schema');
await db.query(`
create schema if not exists auth;
create table if not exists auth.users (
  id uuid primary key, email text unique, encrypted_password text,
  email_confirmed_at timestamptz default now(),
  raw_user_meta_data jsonb default '{}'::jsonb,
  created_at timestamptz default now(), updated_at timestamptz default now()
);
create or replace function auth.uid() returns uuid language sql stable as
  $$ select nullif(current_setting('pulse.uid', true), '')::uuid $$;
create schema if not exists storage;
create table if not exists storage.buckets (
  id text primary key, name text, public boolean default false,
  file_size_limit integer, allowed_mime_types text[],
  created_at timestamptz default now(), updated_at timestamptz default now()
);
create table if not exists storage.objects (
  id uuid primary key default gen_random_uuid(),
  bucket_id text references storage.buckets(id),
  name text, owner uuid, metadata jsonb default '{}'::jsonb,
  version bigint default 1,
  created_at timestamptz default now(), updated_at timestamptz default now()
);
do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role nologin; end if;
end $$;
create publication supabase_realtime;
create or replace function public.is_super_admin() returns boolean language sql stable as $$ select false $$;
create or replace function public.is_staff() returns boolean language sql stable as $$ select false $$;
create or replace function public.has_menu_permission(p_menu_key text) returns boolean language sql stable as $$ select false $$;
`);
await db.query(file('/home/z/my-project/supabase/schema.sql'));
log('  schema ok');

// seed super admin
const SUPER = '11111111-1111-1111-1111-111111111111';
await db.query(`insert into auth.users (id, email) values ('${SUPER}', 'super@pulse.app')`);
await db.query(`select set_config('pulse.uid', '${SUPER}', false)`);
check('super admin seeded', true);

// ---------------------------------------------------------------------------
// [A] the user's exact state
// ---------------------------------------------------------------------------
log('\n[2] REPRO: drop uniform_renewal_months (hosted DB skipped 20261127b)');
await db.query('alter table public.site_settings drop column if exists uniform_renewal_months');
const { rows: colsBefore } = await db.query(
  `select count(*)::int as n from information_schema.columns
   where table_schema='public' and table_name='site_settings' and column_name='uniform_renewal_months'`);
check('uniform_renewal_months is GONE (user state)', colsBefore[0].n === 0);

log('\n[3] apply the ORIGINAL 20261231 + 20270102b (what the user already ran)');
// pre-fix versions straight from the commits that still carried them
// (d62ee2b later hardened both files in place, so HEAD is no longer pre-fix)
await db.query(gitShow('supabase/migrations/20261231_camp_rent_notifications.sql', '1b896a9'));
log('  original 20261231 applied');
await db.query(gitShow('supabase/migrations/20270102b_salary_qualification_settings.sql', 'b0c3842'));
log('  original 20270102b applied');
check('both migrations applied without error (plpgsql defers column checks)', true);

// get_site_settings must fail — the read path (SELECT * INTO a record) reports
// "record ... has no field", the user's exact error text comes from the UPDATE
// path below; both name uniform_renewal_months
let readErr = null;
try {
  await db.query('select public.get_site_settings() as r');
} catch (e) { readErr = e.message; }
check('get_site_settings fails (read path — record has no field / column missing)',
  /uniform_renewal_months/.test(readErr ?? '') && /does not exist|has no field/.test(readErr ?? ''),
  `got: ${readErr}`);
let writeErr = null;
try {
  await db.query(`select public.update_site_settings(
    'PULSE Workforce', null, null, null, null, null, null, null, null, null, null, null, null, null)`);
} catch (e) { writeErr = e.message; }
check('update_site_settings fails the same way',
  /uniform_renewal_months.*does not exist/.test(writeErr ?? ''), `got: ${writeErr}`);

log('\n[4] THE REPAIR: apply 20270103_site_settings_column_guards.sql');
await db.query(file('/home/z/my-project/supabase/migrations/20270103_site_settings_column_guards.sql'));
log('  repair applied');

const { rows: fixed1 } = await db.query('select public.get_site_settings() as r');
check('get_site_settings WORKS after the repair', fixed1[0].r.uniform_renewal_months === 6,
  `uniform_renewal_months = ${fixed1[0].r.uniform_renewal_months}`);
check('salary qualification values readable (1000 / 6)',
  fixed1[0].r.salary_qualification_hours === 1000 && fixed1[0].r.salary_qualification_months === 6,
  `got ${fixed1[0].r.salary_qualification_hours}/${fixed1[0].r.salary_qualification_months}`);
check('notification switches readable (true / true)',
  fixed1[0].r.notif_icp_expiry_enabled === true && fixed1[0].r.notif_camp_rent_enabled === true);

// full 14-arg update round-trip (the app's exact call shape)
const { rows: upd } = await db.query(
  `select public.update_site_settings(
     null, null, null, null, null, null, null, null, null, null,
     null, null, 900, 4) as r`);
check('update_site_settings round-trip works (900 h / 4 months)',
  upd[0].r.salary_qualification_hours === 900 && upd[0].r.salary_qualification_months === 4,
  `got ${upd[0].r.salary_qualification_hours}/${upd[0].r.salary_qualification_months}`);
check('uniform_renewal_months untouched by the patch (6)',
  upd[0].r.uniform_renewal_months === 6, `got ${upd[0].r.uniform_renewal_months}`);
check('project_name survived (PULSE Workforce)',
  upd[0].r.project_name === 'PULSE Workforce', `got ${upd[0].r.project_name}`);
check('helpers follow the repaired rule (900)',
  (await db.query('select public.salary_qual_hours() as r')).rows[0].r === 900);

// idempotency — run the repair again
await db.query(file('/home/z/my-project/supabase/migrations/20270103_site_settings_column_guards.sql'));
const { rows: fixed2 } = await db.query('select public.get_site_settings() as r');
check('repair is idempotent (second run ok, values kept)',
  fixed2[0].r.salary_qualification_hours === 900 && fixed2[0].r.uniform_renewal_months === 6);

// ---------------------------------------------------------------------------
// [B] hardened chain on a DB missing ALL five columns
// ---------------------------------------------------------------------------
log('\n[5] HARDENED CHAIN: drop ALL five columns, run the full migration chain');
const pg2 = new EmbeddedPostgres({
  databaseDir: '/tmp/pgtest/data4', user: 'postgres', password: 'postgres',
  port: 5436, persistent: false,
});
rmSync('/tmp/pgtest/data4', { recursive: true, force: true });
await pg2.initialise();
await pg2.start();
await pg2.createDatabase('pulse2');
const db2 = new Client({
  host: 'localhost', port: 5436, user: 'postgres',
  password: 'postgres', database: 'pulse2',
});
await db2.connect();
await db2.query(`
create schema if not exists auth;
create table if not exists auth.users (
  id uuid primary key, email text unique, encrypted_password text,
  email_confirmed_at timestamptz default now(),
  raw_user_meta_data jsonb default '{}'::jsonb,
  created_at timestamptz default now(), updated_at timestamptz default now()
);
create or replace function auth.uid() returns uuid language sql stable as
  $$ select nullif(current_setting('pulse.uid', true), '')::uuid $$;
create schema if not exists storage;
create table if not exists storage.buckets (
  id text primary key, name text, public boolean default false,
  file_size_limit integer, allowed_mime_types text[],
  created_at timestamptz default now(), updated_at timestamptz default now()
);
create table if not exists storage.objects (
  id uuid primary key default gen_random_uuid(),
  bucket_id text references storage.buckets(id),
  name text, owner uuid, metadata jsonb default '{}'::jsonb,
  version bigint default 1,
  created_at timestamptz default now(), updated_at timestamptz default now()
);
do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role nologin; end if;
end $$;
create publication supabase_realtime;
create or replace function public.is_super_admin() returns boolean language sql stable as $$ select false $$;
create or replace function public.is_staff() returns boolean language sql stable as $$ select false $$;
create or replace function public.has_menu_permission(p_menu_key text) returns boolean language sql stable as $$ select false $$;
`);
await db2.query(file('/home/z/my-project/supabase/schema.sql'));
// simulate the worst case: ALL five columns missing
for (const col of [
  'uniform_renewal_months', 'notif_icp_expiry_enabled', 'notif_camp_rent_enabled',
  'salary_qualification_hours', 'salary_qualification_months',
]) {
  await db2.query(`alter table public.site_settings drop column if exists ${col}`);
}
await db2.query(`insert into auth.users (id, email) values ('${SUPER}', 'super@pulse.app')`);
await db2.query(`select set_config('pulse.uid', '${SUPER}', false)`);

const dir = '/home/z/my-project/supabase/migrations';
const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
for (const f of files) {
  const sql = file(`${dir}/${f}`);
  try {
    await db2.query(sql);
  } catch (e) {
    let stmt = '';
    if (e.position) {
      const pos = Number(e.position);
      stmt = '\n  FAILING STATEMENT:\n' + sql.slice(Math.max(sql.lastIndexOf(';', pos - 1) + 1, pos - 1200), pos + 400);
    }
    throw new Error(`MIGRATION FAILED: ${f}\n  ${e.message}${stmt}`);
  }
}
check(`${files.length} migrations (hardened chain incl. 20270103) applied cleanly`, true);
const { rows: chain } = await db2.query('select public.get_site_settings() as r');
check('chain result: get_site_settings works with all five columns re-added',
  chain[0].r.uniform_renewal_months === 6
  && chain[0].r.notif_icp_expiry_enabled === true
  && chain[0].r.salary_qualification_hours === 1000,
  `got ${chain[0].r.uniform_renewal_months}/${chain[0].r.notif_icp_expiry_enabled}/${chain[0].r.salary_qualification_hours}`);
const { rows: chainUpd } = await db2.query(
  `select public.update_site_settings(
     null, null, null, null, null, null, null, null, null, 12,
     null, null, null, null) as r`);
check('chain result: uniform renewal months patchable (12)',
  chainUpd[0].r.uniform_renewal_months === 12, `got ${chainUpd[0].r.uniform_renewal_months}`);

// ---------------------------------------------------------------------------
// summary + shutdown
// ---------------------------------------------------------------------------
log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`}`);
await db.end();
await db2.end();
await pg.stop();
await pg2.stop();
process.exit(failures === 0 ? 0 : 1);
