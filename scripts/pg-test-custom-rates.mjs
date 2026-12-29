// End-to-end validation of the 20270104 CUSTOM RATES SQL on a REAL local
// Postgres 17:
//   1. Boots an embedded Postgres (user space, no root needed)
//   2. Stubs the Supabase environment (auth/storage schemas, roles,
//      realtime publication, guard functions)
//   3. Applies supabase/schema.sql + EVERY migration (incl. 20270104)
//   4. Seeds a super admin, then exercises:
//        employee_trade_rate table + payroll_salary_line.is_custom_rate column
//        realtime publication membership
//        baseline payroll: tier split at the configured threshold (no custom rate)
//        upsert_employee_trade_rate → ONE unsplit line at the custom rate,
//          flagged is_custom_rate, correct gross
//        payroll_salary_line stores is_custom_rate; get_salary_sheet emits it
//        get_employee_salary_eligibility: current_rate = custom rate,
//          has_custom_rate = true
//        future-scheduled change: previous period capped at (new date - 1),
//          list keeps BOTH active cards, employee_rate_on follows the date
//        delete_employee_trade_rate: today's/future rows deleted outright,
//          past periods end-dated yesterday — history keeps its price, the
//          employee rejoins the global grid
//        backdating is super-admin only
//        payroll_audit_log entries (action custom_rate)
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

const PG_DIR = '/tmp/pgtest/data-custom';
const PORT = 5435;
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
// 1. Supabase environment stubs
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
// 2. Base schema + EVERY migration (20270104 included)
// ---------------------------------------------------------------------------
log('\n[2] supabase/schema.sql');
await db.query(file('/home/z/my-project/supabase/schema.sql'));
log('  schema ok');

log('\n[3] all migrations (incl. 20270104_custom_rates)');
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
const hasCR = files.includes('20270104_custom_rates.sql');
check(`${files.length} migrations applied cleanly (incl. 20270104_custom_rates: ${hasCR})`, hasCR);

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
// 4. structures: table + column + publication
// ---------------------------------------------------------------------------
log('\n[5] custom-rate structures');
const { rows: cols } = await db.query(`
  select column_name from information_schema.columns
  where table_schema = 'public' and table_name = 'employee_trade_rate'
`);
const colNames = cols.map((c) => c.column_name);
check('employee_trade_rate has the full column set',
  ['id', 'employee_id', 'trade_id', 'hourly_rate', 'effective_from', 'effective_to', 'created_by', 'created_at']
    .every((c) => colNames.includes(c)), `got ${colNames.join(',')}`);
const { rows: lineCol } = await db.query(`
  select column_name, column_default from information_schema.columns
  where table_schema = 'public' and table_name = 'payroll_salary_line' and column_name = 'is_custom_rate'
`);
check('payroll_salary_line.is_custom_rate exists (default false)',
  lineCol.length === 1 && String(lineCol[0].column_default).includes('false'),
  `got ${JSON.stringify(lineCol)}`);
const { rows: pub } = await db.query(`
  select count(*)::int as n from pg_publication_tables
  where pubname = 'supabase_realtime' and tablename = 'employee_trade_rate'
`);
check('employee_trade_rate streams on supabase_realtime', pub[0].n === 1);

// ---------------------------------------------------------------------------
// 5. seed the payroll scenario (threshold 30 h → mid-record split baseline)
// ---------------------------------------------------------------------------
log('\n[6] seed trade + employee + attendance (threshold 30 h)');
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
const { rows: empRows } = await db.query(`
  select to_jsonb(public.create_employee($1)) as r
`, [{
  full_name: 'Custom Rate Worker',
  join_date: '2026-01-01',   // 60-month period → months route far future
  opening_hours: 20,         // lifetime 20 h before today's shift
  trade_id: TRADE,
  salary_role: 'standard',
}]);
const WORKER = empRows[0].r.id;
await db.query(`
  insert into public.attendance (employee_id, date, status, hours, is_hidden)
  values ($1, current_date, 'present', 15, false)
`, [WORKER]);

const now = new Date();
const yr = now.getFullYear();
const mo = now.getMonth() + 1;

// ---------------------------------------------------------------------------
// 6. BASELINE — no custom rate: mid-record tier split (10 h @ 10 + 5 h @ 20)
// ---------------------------------------------------------------------------
log('\n[7] baseline payroll (global grid, mid-record split)');
const { rows: baseCalc } = await db.query(
  'select public.calculate_employee_payroll($1, $2, $3) as r', [WORKER, yr, mo]);
const baseLines = baseCalc[0].r.lines;
check('global grid splits the record (2 lines: 10 h below + 5 h qualified)',
  baseLines.length === 2
  && Number(baseLines[0].hours) === 10 && Number(baseLines[1].hours) === 5,
  `got ${JSON.stringify(baseLines)}`);
check('baseline gross = 10×10 + 5×20 = 200',
  Number(baseCalc[0].r.gross_salary) === 200, `got ${baseCalc[0].r.gross_salary}`);
check('baseline lines are NOT custom (is_custom_rate false/absent)',
  baseLines.every((l) => l.is_custom_rate !== true));

// ---------------------------------------------------------------------------
// 7. UPSERT a custom rate — ONE unsplit line at the custom rate
// ---------------------------------------------------------------------------
log('\n[8] custom rate in force (15 AED/h from today)');
await db.query(
  'select public.upsert_employee_trade_rate($1, $2, 15, null)', [WORKER, TRADE]);

const { rows: list1 } = await db.query(
  'select public.list_employee_trade_rates($1) as r', [WORKER]);
check('list_employee_trade_rates returns the new card',
  Array.isArray(list1[0].r) && list1[0].r.length === 1
  && Number(list1[0].r[0].hourly_rate) === 15
  && list1[0].r[0].trade_name === 'Harness Trade',
  `got ${JSON.stringify(list1[0].r)}`);
check('list does NOT leak employee names (client resolves them)',
  list1[0].r[0].employee_name === undefined);

const { rows: custCalc } = await db.query(
  'select public.calculate_employee_payroll($1, $2, $3) as r', [WORKER, yr, mo]);
const custLines = custCalc[0].r.lines;
check('custom rate: ONE line for the whole record (no tier split)',
  custLines.length === 1 && Number(custLines[0].hours) === 15,
  `got ${JSON.stringify(custLines)}`);
check('custom line priced at 15 (overrides the whole role × tier grid)',
  Number(custLines[0].hourly_rate) === 15);
check('custom line flagged is_custom_rate = true', custLines[0].is_custom_rate === true);
check('custom gross = 15 h × 15 = 225', Number(custCalc[0].r.gross_salary) === 225,
  `got ${custCalc[0].r.gross_salary}`);

// ---------------------------------------------------------------------------
// 8. salary sheet — snapshot lines store + emit is_custom_rate
// ---------------------------------------------------------------------------
log('\n[9] salary sheet round-trip');
await db.query('select public.generate_payroll_period($1, $2)', [yr, mo]);
const { rows: stored } = await db.query(`
  select l.is_custom_rate, l.hourly_rate, l.hours
  from public.payroll_salary_line l
  join public.payroll_employee pe on pe.id = l.payroll_employee_id
  where pe.employee_id = $1
`, [WORKER]);
check('payroll_salary_line stores the custom flag + rate',
  stored.length === 1 && stored[0].is_custom_rate === true && Number(stored[0].hourly_rate) === 15,
  `got ${JSON.stringify(stored)}`);
const { rows: sheet } = await db.query(
  'select public.get_salary_sheet($1, $2) as r', [yr, mo]);
const sheetEmp = sheet[0].r.employees.find((e) => e.employee_id === WORKER);
const sheetLines = sheetEmp ? sheetEmp.sites.flatMap((s) => s.lines) : [];
check('get_salary_sheet emits is_custom_rate on the lines',
  sheetLines.length === 1 && sheetLines[0].is_custom_rate === true,
  `got ${JSON.stringify(sheetLines)}`);
check("get_salary_sheet's site rows also carry the flagged lines",
  sheet[0].r.sites.some((g) => g.rows.some((rw) => rw.lines.some((l) => l.is_custom_rate === true))));

// ---------------------------------------------------------------------------
// 9. eligibility — current_rate = custom rate, has_custom_rate = true
// ---------------------------------------------------------------------------
log('\n[10] eligibility honours the custom rate');
const { rows: elig } = await db.query(
  'select public.get_employee_salary_eligibility($1) as r', [WORKER]);
check('current_rate = 15 (custom, not the grid cell)',
  Number(elig[0].r.current_rate) === 15, `got ${elig[0].r.current_rate}`);
check('has_custom_rate = true', elig[0].r.has_custom_rate === true);

// ---------------------------------------------------------------------------
// 10. future-scheduled change — cap + both cards listed
// ---------------------------------------------------------------------------
log('\n[11] future-scheduled change (18 AED/h from tomorrow)');
const { rows: dateRows } = await db.query(
  'select current_date::text as today, (current_date + 1)::text as tomorrow, (current_date - 1)::text as yesterday'
);
const TODAY = dateRows[0].today;
const TOMORROW = dateRows[0].tomorrow;
const YESTERDAY = dateRows[0].yesterday;
await db.query(
  'select public.upsert_employee_trade_rate($1, $2, 18, current_date + 1)', [WORKER, TRADE]);
const { rows: list2 } = await db.query(
  'select public.list_employee_trade_rates($1) as r', [WORKER]);
check('list keeps BOTH active cards (current capped at today + future open)',
  list2[0].r.length === 2
  && Number(list2[0].r[0].hourly_rate) === 15
  && String(list2[0].r[0].effective_to) === TODAY
  && Number(list2[0].r[1].hourly_rate) === 18
  && list2[0].r[1].effective_to === null,
  `got ${JSON.stringify(list2[0].r)}`);
check('employee_rate_on(today) = 15, employee_rate_on(tomorrow) = 18',
  Number((await db.query('select public.employee_rate_on($1, $2, current_date) as r', [WORKER, TRADE])).rows[0].r) === 15
  && Number((await db.query('select public.employee_rate_on($1, $2, current_date + 1) as r', [WORKER, TRADE])).rows[0].r) === 18);
// today's calc still prices at 15
const { rows: stillCalc } = await db.query(
  'select public.calculate_employee_payroll($1, $2, $3) as r', [WORKER, yr, mo]);
check("today's payroll still prices at 15 (future change does not leak back)",
  Number(stillCalc[0].r.gross_salary) === 225, `got ${stillCalc[0].r.gross_salary}`);

// ---------------------------------------------------------------------------
// 11. delete — rejoin the global grid
// ---------------------------------------------------------------------------
log('\n[12] delete the card (future rows deleted, today row deleted outright)');
await db.query('select public.delete_employee_trade_rate($1, $2)', [WORKER, TRADE]);
const { rows: list3 } = await db.query(
  'select public.list_employee_trade_rates($1) as r', [WORKER]);
check('no active cards left after the delete', list3[0].r.length === 0,
  `got ${JSON.stringify(list3[0].r)}`);
const { rows: histRows } = await db.query(
  'select count(*)::int as n from public.employee_trade_rate where employee_id = $1', [WORKER]);
check('the row effective TODAY was deleted outright (never in force)',
  histRows[0].n === 0, `got ${histRows[0].n} residual rows`);
const { rows: afterDelCalc } = await db.query(
  'select public.calculate_employee_payroll($1, $2, $3) as r', [WORKER, yr, mo]);
check('payroll rejoins the global grid (split 10@10 + 5@20 = 200)',
  Number(afterDelCalc[0].r.gross_salary) === 200, `got ${afterDelCalc[0].r.gross_salary}`);

// ---------------------------------------------------------------------------
// 12. delete with a PAST period — end-dated, history keeps its price
// ---------------------------------------------------------------------------
log('\n[13] backdated card + delete keeps the historical period');
await db.query(
  'select public.upsert_employee_trade_rate($1, $2, 12, current_date - 10)', [WORKER, TRADE]);
const { rows: pastList } = await db.query(
  'select public.list_employee_trade_rates($1) as r', [WORKER]);
check('backdated (super admin) card is active from 10 days ago',
  pastList[0].r.length === 1 && Number(pastList[0].r[0].hourly_rate) === 12);
// yesterday's rate lookup (attendance is today, but the lookup is date-based)
check('employee_rate_on(yesterday) = 12 (period in force)',
  Number((await db.query('select public.employee_rate_on($1, $2, current_date - 1) as r', [WORKER, TRADE])).rows[0].r) === 12);
await db.query('select public.delete_employee_trade_rate($1, $2)', [WORKER, TRADE]);
const { rows: keptRows } = await db.query(`
  select effective_from::text as effective_from, effective_to::text as effective_to
  from public.employee_trade_rate
  where employee_id = $1 order by effective_from
`, [WORKER]);
check('delete end-dated the past period at YESTERDAY (history keeps its price)',
  keptRows.length === 1 && String(keptRows[0].effective_to) === YESTERDAY,
  `got ${JSON.stringify(keptRows)}`);
check('employee_rate_on(yesterday) still 12 after the delete',
  Number((await db.query('select public.employee_rate_on($1, $2, current_date - 1) as r', [WORKER, TRADE])).rows[0].r) === 12);
check('employee_rate_on(today) null after the delete (global grid)',
  (await db.query('select public.employee_rate_on($1, $2, current_date) as r', [WORKER, TRADE])).rows[0].r === null);
const { rows: list4 } = await db.query(
  'select public.list_employee_trade_rates($1) as r', [WORKER]);
check('end-dated card no longer listed', list4[0].r.length === 0);

// ---------------------------------------------------------------------------
// 13. backdating guard — normal admin denied
// ---------------------------------------------------------------------------
log('\n[14] permission guards');
const ADMIN = '22222222-2222-2222-2222-222222222222';
await db.query(`insert into auth.users (id, email) values ('${ADMIN}', 'admin@pulse.app')`);
await db.query(`update public.profiles set role = 'admin' where id = '${ADMIN}'`);
await db.query(`insert into public.menu_permission (profile_id, menu_key, allowed)
  values ('${ADMIN}', 'trade_management', true), ('${ADMIN}', 'salary_sheet', true)`);
await db.query(`select set_config('pulse.uid', '${ADMIN}', false)`);
let adminBackdate = null;
try {
  await db.query(
    'select public.upsert_employee_trade_rate($1, $2, 12, current_date - 5)', [WORKER, TRADE]);
} catch (e) {
  adminBackdate = e.message;
}
check('normal admin cannot backdate a custom rate', /super admin/i.test(adminBackdate ?? ''),
  `got ${adminBackdate}`);
// same-day upsert works for the admin
let adminOk = null;
try {
  await db.query('select public.upsert_employee_trade_rate($1, $2, 14, null)', [WORKER, TRADE]);
  adminOk = 'ok';
} catch (e) {
  adminOk = e.message;
}
check('normal admin CAN set a same-day custom rate', adminOk === 'ok', `got ${adminOk}`);
await db.query('select public.delete_employee_trade_rate($1, $2)', [WORKER, TRADE]);

// back to super admin — no permission for an anonymous caller
await db.query(`select set_config('pulse.uid', '', false)`);
let anonErr = null;
try {
  await db.query('select public.list_employee_trade_rates(null)');
} catch (e) {
  anonErr = e.message;
}
check('anonymous listing denied', /Access denied/i.test(anonErr ?? ''), `got ${anonErr}`);
await db.query(`select set_config('pulse.uid', '${SUPER}', false)`);

// ---------------------------------------------------------------------------
// 14. audit log
// ---------------------------------------------------------------------------
log('\n[15] payroll audit trail');
const { rows: audit } = await db.query(`
  select action, details from public.payroll_audit_log
  where action = 'custom_rate' order by created_at
`);
check('custom-rate actions audited (set + change + removes)',
  audit.length >= 4 && audit.every((a) => /Custom rate/i.test(a.details ?? '')),
  `got ${audit.length} entries: ${audit.map((a) => a.details).join(' | ')}`);

// ---------------------------------------------------------------------------
// 15. summary + shutdown
// ---------------------------------------------------------------------------
log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`}`);
await db.end();
await pg.stop();
process.exit(failures === 0 ? 0 : 1);
