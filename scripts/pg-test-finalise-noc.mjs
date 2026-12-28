// End-to-end validation of the finalise_noc lpad fix on a REAL local Postgres 17.
//
// What it does:
//   1. Boots an embedded Postgres (user space, no root needed)
//   2. Stubs the Supabase environment (auth/storage schemas, anon+authenticated
//      roles, supabase_realtime publication)
//   3. Applies supabase/schema.sql + ALL migrations in order (incl. the new
//      20261228_noc_lpad_fix.sql) — proving the whole chain still applies cleanly
//   4. Seeds a super admin, company, branch, NOC template, employee
//   5. REPRODUCES the user's bug: swaps the broken finalise_noc back in and
//      confirms the exact error "function lpad(integer, integer, unknown) does not exist"
//   6. Re-applies the fix migration, finalises an NOC and verifies the entire
//      downstream chain: reference number, auto-created site, team move,
//      site_transfer log, noc_document rows, second sequential reference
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
-- guard-function pre-stubs: schema.sql has policies that reference
-- is_staff()/has_menu_permission() BEFORE the real definitions appear later
-- in the same file (they only apply on a fresh Supabase because the functions
-- already exist there). Pre-stub them; the real bodies replace these.
create or replace function public.is_super_admin() returns boolean language sql stable as $$ select false $$;
create or replace function public.is_staff() returns boolean language sql stable as $$ select false $$;
create or replace function public.has_menu_permission(p_menu_key text) returns boolean language sql stable as $$ select false $$;
`);
log('  stubs ok');

// ---------------------------------------------------------------------------
// 2. Base schema + every migration, in order
// ---------------------------------------------------------------------------
log('\n[2] supabase/schema.sql');
try {
  await db.query(file('/home/z/my-project/supabase/schema.sql'));
} catch (e) {
  if (e.position) {
    const sql = file('/home/z/my-project/supabase/schema.sql');
    const pos = Number(e.position);
    const stmtStart = sql.lastIndexOf(';', pos - 1) + 1;
    const stmtEnd = sql.indexOf(';', pos);
    console.error(
      `  FAILING STATEMENT (pos ${pos}):\n` +
        sql.slice(Math.max(stmtStart, pos - 1500), Math.min(stmtEnd + 1, pos + 800))
    );
  }
  throw e;
}
log('  schema ok');

log('\n[3] all migrations, in order');
const dir = '/home/z/my-project/supabase/migrations';
const files = readdirSync(dir)
  .filter((f) => f.endsWith('.sql'))
  .sort();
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
  log(`  ${f}`);
}
check(`${files.length} migrations applied cleanly`, true);

// ---------------------------------------------------------------------------
// 3. Seed: super admin (first profile → super_admin via trigger), company,
//    branch, NOC template + version, one roster employee
// ---------------------------------------------------------------------------
log('\n[4] seed');
const SUPER = '11111111-1111-1111-1111-111111111111';
await db.query(`insert into auth.users (id, email) values ('${SUPER}', 'super@pulse.app')`);
await db.query(`select set_config('pulse.uid', '${SUPER}', false)`);
const { rows: profRows } = await db.query(
  "select role from public.profiles where id = $1",
  [SUPER]
);
check('first auth user became super_admin', profRows[0]?.role === 'super_admin', `got ${profRows[0]?.role}`);

const { rows: co } = await db.query(
  "insert into public.company (name) values ('ASM Contracting LLC') returning id"
);
const { rows: br } = await db.query(
  "insert into public.branch (name, location) values ('Dubai Branch', 'Dubai') returning id"
);
const { rows: tpl } = await db.query(
  `insert into public.noc_template (name, body_content, company_id, created_by)
   values ('General NOC', 'We hereby certify that the listed employees are under our sponsorship.',
           $1, $2) returning id, version`,
  [co[0].id, SUPER]
);
await db.query(
  `insert into public.noc_template_version
     (template_id, version_number, template_name, subject, body_content, closing_content, layout_config, created_by)
   values ($1, 1, 'General NOC', 'NO OBJECTION CERTIFICATE',
           'We hereby certify that the listed employees are under our sponsorship.',
           'Thanks & Regards', '{"letterhead_reserve_mm":42,"footer_reserve_mm":20}', $2)`,
  [tpl[0].id, SUPER]
);
const { rows: emp } = await db.query(
  `insert into public.employee
     (full_name, employee_code, nationality, position, company_name, passport_number, status)
   values ('Rahul Test Kumar', 'ASM-2026-001', 'Indian', 'Electrician',
           'ASM Contracting LLC', 'P1234567', 'active')
   returning id`
);
log(`  company=${co[0].id} branch=${br[0].id} template=${tpl[0].id} employee=${emp[0].id}`);

// ---------------------------------------------------------------------------
// 4. Draft an NOC through the real save_noc_record RPC
// ---------------------------------------------------------------------------
log('\n[5] save_noc_record (draft)');
const draftPayload = {
  issuing_company_id: co[0].id,
  template_id: tpl[0].id,
  recipient_company: 'Al Nahda Contracting',
  recipient_po_box: '12345',
  recipient_location: 'Abu Dhabi',
  project_name: 'Saadiyat Project',
  branch_id: br[0].id,
  noc_date: '2026-12-28',
  subject: 'NO OBJECTION CERTIFICATE',
  body_content: 'We hereby certify that the listed employees are under our sponsorship.',
  employees: [{ employee_id: emp[0].id }],
};
const { rows: draft } = await db.query('select public.save_noc_record($1::jsonb) as r', [
  JSON.stringify(draftPayload),
]);
const draft1 = draft[0].r;
check('draft created', draft1.status === 'draft' && !!draft1.id, JSON.stringify(draft1).slice(0, 120));
check('draft carries branch + employee snapshot', draft1.branch_name === 'Dubai Branch'
  && draft1.employees?.length === 1 && draft1.employees[0].employee_name === 'Rahul Test Kumar');

// ---------------------------------------------------------------------------
// 5. Reproduce the user's bug: swap the BROKEN finalise_noc back in
// ---------------------------------------------------------------------------
log('\n[6] reproduce the original bug (broken lpad)');
const fixSql = file('/home/z/my-project/supabase/migrations/20261228_noc_lpad_fix.sql');
// swap ONLY the body statement (the header comment quotes both spellings)
const fixedLine = "v_reference := 'NOC-' || v_year::text || '-' || lpad((coalesce(v_max, 0) + 1)::text, 4, '0');";
const brokenLine = "v_reference := 'NOC-' || v_year::text || '-' || lpad(coalesce(v_max, 0) + 1, 4, '0');";
const brokenSql = fixSql.replace(fixedLine, brokenLine);
if (brokenSql === fixSql) {
  check('broken variant actually differs from fix', false, '(replace found nothing)');
}
await db.query(brokenSql);
check(
  'broken body really installed (pg_proc live check)',
  await (async () => {
    const { rows } = await db.query(
      "select prosrc from pg_proc p join pg_namespace n on n.oid = p.pronamespace "
        + "where n.nspname = 'public' and p.proname = 'finalise_noc'"
    );
    return /lpad\(coalesce\(v_max, 0\) \+ 1, 4, '0'\)/.test(rows[0].prosrc)
      && !/lpad\(\(coalesce\(v_max, 0\) \+ 1\)::text, 4, '0'\)/.test(rows[0].prosrc);
  })()
);
let bugSeen = null;
try {
  await db.query('select public.finalise_noc($1)', [draft1.id]);
  check('bug reproduced (expected an error)', false);
} catch (e) {
  bugSeen = e.message;
  check(
    `exact user error raised: "${bugSeen}"`,
    /lpad\(integer, integer, unknown\) does not exist/.test(bugSeen)
  );
}
// the draft must still be intact (error fired before any write)
const { rows: still } = await db.query(
  'select status, noc_reference from public.noc_record where id = $1',
  [draft1.id]
);
check('draft untouched after failed finalise', still[0].status === 'draft' && still[0].noc_reference === null);

// ---------------------------------------------------------------------------
// 6. Apply the fix migration and finalise — verify the whole chain
// ---------------------------------------------------------------------------
log('\n[7] apply 20261228_noc_lpad_fix.sql + finalise');
await db.query(fixSql);
const { rows: fin } = await db.query('select public.finalise_noc($1) as r', [draft1.id]);
const r1 = fin[0].r;
check('reference NOC-2026-0001', r1.noc_reference === 'NOC-2026-0001', `got ${r1.noc_reference}`);
check('status generated + finalised_at set', r1.status === 'generated' && !!r1.finalised_at);
check('created_site_name = Saadiyat Project', r1.created_site_name === 'Saadiyat Project');

const { rows: site } = await db.query(
  `select s.id, s.name, s.client_name, s.project_name, s.branch_id, b.name as branch_name
   from public.site s left join public.branch b on b.id = s.branch_id
   where s.name = 'Saadiyat Project'`
);
check('auto site created under the branch', site.length === 1
  && site[0].client_name === 'Al Nahda Contracting'
  && site[0].branch_name === 'Dubai Branch');

const { rows: moved } = await db.query(
  'select current_site_id, is_team_leader, team_leader_site_id from public.employee where id = $1',
  [emp[0].id]
);
check('employee moved onto the new site (leaderless)', moved[0].current_site_id === site[0].id
  && moved[0].is_team_leader === false && moved[0].team_leader_site_id === null);

const { rows: xf } = await db.query(
  `select from_site_id, to_site_id, effective_date::text as effective_date
   from public.site_transfer where employee_id = $1 order by created_at desc limit 1`,
  [emp[0].id]
);
check('site_transfer logged for today', xf.length === 1 && xf[0].to_site_id === site[0].id
  && xf[0].effective_date === '2026-12-28', JSON.stringify(xf));

const { rows: docs } = await db.query(
  'select document_type, file_name from public.noc_document where noc_id = $1 order by document_type',
  [draft1.id]
);
check('2 generated-document rows', docs.length === 2
  && docs.some((d) => d.file_name === 'NOC-2026-0001-Al-Nahda-Contracting-WITH-LETTERHEAD.PDF')
  && docs.some((d) => d.file_name === 'NOC-2026-0001-Al-Nahda-Contracting-WITHOUT-LETTERHEAD.PDF'),
  JSON.stringify(docs.map((d) => d.file_name)));

// ---------------------------------------------------------------------------
// 7. Second NOC → sequential reference 0002, second site
// ---------------------------------------------------------------------------
log('\n[8] second NOC → sequential reference');
const payload2 = { ...draftPayload, project_name: 'Yas Bay Project' };
const { rows: d2 } = await db.query('select public.save_noc_record($1::jsonb) as r', [
  JSON.stringify(payload2),
]);
const { rows: f2 } = await db.query('select public.finalise_noc($1) as r', [d2[0].r.id]);
check('reference NOC-2026-0002', f2[0].r.noc_reference === 'NOC-2026-0002', `got ${f2[0].r.noc_reference}`);
check('second site created', f2[0].r.created_site_name === 'Yas Bay Project');

// re-finalise must be rejected (immutable)
let immut = null;
try {
  await db.query('select public.finalise_noc($1)', [draft1.id]);
  check('finalised NOC is immutable', false);
} catch (e) {
  immut = e.message;
  check('finalised NOC is immutable', /already finalised/.test(immut));
}

// ---------------------------------------------------------------------------
await db.end();
await pg.stop();
log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : failures + ' CHECK(S) FAILED'}`);
process.exit(failures === 0 ? 0 : 1);
