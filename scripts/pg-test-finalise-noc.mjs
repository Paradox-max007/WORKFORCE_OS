// End-to-end validation of the NOC SQL chain on a REAL local Postgres 17.
//
// Covers the 20261228 lpad fix, the 20261229 update (footer asset kind,
// sign & seal merge, edit-after-finalise) AND the 20261230 update (footer
// first-of-kind auto-default restored + backfill, editable closing company
// name):
//   1. Boots an embedded Postgres (user space, no root needed)
//   2. Stubs the Supabase environment (auth/storage schemas, anon+authenticated
//      +service_role roles, supabase_realtime publication, guard functions)
//   3. Applies supabase/schema.sql + every migration EXCEPT the 20261229 and
//      20261230 updates (applied later, in order, so the legacy conversion and
//      the default-less footer state can be exercised with real rows)
//   4. Seeds a super admin, company, branch, NOC template, employee AND legacy
//      'seal' + 'signature' assets, then issues NOC-2026-0001 WITH them
//   5. Applies 20261229 — legacy assets merge into ONE default sign_and_seal
//      per company, the record's stamp reference carries over, the JSON
//      exposes the new keys, a footer upload lands is_default=FALSE (the bug
//      the 20261230 update fixes)
//   6. Applies 20261230 — the BACKFILL promotes that default-less footer, a
//      second footer never steals the default, an explicit default demotes
//      its sibling, and the closing company name round-trips
//   7. Edit-after-finalise: save_noc_record on the finalised record keeps the
//      reference + finalisation date + auto-registered site, refreshes the
//      generated-document metadata; archived records stay locked
//   8. A second finalisation still numbers sequentially (lpad regression)
//      and duplicate_noc carries footer + sign & seal + closing company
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
// 2. Base schema + every migration EXCEPT the 20261229 update (applied later
//    so the legacy seal/signature conversion can be exercised with real rows)
// ---------------------------------------------------------------------------
log('\n[2] supabase/schema.sql');
await db.query(file('/home/z/my-project/supabase/schema.sql'));
log('  schema ok');

log('\n[3] all migrations except the 20261229/20261230 updates (applied in [6]/[6b])');
const dir = '/home/z/my-project/supabase/migrations';
const UPDATES = [
  '20261229_noc_footer_signseal_editable.sql',
  '20261230_noc_footer_default_closing.sql',
];
const files = readdirSync(dir)
  .filter((f) => f.endsWith('.sql') && !UPDATES.includes(f))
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
}
check(`${files.length} pre-update migrations applied cleanly`, true);

// ---------------------------------------------------------------------------
// 3. Seed: super admin, company, branch, template, employee + LEGACY assets
// ---------------------------------------------------------------------------
log('\n[4] seed + legacy seal/signature assets');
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

// legacy asset kinds — seeded through the OLD save_noc_company_asset (still
// accepts 'seal'/'signature' at this point in the migration chain)
const saveAsset = async (type, name) => {
  const { rows } = await db.query('select public.save_noc_company_asset($1::jsonb) as r', [
    JSON.stringify({
      company_id: co[0].id,
      asset_type: type,
      asset_name: name,
      storage_path: `legacy/${type}.png`,
      mime_type: 'image/png',
    }),
  ]);
  return rows[0].r;
};
const sealAsset = await saveAsset('seal', 'Round Company Seal');
const sigAsset = await saveAsset('signature', 'Authorised Signature');
check('legacy seal + signature assets stored', !!sealAsset.id && !!sigAsset.id);

// a footer asset is NOT possible before the update — the old catalogue rejects it
let footerRejected = null;
try {
  await saveAsset('footer', 'Too Early Footer');
  check('footer rejected before the 20261229 update', false);
} catch (e) {
  footerRejected = e.message;
  check('footer rejected before the 20261229 update', /Invalid asset type/.test(footerRejected));
}

// ---------------------------------------------------------------------------
// 4. Draft + finalise NOC-2026-0001 WITH the legacy stamp pair
// ---------------------------------------------------------------------------
log('\n[5] save_noc_record (draft) + finalise with legacy assets');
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
  seal_asset_id: sealAsset.id,
  signature_asset_id: sigAsset.id,
  employees: [{ employee_id: emp[0].id }],
};
const { rows: draft } = await db.query('select public.save_noc_record($1::jsonb) as r', [
  JSON.stringify(draftPayload),
]);
check('draft created', draft[0].r.status === 'draft' && !!draft[0].r.id);

const { rows: fin } = await db.query('select public.finalise_noc($1) as r', [draft[0].r.id]);
const r1 = fin[0].r;
check('reference NOC-2026-0001', r1.noc_reference === 'NOC-2026-0001', `got ${r1.noc_reference}`);
check('auto site created', r1.created_site_name === 'Saadiyat Project');
const finalisedAt = r1.finalised_at;

// ---------------------------------------------------------------------------
// 5. Apply the 20261229 update — migration + conversion checks
// ---------------------------------------------------------------------------
log('\n[6] apply 20261229_noc_footer_signseal_editable.sql');
await db.query(file(`${dir}/${UPDATES[0]}`));
log('  migration ok');

const { rows: convAssets } = await db.query(
  "select asset_type, asset_name, is_default from public.noc_company_asset order by created_at"
);
check(
  'legacy assets merged into sign_and_seal',
  convAssets.length === 2 && convAssets.every((a) => a.asset_type === 'sign_and_seal'),
  JSON.stringify(convAssets)
);
check(
  'exactly ONE default of the merged kind (the ex-seal one)',
  convAssets.filter((a) => a.is_default).length === 1
    && convAssets.find((a) => a.is_default).asset_name.includes('Seal'),
  JSON.stringify(convAssets.map((a) => ({ n: a.asset_name, d: a.is_default })))
);

const { rows: convRec } = await db.query(
  'select sign_and_seal_asset_id, footer_asset_id, signature_asset_id, seal_asset_id from public.noc_record where id = $1',
  [r1.id]
);
check(
  'record stamp carried over (signature wins when both existed)',
  convRec[0].sign_and_seal_asset_id === sigAsset.id,
  `got ${convRec[0].sign_and_seal_asset_id} vs sig ${sigAsset.id}`
);
check('footer column present + null', convRec[0].footer_asset_id === null);

const { rows: jsonKeys } = await db.query(
  "select public.noc_record_json(r) as j from public.noc_record r where id = $1",
  [r1.id]
);
check(
  'noc_record_json exposes the new keys',
  jsonKeys[0].j.footer_asset_id !== undefined
    && jsonKeys[0].j.sign_and_seal_asset_id === sigAsset.id
    && jsonKeys[0].j.seal_asset_id === undefined
    && jsonKeys[0].j.signature_asset_id === undefined
);

// the new asset kinds now work; the old ones are refused
const footerAsset = await saveAsset('footer', 'Tagline Footer Strip');
check('footer asset accepted after the update', footerAsset.asset_type === 'footer');
check(
  'footer stored is_default=FALSE under the 20261229 writer (the missing-auto-default bug)',
  footerAsset.is_default === false,
  `got is_default=${footerAsset.is_default}`
);
const ssAsset = await saveAsset('sign_and_seal', 'Combined Stamp');
check('sign_and_seal asset accepted after the update', ssAsset.asset_type === 'sign_and_seal');
let oldKindRejected = null;
try {
  await saveAsset('seal', 'Backdated Seal');
  check("legacy 'seal' kind refused after the update", false);
} catch (e) {
  oldKindRejected = e.message;
  check("legacy 'seal' kind refused after the update", /Invalid asset type/.test(oldKindRejected));
}

// ---------------------------------------------------------------------------
// 5b. Apply the 20261230 update — footer default restore + closing company
// ---------------------------------------------------------------------------
log('\n[6b] apply 20261230_noc_footer_default_closing.sql');
await db.query(file(`${dir}/${UPDATES[1]}`));
log('  migration ok');

// the BACKFILL promoted the default-less footer stored under the old writer
const { rows: backfillRows } = await db.query(
  "select is_default from public.noc_company_asset where asset_type = 'footer' and asset_name = 'Tagline Footer Strip'"
);
check(
  'backfill promoted the default-less footer to default',
  backfillRows[0]?.is_default === true,
  `got ${backfillRows[0]?.is_default}`
);

// a second footer of the same kind must NOT steal the default
const footer2 = await saveAsset('footer', 'Alternate Footer Strip');
check(
  'second footer does not steal the default',
  footer2.is_default === false,
  `got is_default=${footer2.is_default}`
);
// explicitly setting it as default demotes its sibling (one default per kind)
await db.query(
  'select public.save_noc_company_asset($1::jsonb)',
  [JSON.stringify({
    id: footer2.id,
    company_id: co[0].id,
    asset_type: 'footer',
    asset_name: 'Alternate Footer Strip',
    storage_path: 'legacy/footer.png',
    mime_type: 'image/png',
    is_default: true,
    is_active: true,
  })]
);
const { rows: footerDefaults } = await db.query(
  "select asset_name from public.noc_company_asset where asset_type = 'footer' and is_default"
);
check(
  'explicit default demotes the sibling (exactly one default per kind)',
  footerDefaults.length === 1 && footerDefaults[0].asset_name === 'Alternate Footer Strip',
  JSON.stringify(footerDefaults)
);
// a FIRST footer of a kind still auto-defaults (new company)
const { rows: co2 } = await db.query("insert into public.company (name) values ('Gulf Test LLC') returning id");
const { rows: firstFooter } = await db.query(
  'select public.save_noc_company_asset($1::jsonb) as r',
  [JSON.stringify({
    company_id: co2[0].id,
    asset_type: 'footer',
    asset_name: 'Gulf First Footer',
    storage_path: 'gulf/footer.png',
    mime_type: 'image/png',
  })]
);
check(
  'FIRST footer of a kind auto-becomes the default (rule restored)',
  firstFooter[0].r.is_default === true,
  `got is_default=${firstFooter[0].r.is_default}`
);
const { rows: closingCol } = await db.query(
  "select column_name from information_schema.columns where table_name = 'noc_record' and column_name = 'closing_company_name'"
);
check('closing_company_name column added', closingCol.length === 1);

// ---------------------------------------------------------------------------
// 6. EDIT AFTER FINALISE — content refresh, reference + site preserved
// ---------------------------------------------------------------------------
log('\n[7] edit the finalised NOC (save_noc_record on a generated record)');
const editPayload = {
  ...draftPayload,
  recipient_company: 'Al Nahda Contracting LLC',
  project_name: 'Saadiyat Village',
  closing_company_name: 'ASM',
  footer_asset_id: footerAsset.id,
  sign_and_seal_asset_id: ssAsset.id,
};
delete editPayload.seal_asset_id;
delete editPayload.signature_asset_id;
const { rows: edited } = await db.query(
  'select public.save_noc_record($1::jsonb || jsonb_build_object($2::text, $3::text)) as r',
  [JSON.stringify(editPayload), 'id', r1.id]
);
const r1e = edited[0].r;
check('edit accepted on the finalised record', r1e.status === 'generated');
check('reference preserved (NOC-2026-0001)', r1e.noc_reference === 'NOC-2026-0001', `got ${r1e.noc_reference}`);
check('finalisation date preserved', r1e.finalised_at === finalisedAt);
check('recipient + project updated', r1e.recipient_company === 'Al Nahda Contracting LLC'
  && r1e.project_name === 'Saadiyat Village');
check('footer + sign & seal updated on the record', r1e.footer_asset_id === footerAsset.id
  && r1e.sign_and_seal_asset_id === ssAsset.id);
check('closing company name saved on the finalised record', r1e.closing_company_name === 'ASM',
  `got ${JSON.stringify(r1e.closing_company_name)}`);
check('auto-registered site preserved', r1e.created_site_name === 'Saadiyat Project',
  `got ${r1e.created_site_name}`);

const { rows: docsAfterEdit } = await db.query(
  'select file_name from public.noc_document where noc_id = $1 order by document_type',
  [r1.id]
);
check(
  'generated-document metadata refreshed (new recipient in file names)',
  docsAfterEdit.length === 2
    && docsAfterEdit.some((d) => d.file_name === 'NOC-2026-0001-Al-Nahda-Contracting-LLC-WITH-LETTERHEAD.PDF'),
  JSON.stringify(docsAfterEdit.map((d) => d.file_name))
);

// a half-filled edit of a finalised record is refused (finalise strictness)
let halfFilled = null;
try {
  await db.query(
    'select public.save_noc_record($1::jsonb || jsonb_build_object($2::text, $3::text))',
    [JSON.stringify({ ...editPayload, subject: '', branch_id: null }), 'id', r1.id]
  );
  check('half-filled edit of a finalised NOC refused', false);
} catch (e) {
  halfFilled = e.message;
  check('half-filled edit of a finalised NOC refused', /Subject is required/.test(halfFilled), halfFilled);
}

// archived records stay locked
await db.query('select public.archive_noc($1, true)', [r1.id]);
let archivedLocked = null;
try {
  await db.query(
    'select public.save_noc_record($1::jsonb || jsonb_build_object($2::text, $3::text))',
    [JSON.stringify(editPayload), 'id', r1.id]
  );
  check('archived NOC edit refused', false);
} catch (e) {
  archivedLocked = e.message;
  check('archived NOC edit refused', /archived/.test(archivedLocked), archivedLocked);
}
await db.query('select public.archive_noc($1, false)', [r1.id]);
const { rows: restored } = await db.query('select status from public.noc_record where id = $1', [r1.id]);
check('restore returns the NOC to generated', restored[0].status === 'generated');

// ---------------------------------------------------------------------------
// 7. A second NOC still numbers sequentially (lpad regression after update)
// ---------------------------------------------------------------------------
log('\n[8] second NOC → sequential reference + duplicate carries the new fields');
const payload2 = {
  ...draftPayload,
  project_name: 'Yas Bay Project',
  closing_company_name: 'GULF',
  footer_asset_id: footerAsset.id,
  sign_and_seal_asset_id: ssAsset.id,
};
delete payload2.seal_asset_id;
delete payload2.signature_asset_id;
const { rows: d2 } = await db.query('select public.save_noc_record($1::jsonb) as r', [
  JSON.stringify(payload2),
]);
const { rows: f2 } = await db.query('select public.finalise_noc($1) as r', [d2[0].r.id]);
check('reference NOC-2026-0002 (sequential after the update)', f2[0].r.noc_reference === 'NOC-2026-0002',
  `got ${f2[0].r.noc_reference}`);

const { rows: dup } = await db.query('select public.duplicate_noc($1) as r', [f2[0].r.id]);
check(
  'duplicate carries footer + sign & seal, forgets the reference',
  dup[0].r.status === 'draft' && dup[0].r.noc_reference === null
    && dup[0].r.footer_asset_id === footerAsset.id
    && dup[0].r.sign_and_seal_asset_id === ssAsset.id
);
check(
  'finalised NOC keeps its closing company name through the json',
  f2[0].r.closing_company_name === 'GULF',
  `got ${JSON.stringify(f2[0].r.closing_company_name)}`
);
check(
  'duplicate carries the closing company name',
  dup[0].r.closing_company_name === 'GULF',
  `got ${JSON.stringify(dup[0].r.closing_company_name)}`
);

// re-finalisation of an already-finalised record is still refused
let alreadyFinalised = null;
try {
  await db.query('select public.finalise_noc($1)', [r1.id]);
  check('finalise on a finalised record still refused', false);
} catch (e) {
  alreadyFinalised = e.message;
  check('finalise on a finalised record still refused', /already finalised/.test(alreadyFinalised));
}

// ---------------------------------------------------------------------------
await db.end();
await pg.stop();
log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : failures + ' CHECK(S) FAILED'}`);
process.exit(failures === 0 ? 0 : 1);
