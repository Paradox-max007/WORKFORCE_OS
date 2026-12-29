// End-to-end validation of the 20270102a/b/c SQL on a REAL local Postgres 17:
//   1. Boots an embedded Postgres (user space, no root needed)
//   2. Stubs the Supabase environment (auth/storage schemas, roles,
//      realtime publication, guard functions)
//   3. Applies supabase/schema.sql + EVERY migration (incl. 20270102a/b/c)
//   4. Seeds a super admin, then exercises:
//        camp replica identity full (UPDATE events stream → rent reactivity)
//        site_settings salary qualification columns + defaults + validation
//        salary_qual_hours() / salary_qual_months() helpers follow updates
//        get_employee_salary_eligibility uses the CONFIGURED rule
//          (hours threshold + months period, month-end clamp)
//        calculate_employee_payroll mid-record tier split at the CONFIGURED
//          threshold (lines: below_threshold + qualified segments)
//        MULTIPLE team leaders on one site (the old conflict is GONE)
//        site SUPERVISOR designation (is_site_supervisor / supervisor_site_id)
//          create / update keep-if-missing / explicit clear / re-assign
//        delete_site clears both designations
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

const PG_DIR = '/tmp/pgtest/data2';
const PORT = 5434;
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
// 1. Supabase environment stubs (same as the camp-rent harness)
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
// 2. Base schema + EVERY migration (20270102a/b/c included)
// ---------------------------------------------------------------------------
log('\n[2] supabase/schema.sql');
await db.query(file('/home/z/my-project/supabase/schema.sql'));
log('  schema ok');

log('\n[3] all migrations (incl. 20270102a_camp_realtime, 20270102b_salary_qualification_settings, 20270102c_multi_leaders_site_supervisors)');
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
const hasA = files.includes('20270102a_camp_realtime.sql');
const hasB = files.includes('20270102b_salary_qualification_settings.sql');
const hasC = files.includes('20270102c_multi_leaders_site_supervisors.sql');
check(`${files.length} migrations applied cleanly (incl. 20270102a/b/c: ${hasA}/${hasB}/${hasC})`,
  hasA && hasB && hasC);

// ---------------------------------------------------------------------------
// 3. Seed a super admin
// ---------------------------------------------------------------------------
log('\n[4] seed super admin');
const SUPER = '11111111-1111-1111-1111-111111111111';
await db.query(`insert into auth.users (id, email) values ('${SUPER}', 'super@pulse.app')`);
await db.query(`select set_config('pulse.uid', '${SUPER}', false)`);
const { rows: profRows } = await db.query('select role from public.profiles where id = $1', [SUPER]);
check('first auth user became super_admin', profRows[0]?.role === 'super_admin', `got ${profRows[0]?.role}`);

// ---------------------------------------------------------------------------
// 4. camp replica identity (20270102a) — UPDATE events must stream
// ---------------------------------------------------------------------------
log('\n[5] camp replica identity');
const { rows: repl } = await db.query(
  `select relreplident from pg_class where relname = 'camp'`
);
check("camp replica identity = 'f' (full — UPDATE/DELETE realtime events stream)",
  repl[0]?.relreplident === 'f', `got ${repl[0]?.relreplident}`);

// ---------------------------------------------------------------------------
// 5. salary qualification settings (20270102b)
// ---------------------------------------------------------------------------
log('\n[6] salary qualification settings');
const { rows: qs1 } = await db.query('select public.get_site_settings() as r');
check('get_site_settings ships salary_qualification_hours (default 1000)',
  qs1[0].r.salary_qualification_hours === 1000, `got ${qs1[0].r.salary_qualification_hours}`);
check('get_site_settings ships salary_qualification_months (default 6)',
  qs1[0].r.salary_qualification_months === 6, `got ${qs1[0].r.salary_qualification_months}`);
check('salary_qual_hours() helper = 1000', (await db.query('select public.salary_qual_hours() as r')).rows[0].r === 1000);
check('salary_qual_months() helper = 6', (await db.query('select public.salary_qual_months() as r')).rows[0].r === 6);

// patch the rule (14-arg signature; only the two new values sent)
const { rows: qs2 } = await db.query(
  `select public.update_site_settings(
     null, null, null, null, null, null, null, null, null, null,
     null, null, 800, 3) as r`
);
check('rule patched to 800 h / 3 months',
  qs2[0].r.salary_qualification_hours === 800 && qs2[0].r.salary_qualification_months === 3,
  `got ${qs2[0].r.salary_qualification_hours}/${qs2[0].r.salary_qualification_months}`);
check('helpers follow the update (800 / 3)',
  (await db.query('select public.salary_qual_hours() as r')).rows[0].r === 800
  && (await db.query('select public.salary_qual_months() as r')).rows[0].r === 3);
check('other settings survived the rule patch (project_name)',
  qs2[0].r.project_name === 'PULSE Workforce', `got ${qs2[0].r.project_name}`);

// validation: hours out of range
let hoursInvalid = null;
try {
  await db.query(`select public.update_site_settings(
    null, null, null, null, null, null, null, null, null, null, null, null, 0, null)`);
} catch (e) { hoursInvalid = e.message; }
check('hours = 0 rejected (1–99999)', /between 1 and 99999/i.test(hoursInvalid ?? ''), `got ${hoursInvalid}`);
let monthsInvalid = null;
try {
  await db.query(`select public.update_site_settings(
    null, null, null, null, null, null, null, null, null, null, null, null, null, 100)`);
} catch (e) { monthsInvalid = e.message; }
check('months = 100 rejected (1–60)', /between 1 and 60/i.test(monthsInvalid ?? ''), `got ${monthsInvalid}`);

// non-super-admin cannot change the rule
const NORMAL = '22222222-2222-2222-2222-222222222222';
await db.query(`insert into auth.users (id, email) values ('${NORMAL}', 'admin@pulse.app')`);
await db.query(`select set_config('pulse.uid', '${NORMAL}', false)`);
let qualDenied = null;
try {
  await db.query(`select public.update_site_settings(
    null, null, null, null, null, null, null, null, null, null, null, null, 500, 2)`);
} catch (e) { qualDenied = e.message; }
check('normal admin cannot change the qualification rule',
  /only super admins/i.test(qualDenied ?? ''), `got ${qualDenied}`);
await db.query(`select set_config('pulse.uid', '${SUPER}', false)`);

// ---------------------------------------------------------------------------
// 6. eligibility follows the CONFIGURED rule
// ---------------------------------------------------------------------------
log('\n[7] eligibility with the configured rule (800 h / 3 months)');
// employee joined 2026-12-01 (2 months ago), opening 750 h, no attendance
const { rows: empRows } = await db.query(`
  select to_jsonb(public.create_employee($1)) as r
`, [{
  full_name: 'Rule Test Worker',
  join_date: '2026-12-01',
  opening_hours: 750,
}]);
const WORKER = empRows[0].r.id;
check('employee created with opening 750 h', empRows[0].r.opening_hours === '750.00' || Number(empRows[0].r.opening_hours) === 750,
  `got ${empRows[0].r.opening_hours}`);

// months route: join + 3 months = 2027-03-01 (future with 800 h not reached)
const { rows: el1 } = await db.query(
  'select public.get_employee_salary_eligibility($1) as r', [WORKER]);
check('threshold_hours rides on the payload (800)', el1[0].r.threshold_hours === 800,
  `got ${el1[0].r.threshold_hours}`);
check('not qualified yet (750 h < 800, join+3mo in the future)', el1[0].r.qualified === false);
check('six_month_date = join + CONFIGURED months (2026-12-01 + 3 → 2027-03-01)',
  String(el1[0].r.six_month_date) === '2027-03-01', `got ${el1[0].r.six_month_date}`);
check('hours_to_threshold = 50', Number(el1[0].r.hours_to_threshold) === 50,
  `got ${el1[0].r.hours_to_threshold}`);

// set the hours threshold to 750 → qualified from day one via opening balance
await db.query(`select public.update_site_settings(
  null, null, null, null, null, null, null, null, null, null, null, null, 750, 3)`);
const { rows: el2 } = await db.query(
  'select public.get_employee_salary_eligibility($1) as r', [WORKER]);
check('opening >= threshold → qualified from the join date',
  el2[0].r.qualified === true && el2[0].r.qualification_reason === 'opening_balance',
  `got ${el2[0].r.qualified}/${el2[0].r.qualification_reason}`);

// set months to 2 → the months route fires earlier (2026-12-01 + 2 = 2027-02-01 still
// future; instead set months 1 → 2027-01-01, still future vs today 2026-12-29 →
// use join 2026-09-01 style: create a second employee joined 2026-10-01)
await db.query(`select public.update_site_settings(
  null, null, null, null, null, null, null, null, null, null, null, null, 99999, 2)`);
const { rows: emp2Rows } = await db.query(`
  select to_jsonb(public.create_employee($1)) as r
`, [{
  full_name: 'Months Route Worker',
  join_date: '2026-10-01',
  opening_hours: 0,
}]);
const WORKER2 = emp2Rows[0].r.id;
const { rows: el3 } = await db.query(
  'select public.get_employee_salary_eligibility($1) as r', [WORKER2]);
check('months route: joined 2026-10-01 + 2 months → qualified on 2026-12-01',
  el3[0].r.qualified === true
  && String(el3[0].r.qualification_date) === '2026-12-01'
  && el3[0].r.qualification_reason === 'six_months',
  `got ${el3[0].r.qualified}/${el3[0].r.qualification_date}/${el3[0].r.qualification_reason}`);

// ---------------------------------------------------------------------------
// 7. calculate_employee_payroll mid-record split at the CONFIGURED threshold
// ---------------------------------------------------------------------------
log('\n[8] payroll tier split at the configured threshold');
// rule: 99999 h / 2 months (months route off for a fresh joiner), then a
// threshold of 30 h to force the mid-record split
await db.query(`select public.update_site_settings(
  null, null, null, null, null, null, null, null, null, null, null, null, 30, 60)`);
const { rows: tradeRows } = await db.query(`
  insert into public.trades (name, description, is_active)
  values ('Harness Trade', 'pg harness', true) returning id
`);
const TRADE = tradeRows[0].id;
await db.query(`
  insert into public.trade_rate_history (trade_id, salary_role, experience_tier, hourly_rate, effective_from)
  values
    ($1, 'standard', 'below_threshold', 10, '2000-01-01'),
    ($1, 'standard', 'qualified', 20, '2000-01-01')
`, [TRADE]);
const { rows: emp3Rows } = await db.query(`
  select to_jsonb(public.create_employee($1)) as r
`, [{
  full_name: 'Split Worker',
  join_date: '2026-12-20',   // 60-month period → months route far in the future
  opening_hours: 20,         // 20 h before the month
  trade_id: TRADE,
  salary_role: 'standard',
}]);
const SPLIT = emp3Rows[0].r.id;
// one 15-hour shift TODAY → cum 20 → 35 ≥ 30 → 10 h below + 5 h qualified
const { rows: attRows } = await db.query(`
  insert into public.attendance (employee_id, date, status, hours, is_hidden)
  values ($1, current_date, 'present', 15, false) returning id
`, [SPLIT]);
check('attendance row inserted', attRows.length === 1);
const now = new Date();
const yr = now.getFullYear();
const mo = now.getMonth() + 1;
const { rows: calc } = await db.query(
  'select public.calculate_employee_payroll($1, $2, $3) as r', [SPLIT, yr, mo]);
const lines = calc[0].r.lines ?? [];
const belowLine = lines.find((l) => l.experience_tier === 'below_threshold');
const qualLine = lines.find((l) => l.experience_tier === 'qualified');
check('mid-record split at 30 h: 10 h below threshold',
  Number(belowLine?.hours) === 10, `got ${belowLine?.hours}`);
check('mid-record split at 30 h: 5 h qualified',
  Number(qualLine?.hours) === 5, `got ${qualLine?.hours}`);
check('gross = 10×10 + 5×20 = 200', Number(calc[0].r.gross_salary) === 200,
  `got ${calc[0].r.gross_salary}`);

// ---------------------------------------------------------------------------
// 8. MULTIPLE team leaders per site (20270102c — the conflict is GONE)
// ---------------------------------------------------------------------------
log('\n[9] multiple team leaders + supervisors');
const { rows: siteRows } = await db.query(
  `select to_jsonb(public.create_site('Harness Site', 'Client Co', 'Project', null)) as r`);
const SITE = siteRows[0].r.id;

const mkPayload = (name, extra = {}) => ({
  full_name: name,
  join_date: '2026-11-01',
  current_site_id: SITE,
  ...extra,
});

// TL #1
const { rows: tl1 } = await db.query(`select to_jsonb(public.create_employee($1)) as r`, [
  mkPayload('First Leader', { is_team_leader: true, team_leader_site_id: SITE }),
]);
check('first team leader created', !!tl1[0].r.id);
// TL #2 — the OLD code raised "already the team leader"; now it must SUCCEED
let tl2Error = null;
let TL2 = null;
try {
  const { rows: tl2rows } = await db.query(`select to_jsonb(public.create_employee($1)) as r`, [
    mkPayload('Second Leader', { is_team_leader: true, team_leader_site_id: SITE }),
  ]);
  TL2 = tl2rows[0].r;
} catch (e) { tl2Error = e.message; }
check('SECOND team leader on the same site — allowed (no conflict)',
  !!TL2 && tl2Error === null, `got ${tl2Error}`);
check('both team leaders flagged',
  tl1[0].r.is_team_leader === true && TL2?.is_team_leader === true);
// TL #3 via update_employee (also multiple)
const { rows: tl3 } = await db.query(`select to_jsonb(public.create_employee($1)) as r`, [
  mkPayload('Third Member'),
]);
let tl3Error = null;
try {
  await db.query(`select public.update_employee($1, $2)`, [
    tl3[0].r.id,
    { full_name: 'Third Member', is_team_leader: true, team_leader_site_id: SITE },
  ]);
} catch (e) { tl3Error = e.message; }
check('THIRD team leader added via update_employee — allowed',
  tl3Error === null, `got ${tl3Error}`);
const { rows: tlCount } = await db.query(
  'select count(*)::int as n from public.employee where team_leader_site_id = $1', [SITE]);
check('site ends up with 3 team leaders', tlCount[0].n === 3, `got ${tlCount[0].n}`);

// ---------------------------------------------------------------------------
// 9. supervisor designation — create / keep-if-missing / clear / re-assign
// ---------------------------------------------------------------------------
log('\n[10] supervisor designation');
const { rows: sup1 } = await db.query(`select to_jsonb(public.create_employee($1)) as r`, [
  mkPayload('First Supervisor', { is_site_supervisor: true, supervisor_site_id: SITE }),
]);
check('supervisor designation stored on create',
  sup1[0].r.is_site_supervisor === true && sup1[0].r.supervisor_site_id === SITE,
  `got ${sup1[0].r.is_site_supervisor}/${sup1[0].r.supervisor_site_id}`);
// second supervisor on the same site — multiple allowed
const { rows: sup2 } = await db.query(`select to_jsonb(public.create_employee($1)) as r`, [
  mkPayload('Second Supervisor', { is_site_supervisor: true, supervisor_site_id: SITE }),
]);
check('SECOND supervisor on the same site — allowed',
  sup2[0].r.is_site_supervisor === true && sup2[0].r.supervisor_site_id === SITE);
const { rows: supCount } = await db.query(
  'select count(*)::int as n from public.employee where supervisor_site_id = $1', [SITE]);
check('site ends up with 2 supervisors', supCount[0].n === 2, `got ${supCount[0].n}`);

// keep-if-missing: update WITHOUT the supervisor keys keeps the designation
await db.query(`select public.update_employee($1, $2)`, [
  sup1[0].r.id,
  { full_name: 'First Supervisor', position: 'Chief Marker' },  // no supervisor keys
]);
const { rows: kept } = await db.query(
  'select is_site_supervisor, supervisor_site_id from public.employee where id = $1', [sup1[0].r.id]);
check('update WITHOUT supervisor keys keeps the designation',
  kept[0].is_site_supervisor === true && kept[0].supervisor_site_id === SITE,
  `got ${kept[0].is_site_supervisor}/${kept[0].supervisor_site_id}`);

// explicit clear: is_site_supervisor=false clears BOTH fields
await db.query(`select public.update_employee($1, $2)`, [
  sup1[0].r.id,
  { full_name: 'First Supervisor', is_site_supervisor: false },
]);
const { rows: cleared } = await db.query(
  'select is_site_supervisor, supervisor_site_id from public.employee where id = $1', [sup1[0].r.id]);
check('is_site_supervisor=false clears the designation',
  cleared[0].is_site_supervisor === false && cleared[0].supervisor_site_id === null,
  `got ${cleared[0].is_site_supervisor}/${cleared[0].supervisor_site_id}`);

// re-assign via update (true + site)
await db.query(`select public.update_employee($1, $2)`, [
  sup1[0].r.id,
  { full_name: 'First Supervisor', is_site_supervisor: true, supervisor_site_id: SITE },
]);
const { rows: reassigned } = await db.query(
  'select is_site_supervisor, supervisor_site_id from public.employee where id = $1', [sup1[0].r.id]);
check('re-assigned via update (true + site)',
  reassigned[0].is_site_supervisor === true && reassigned[0].supervisor_site_id === SITE);

// ---------------------------------------------------------------------------
// 10. delete_site clears both designations
// ---------------------------------------------------------------------------
log('\n[11] delete_site clears designations');
const { rows: site2Rows } = await db.query(
  `select to_jsonb(public.create_site('Doomed Site', 'Client Co', 'Project', null)) as r`);
const SITE2 = site2Rows[0].r.id;
const { rows: doomed } = await db.query(`select to_jsonb(public.create_employee($1)) as r`, [{
  full_name: 'Doomed Leader',
  join_date: '2026-11-01',
  current_site_id: SITE2,
  is_team_leader: true,
  team_leader_site_id: SITE2,
  is_site_supervisor: true,
  supervisor_site_id: SITE2,
}]);
await db.query('select public.delete_site($1)', [SITE2]);
const { rows: afterDelete } = await db.query(
  'select current_site_id, is_team_leader, team_leader_site_id, is_site_supervisor, supervisor_site_id from public.employee where id = $1',
  [doomed[0].r.id]);
check('delete_site unassigned the employee', afterDelete[0].current_site_id === null);
check('delete_site cleared the team-leader designation',
  afterDelete[0].is_team_leader === false && afterDelete[0].team_leader_site_id === null);
check('delete_site cleared the supervisor designation',
  afterDelete[0].is_site_supervisor === false && afterDelete[0].supervisor_site_id === null);

// ---------------------------------------------------------------------------
// 11. summary + shutdown
// ---------------------------------------------------------------------------
log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`}`);
await db.end();
await pg.stop();
process.exit(failures === 0 ? 0 : 1);
