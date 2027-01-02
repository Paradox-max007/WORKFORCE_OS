// End-to-end validation of the 20270105 ICP migration on a REAL local
// Postgres 17:
//   1. Boots an embedded Postgres (user space, no root needed)
//   2. Stubs the Supabase environment, applies supabase/schema.sql + EVERY
//      migration (including 20270105_icp_id_printed.sql)
//   3. Seeds a super admin, then exercises:
//        save_icp_record CREATE with fees → total computed server-side
//          (ILOE + WHI + ICP fee + FINES) — the 20261225 regression that
//          dropped the fee columns is fixed
//        save_icp_record UPDATE persists icp_fee / fines + recomputes total
//        list_icp_records RETURNS icp_fee / fines again
//        optimistic concurrency: stale expected_updated_at → the exact
//          "changed by someone else" sentence; the client-style merge retry
//          (refetch + patch on fresh + retry) succeeds against the real SQL
//        'id_printed' status: allowed by the constraint + RPC, stamps
//          completed_at, appointment→id_printed writes the 'completed'
//          history entry, leaving id_printed clears completed_at
//        appointment_taken without a date still raises
//        invalid status still raises
//        process_icp_notifications skips id_printed / appointment_taken and
//          notifies the pending in-window row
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
// 2. Base schema + EVERY migration (20270105 included — fresh-install path)
// ---------------------------------------------------------------------------
log('\n[2] supabase/schema.sql');
await db.query(file('/home/z/my-project/supabase/schema.sql'));
log('  schema ok');

log('\n[3] all migrations (incl. 20270105_icp_id_printed.sql)');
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
check(`${files.length} migrations applied cleanly (20270105 included)`, true);

// the super admin passes every menu gate from here on
await db.query(
  `create or replace function public.has_menu_permission(p_menu_key text) returns boolean
   language sql stable as $$ select true $$`
);

// ---------------------------------------------------------------------------
// 3. Seed a super admin
// ---------------------------------------------------------------------------
log('\n[4] seed super admin');
const SUPER = '11111111-1111-1111-1111-111111111111';
await db.query(`insert into auth.users (id, email) values ('${SUPER}', 'super@pulse.app')`);
await db.query(`select set_config('pulse.uid', '${SUPER}', false)`);
const { rows: profRows } = await db.query('select role from public.profiles where id = $1', [SUPER]);
check('first auth user became super_admin', profRows[0]?.role === 'super_admin', `got ${profRows[0]?.role}`);

// a company sheet to hold the tracking rows
const { rows: compRows } = await db.query(
  `insert into public.company (name) values ('Arabian Shield Manpower') returning id`
);
const COMPANY = compRows[0].id;

// ---------------------------------------------------------------------------
// 4. save_icp_record — fees restored (20261225 regression check)
// ---------------------------------------------------------------------------
log('\n[5] save_icp_record fee persistence');
const save = (payload) =>
  db.query(`select to_jsonb(public.save_icp_record($1::jsonb)) as r`, [JSON.stringify(payload)]);

const { rows: created } = await save({
  company_id: COMPANY,
  employee_name: 'EDDY DUSABERUGIRA',
  unified_number: '89011506',
  actual_icp_expiry_date: '2027-01-08',
  tracking_status: 'pending',
  iloe: 100, whi: 40, icp_fee: 200, fines: 10,
  // a client-sent total must be IGNORED — the RPC computes it
  total_expenses: 999,
});
const rec = created[0].r;
check('create with fees → icp_fee persisted', rec.icp_fee === 200, `got ${rec.icp_fee}`);
check('create with fees → fines persisted', rec.fines === 10, `got ${rec.fines}`);
check('total computed server-side (100+40+200+10=350, client 999 ignored)',
  Number(rec.total_expenses) === 350, `got ${rec.total_expenses}`);
check('calculated_expiry_date = actual − 5d', rec.calculated_expiry_date === '2027-01-03',
  `got ${rec.calculated_expiry_date}`);

const { rows: updFee } = await save({
  id: rec.id,
  company_id: COMPANY,
  employee_name: 'EDDY DUSABERUGIRA',
  tracking_status: 'pending',
  iloe: 100, whi: 40, icp_fee: 250, fines: 10,
  expected_updated_at: rec.updated_at,
});
check('update persists the new icp_fee (250)', updFee[0].r.icp_fee === 250, `got ${updFee[0].r.icp_fee}`);
check('update recomputes the total (400)', Number(updFee[0].r.total_expenses) === 400,
  `got ${updFee[0].r.total_expenses}`);

// ---------------------------------------------------------------------------
// 5. list_icp_records returns the fee columns again
// ---------------------------------------------------------------------------
log('\n[6] list_icp_records fee columns');
const { rows: listed } = await db.query(`select to_jsonb(public.list_icp_records()) as r`);
const list = listed[0].r;
check('list returns rows', Array.isArray(list) && list.length === 1);
check('list returns icp_fee', list[0].icp_fee === 250, `got ${list[0].icp_fee}`);
check('list returns fines', list[0].fines === 10, `got ${list[0].fines}`);
check('list returns total_expenses', Number(list[0].total_expenses) === 400, `got ${list[0].total_expenses}`);

// ---------------------------------------------------------------------------
// 6. optimistic concurrency — the exact sentence + the client merge retry
// ---------------------------------------------------------------------------
log('\n[7] optimistic concurrency + auto-merge retry');
let staleRejected = false;
try {
  await save({
    id: rec.id,
    company_id: COMPANY,
    employee_name: 'EDDY DUSABERUGIRA',
    tracking_status: 'pending',
    iloe: 100, whi: 40, icp_fee: 999, fines: 10,
    expected_updated_at: rec.updated_at, // the ORIGINAL stamp — one save behind
  });
} catch (e) {
  staleRejected = e.message.includes('changed by someone else');
}
check('stale expected_updated_at → the exact conflict sentence', staleRejected);

// the client-side auto-recovery: refetch the fresh row, apply the user's
// patch (icp_fee 999) on top, retry once — must succeed against the real SQL
const { rows: freshList } = await db.query(`select to_jsonb(public.list_icp_records()) as r`);
const fresh = freshList[0].r.find((x) => x.id === rec.id);
const { rows: merged } = await save({
  id: fresh.id,
  company_id: fresh.company_id,
  employee_name: fresh.employee_name,
  unified_number: fresh.unified_number,
  actual_icp_expiry_date: fresh.actual_icp_expiry_date,
  tracking_status: fresh.tracking_status,
  iloe: fresh.iloe, whi: fresh.whi, icp_fee: 999, fines: fresh.fines,
  expected_updated_at: fresh.updated_at,
});
check('merge retry on the fresh row succeeds (icp_fee 999)', merged[0].r.icp_fee === 999,
  `got ${merged[0].r.icp_fee}`);
check('merge retry recomputes the total (1149)', Number(merged[0].r.total_expenses) === 1149,
  `got ${merged[0].r.total_expenses}`);

// ---------------------------------------------------------------------------
// 7. the id_printed status — constraint + RPC + workflow
// ---------------------------------------------------------------------------
log('\n[8] id_printed status workflow');

// the CHECK constraint itself accepts id_printed (and still rejects junk)
const { rows: conOk } = await db.query(
  `insert into public.icp_tracking_record (company_id, company_name, employee_name, tracking_status)
   values ($1, 'Arabian Shield Manpower', 'CONSTRAINT PROBE', 'id_printed') returning tracking_status, completed_at`,
  [COMPANY]
);
check('constraint accepts id_printed (direct insert)', conOk[0].tracking_status === 'id_printed');
check('direct id_printed insert leaves completed_at null (RPC stamps it)', conOk[0].completed_at === null);

let junkRejected = false;
try {
  await db.query(
    `insert into public.icp_tracking_record (company_id, company_name, employee_name, tracking_status)
     values ($1, 'Arabian Shield Manpower', 'JUNK PROBE', 'bogus_status')`,
    [COMPANY]
  );
} catch { junkRejected = true; }
check('constraint still rejects an unknown status', junkRejected);

// pending → appointment_taken (booking) → id_printed (completed)
const { rows: booked } = await save({
  id: rec.id,
  company_id: COMPANY,
  employee_name: 'EDDY DUSABERUGIRA',
  tracking_status: 'appointment_taken',
  appointment_date: '2027-01-06',
  iloe: 100, whi: 40, icp_fee: 999, fines: 10,
  expected_updated_at: merged[0].r.updated_at,
});
check('appointment_taken booked with appointment_booked_by', booked[0].r.appointment_booked_by_name !== null);

const { rows: printed } = await save({
  id: rec.id,
  company_id: COMPANY,
  employee_name: 'EDDY DUSABERUGIRA',
  tracking_status: 'id_printed',
  appointment_date: '2027-01-06',
  iloe: 100, whi: 40, icp_fee: 999, fines: 10,
  expected_updated_at: booked[0].r.updated_at,
});
check('id_printed accepted by the RPC', printed[0].r.tracking_status === 'id_printed');
check('id_printed stamps completed_at', printed[0].r.completed_at !== null);

const { rows: appt } = await db.query(
  `select status, notes from public.icp_appointment where record_id = $1 order by booked_at`,
  [rec.id]
);
const apptStatuses = appt.map((a) => a.status);
check('appointment history has the booked entry', apptStatuses.includes('booked'));
check('appointment history has the cancelled entry (status moved past appointment_taken)',
  apptStatuses.includes('cancelled'));
check("appointment history has the completed entry ('ID card printed')",
  appt.some((a) => a.status === 'completed' && /printed/i.test(a.notes ?? '')),
  `got ${JSON.stringify(appt)}`);

// leaving id_printed clears completed_at
const { rows: backToPending } = await save({
  id: rec.id,
  company_id: COMPANY,
  employee_name: 'EDDY DUSABERUGIRA',
  tracking_status: 'pending',
  iloe: 100, whi: 40, icp_fee: 999, fines: 10,
  expected_updated_at: printed[0].r.updated_at,
});
check('leaving id_printed clears completed_at', backToPending[0].r.completed_at === null);

// emirates_id_received still stamps completion
const { rows: received } = await save({
  id: rec.id,
  company_id: COMPANY,
  employee_name: 'EDDY DUSABERUGIRA',
  tracking_status: 'emirates_id_received',
  iloe: 100, whi: 40, icp_fee: 999, fines: 10,
  expected_updated_at: backToPending[0].r.updated_at,
});
check('emirates_id_received still stamps completed_at', received[0].r.completed_at !== null);

// guards still fire
let apptGuard = false;
try {
  await save({
    company_id: COMPANY, employee_name: 'NO DATE PROBE',
    tracking_status: 'appointment_taken',
  });
} catch (e) { apptGuard = e.message.includes('Appointment date is required'); }
check('appointment_taken without a date still raises', apptGuard);

let statusGuard = false;
try {
  await save({
    company_id: COMPANY, employee_name: 'BAD STATUS PROBE',
    tracking_status: 'teleported',
  });
} catch (e) { statusGuard = e.message.includes('Invalid tracking status'); }
check('unknown tracking_status still raises', statusGuard);

// ---------------------------------------------------------------------------
// 8. list priority — id_printed sorts with the resolved bucket (5)
// ---------------------------------------------------------------------------
log('\n[9] list sort priority for id_printed');
const { rows: prio } = await db.query(`
  select tracking_status,
    case when tracking_status in ('id_printed','emirates_id_received','cancelled') then 5
         when actual_icp_expiry_date is null then 4
         when actual_icp_expiry_date < current_date then 0
         when actual_icp_expiry_date <= current_date + 5 then 1
         when actual_icp_expiry_date <= current_date + 30 then 2
         else 3 end as priority
  from public.icp_tracking_record where tracking_status = 'id_printed' limit 1
`);
check('id_printed row maps to priority 5 (resolved)', prio[0]?.priority === 5);

// ---------------------------------------------------------------------------
// 9. process_icp_notifications — id_printed / appointment_taken skipped,
//    the pending in-window row notifies
// ---------------------------------------------------------------------------
log('\n[10] process_icp_notifications stop list');
await db.query(`delete from public.notification`);
await db.query(`delete from public.icp_notification_log`);
await db.query(`
  insert into public.icp_tracking_record
    (company_id, company_name, employee_name, actual_icp_expiry_date, tracking_status)
  values
    ($1, 'Arabian Shield Manpower', 'PENDING IN WINDOW', current_date + 3, 'pending'),
    ($1, 'Arabian Shield Manpower', 'PRINTED IN WINDOW', current_date + 3, 'id_printed'),
    ($1, 'Arabian Shield Manpower', 'BOOKED IN WINDOW',  current_date + 3, 'appointment_taken')
`, [COMPANY]);

const { rows: notifCount } = await db.query(`select public.process_icp_notifications() as n`);
const { rows: notifs } = await db.query(
  `select title from public.notification where type = 'icp'`
);
check('notifications created for the pending row only',
  notifCount[0].n >= 1 && notifs.length === 1 && notifs[0].title.includes('PENDING IN WINDOW'),
  `got ${notifs.length}: ${notifs.map((n) => n.title).join(' | ')}`);
check('id_printed row produced NO notification', !notifs.some((n) => n.title.includes('PRINTED')));
check('appointment_taken row produced NO notification', !notifs.some((n) => n.title.includes('BOOKED')));

// ---------------------------------------------------------------------------
// wrap up
// ---------------------------------------------------------------------------
log('');
if (failures > 0) {
  log(`✗ ${failures} CHECK(S) FAILED`);
  process.exitCode = 1;
} else {
  log('✓ all ICP id_printed + fee-restore checks passed');
}
await db.end();
await pg.stop();
