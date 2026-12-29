// End-to-end validation of the 20261231 camp rent + notification-switch SQL
// on a REAL local Postgres 17:
//   1. Boots an embedded Postgres (user space, no root needed)
//   2. Stubs the Supabase environment (auth/storage schemas, roles,
//      realtime publication, guard functions)
//   3. Applies supabase/schema.sql + EVERY migration (including 20261231)
//   4. Seeds a super admin, then exercises:
//        create_camp with p_rent_due_date
//        update_camp sets / clears / keeps rent_due_date
//        mark_camp_rent_paid default roll = previous due date + EXACTLY one
//          month (2027-01-15 → 2027-02-15) and month-end clamp
//          (2027-01-31 → 2027-02-28)
//        mark_camp_rent_paid manual date (accept manual entry)
//        mark_camp_rent_paid without a due date raises
//        permission gate (no 'camps' menu → access denied)
//        get_site_settings ships notif_icp_expiry_enabled / notif_camp_rent_enabled
//        update_site_settings patches EACH switch independently (the other
//          one keeps its value — they must not interfere)
//        non-super-admin cannot flip the switches
import { createRequire } from 'module';
import { readFileSync, readdirSync, rmSync } from 'node:fs';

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

const PG_DIR = '/tmp/pgtest/data';
const PORT = 5433;
rmSync(PG_DIR, { recursive: true, force: true });

const pg = new EmbeddedPostgres({
  databaseDir: PG_DIR,
  user: 'postgres',
  password: 'postgres',
  port: PORT,
  persistent: false,
});
await pg.initialise();
await pg.start();
await pg.createDatabase('pulse');

const db = new Client({
  host: 'localhost',
  port: PORT,
  user: 'postgres',
  password: 'postgres',
  database: 'pulse',
});
await db.connect();

const file = (p) => readFileSync(p, 'utf8');

// ---------------------------------------------------------------------------
// 1. Supabase environment stubs (same as the NOC harness)
// ---------------------------------------------------------------------------
log('\n[1] Supabase stubs');
await db.query(`
create schema if not exists auth;
create table if not exists auth.users (
  id uuid primary key,
  email text unique,
  encrypted_password text,
  email_confirmed_at timestamptz default now(),
  raw_user_meta_data jsonb default '{}'::jsonb,
  created_at timestamptz default now(),
  updated_at timestamptz default now()
);
create table if not exists auth.identities (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users(id) on delete cascade,
  identity_data jsonb default '{}'::jsonb,
  provider text default 'email',
  last_sign_in_at timestamptz,
  created_at timestamptz default now(),
  updated_at timestamptz default now()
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
  if not exists (select 1 from pg_roles where rolname = 'anon') then
    create role anon nologin;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then
    create role authenticated nologin;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    create role service_role nologin;
  end if;
end $$;
create publication supabase_realtime;
create or replace function public.is_super_admin() returns boolean language sql stable as $$ select false $$;
create or replace function public.is_staff() returns boolean language sql stable as $$ select false $$;
create or replace function public.has_menu_permission(p_menu_key text) returns boolean language sql stable as $$ select false $$;
`);
log('  stubs ok');

// ---------------------------------------------------------------------------
// 2. Base schema + EVERY migration (20261231 included — fresh-install path)
// ---------------------------------------------------------------------------
log('\n[2] supabase/schema.sql');
await db.query(file('/home/z/my-project/supabase/schema.sql'));
log('  schema ok');

log('\n[3] all migrations (incl. 20261231_camp_rent_notifications.sql)');
const dir = '/home/z/my-project/supabase/migrations';
const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
for (const f of files) {
  const sql = file(`${dir}/${f}`);
  try {
    await db.query(sql);
  } catch (e) {
    let stmt = '';
    if (e.position) {
      const pos = Number(e.position);
      stmt =
        '\n  FAILING STATEMENT:\n' +
        sql.slice(Math.max(sql.lastIndexOf(';', pos - 1) + 1, pos - 1200), pos + 400);
    }
    throw new Error(`MIGRATION FAILED: ${f}\n  ${e.message}${stmt}`);
  }
}
check(`${files.length} migrations applied cleanly (20261231 included)`, true);

// ---------------------------------------------------------------------------
// 3. Seed a super admin (first auth user auto-promoted) + a normal admin
// ---------------------------------------------------------------------------
log('\n[4] seed super admin');
const SUPER = '11111111-1111-1111-1111-111111111111';
await db.query(`insert into auth.users (id, email) values ('${SUPER}', 'super@pulse.app')`);
await db.query(`select set_config('pulse.uid', '${SUPER}', false)`);
const { rows: profRows } = await db.query('select role from public.profiles where id = $1', [SUPER]);
check('first auth user became super_admin', profRows[0]?.role === 'super_admin', `got ${profRows[0]?.role}`);

// ---------------------------------------------------------------------------
// 4. create_camp / update_camp with the rent due date
// ---------------------------------------------------------------------------
log('\n[5] create_camp / update_camp rent due date');
const { rows: campA } = await db.query(
  `select to_jsonb(public.create_camp('Al Nahda Camp', 'Dubai', 60, null, '2027-01-15')) as r`
);
check('create_camp stores rent_due_date', campA[0].r.rent_due_date === '2027-01-15',
  `got ${campA[0].r.rent_due_date}`);

const { rows: campB } = await db.query(
  `select to_jsonb(public.create_camp('Sonapur Camp', 'Umm Al Quwain', 120)) as r`
);
check('create_camp without p_rent_due_date → null', campB[0].r.rent_due_date === null,
  `got ${campB[0].r.rent_due_date}`);

// legacy 6-arg call (no rent date) still works — the parameter has a default
const { rows: upd1 } = await db.query(
  `select to_jsonb(public.update_camp($1, 'Sonapur Camp', 'Umm Al Quwain', 120, 'notes', true)) as r`,
  [campB[0].r.id]
);
check('legacy update_camp (6 args) keeps rent_due_date null', upd1[0].r.rent_due_date === null);

const { rows: upd2 } = await db.query(
  `select to_jsonb(public.update_camp($1, 'Sonapur Camp', 'Umm Al Quwain', 120, 'notes', true, '2027-01-31')) as r`,
  [campB[0].r.id]
);
check('update_camp sets rent_due_date', upd2[0].r.rent_due_date === '2027-01-31',
  `got ${upd2[0].r.rent_due_date}`);

const { rows: upd3 } = await db.query(
  `select to_jsonb(public.update_camp($1, 'Sonapur Camp', 'Umm Al Quwain', 120, 'notes', true, null)) as r`,
  [campB[0].r.id]
);
check('update_camp null CLEARS rent_due_date', upd3[0].r.rent_due_date === null,
  `got ${upd3[0].r.rent_due_date}`);

// ---------------------------------------------------------------------------
// 5. mark_camp_rent_paid — default roll + manual date + guards
// ---------------------------------------------------------------------------
log('\n[6] mark_camp_rent_paid');
const { rows: paid1 } = await db.query(
  `select to_jsonb(public.mark_camp_rent_paid($1, null)) as r`, [campA[0].r.id]
);
check('default roll = previous due date + exactly one month (2027-01-15 → 2027-02-15)',
  paid1[0].r.rent_due_date === '2027-02-15', `got ${paid1[0].r.rent_due_date}`);

// month-end clamp: set 2027-01-31, roll → 2027-02-28
await db.query(
  `select public.update_camp($1, 'Al Nahda Camp', 'Dubai', 60, null, true, '2027-01-31')`,
  [campA[0].r.id]
);
const { rows: paid2 } = await db.query(
  `select to_jsonb(public.mark_camp_rent_paid($1, null)) as r`, [campA[0].r.id]
);
check('month-end clamp (2027-01-31 → 2027-02-28)',
  paid2[0].r.rent_due_date === '2027-02-28', `got ${paid2[0].r.rent_due_date}`);

// manual date (accept manual entry)
const { rows: paid3 } = await db.query(
  `select to_jsonb(public.mark_camp_rent_paid($1, '2027-06-01')) as r`, [campA[0].r.id]
);
check('manual next due date accepted (2027-06-01)',
  paid3[0].r.rent_due_date === '2027-06-01', `got ${paid3[0].r.rent_due_date}`);

// camp with NO due date → clean error
let noDateError = null;
try {
  await db.query(`select public.mark_camp_rent_paid($1, null)`, [campB[0].r.id]);
} catch (e) {
  noDateError = e.message;
}
check('mark paid without a due date raises a clean error',
  /no rent due date/i.test(noDateError ?? ''), `got ${noDateError}`);

// unknown camp → clean error
let unknownError = null;
try {
  await db.query(`select public.mark_camp_rent_paid('99999999-9999-9999-9999-999999999999', null)`);
} catch (e) {
  unknownError = e.message;
}
check('mark paid on unknown camp raises Camp not found',
  /camp not found/i.test(unknownError ?? ''), `got ${unknownError}`);

// permission gate — a normal admin WITHOUT the camps menu is denied
log('\n[7] permission gate');
const NORMAL = '22222222-2222-2222-2222-222222222222';
await db.query(`insert into auth.users (id, email) values ('${NORMAL}', 'admin@pulse.app')`);
const { rows: normalRole } = await db.query('select role from public.profiles where id = $1', [NORMAL]);
check('second auth user is a pending (unpromoted) admin', normalRole[0]?.role === 'pending',
  `got ${normalRole[0]?.role}`);
await db.query(`select set_config('pulse.uid', '${NORMAL}', false)`);
let denied = null;
try {
  await db.query(`select public.mark_camp_rent_paid($1, null)`, [campA[0].r.id]);
} catch (e) {
  denied = e.message;
}
check('normal admin without camps menu → access denied',
  /access denied/i.test(denied ?? ''), `got ${denied}`);
// restore super admin for the settings tests
await db.query(`select set_config('pulse.uid', '${SUPER}', false)`);

// ---------------------------------------------------------------------------
// 6. site_settings — the two popup switches, fully independent
// ---------------------------------------------------------------------------
log('\n[8] site_settings notification switches');
const { rows: s1 } = await db.query('select public.get_site_settings() as r');
check('get_site_settings ships notif_icp_expiry_enabled (default true)',
  s1[0].r.notif_icp_expiry_enabled === true, `got ${s1[0].r.notif_icp_expiry_enabled}`);
check('get_site_settings ships notif_camp_rent_enabled (default true)',
  s1[0].r.notif_camp_rent_enabled === true, `got ${s1[0].r.notif_camp_rent_enabled}`);

// flip ONLY the camp-rent switch
const { rows: s2 } = await db.query(
  `select public.update_site_settings(
     null, null, null, null, null, null, null, null, null, null,
     null, false) as r`
);
check('camp-rent switch flipped OFF', s2[0].r.notif_camp_rent_enabled === false,
  `got ${s2[0].r.notif_camp_rent_enabled}`);
check('ICP switch UNTOUCHED while camp-rent flipped (independence!)',
  s2[0].r.notif_icp_expiry_enabled === true, `got ${s2[0].r.notif_icp_expiry_enabled}`);

// flip ONLY the ICP switch back on path: turn ICP off, camp stays off
const { rows: s3 } = await db.query(
  `select public.update_site_settings(
     null, null, null, null, null, null, null, null, null, null,
     false, null) as r`
);
check('ICP switch flipped OFF', s3[0].r.notif_icp_expiry_enabled === false,
  `got ${s3[0].r.notif_icp_expiry_enabled}`);
check('camp-rent switch UNTOUCHED while ICP flipped',
  s3[0].r.notif_camp_rent_enabled === false, `got ${s3[0].r.notif_camp_rent_enabled}`);

// a re-read reflects both (get_site_settings is not stale)
const { rows: s4 } = await db.query('select public.get_site_settings() as r');
check('re-read reflects both switches OFF',
  s4[0].r.notif_icp_expiry_enabled === false && s4[0].r.notif_camp_rent_enabled === false);

// flip both back ON — and confirm other settings survived the patches
const { rows: s5 } = await db.query(
  `select public.update_site_settings(
     null, null, null, null, null, null, null, null, null, null,
     true, true) as r`
);
check('both switches back ON',
  s5[0].r.notif_icp_expiry_enabled === true && s5[0].r.notif_camp_rent_enabled === true);
check('project_name survived the switch patches',
  s5[0].r.project_name === 'PULSE Workforce', `got ${s5[0].r.project_name}`);

// normal admins cannot flip the switches
await db.query(`select set_config('pulse.uid', '${NORMAL}', false)`);
let settingsDenied = null;
try {
  await db.query(
    `select public.update_site_settings(
       null, null, null, null, null, null, null, null, null, null, false, null)`
  );
} catch (e) {
  settingsDenied = e.message;
}
check('normal admin cannot flip the switches',
  /only super admins/i.test(settingsDenied ?? ''), `got ${settingsDenied}`);
await db.query(`select set_config('pulse.uid', '${SUPER}', false)`);

// ---------------------------------------------------------------------------
// 7. summary + shutdown
// ---------------------------------------------------------------------------
log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`}`);
await db.end();
await pg.stop();
process.exit(failures === 0 ? 0 : 1);
