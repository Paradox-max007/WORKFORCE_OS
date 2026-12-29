// Unit check for the {{...}} bold-marker parser + closing company pipeline.
import { nocBodySegments, nocPlaceholderContext, renderNocText } from '../src/lib/noc';

const ctx = nocPlaceholderContext({
  noc_date: '2026-12-29',
  recipient_company: 'PERFECT FINISH COATING L.L.C',
  recipient_po_box: null,
  recipient_location: 'Dubai, UAE',
  project_name: 'DUBAI FESTIVAL CITY',
  issuing_company_name: 'M/s ARABIAN SHIELD A/C. UNITS FIX. CONT.',
  signature_name: 'Amira Sultan',
  signature_phone: '+971 4 123 4567',
  signature_email: 'noc@pulse.example',
  employees: [],
});

let failures = 0;
const check = (name: string, ok: boolean, detail?: string) => {
  if (!ok) {
    failures += 1;
    console.error(`FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  } else {
    console.log(`ok   ${name}`);
  }
};

// 1. the user's exact case: a literal company name wrapped in {{...}}
const segs = nocBodySegments(
  'In case of any injury or untoward incident at site we {{M/s ARABIAN SHIELD A/C. UNITS FIX. CONT.}}, take all Liabilities & Claims.',
  ctx,
  null,
);
check(
  'literal {{...}} becomes ONE bold segment without braces',
  segs.length === 3
    && segs[1].bold === true
    && segs[1].text === 'M/s ARABIAN SHIELD A/C. UNITS FIX. CONT.'
    && !segs.some((s) => s.text.includes('{{')),
  JSON.stringify(segs),
);

// 2. {{company name}} (spaces) resolves to the issuing company, bold
const segs2 = nocBodySegments('we {{company name}}, take all claims.', ctx, null);
check(
  '{{company name}} → bold issuing company name',
  segs2[1].bold === true && segs2[1].text === 'M/s ARABIAN SHIELD A/C. UNITS FIX. CONT.',
  JSON.stringify(segs2),
);

// 3. known non-bold placeholder still resolves
const rendered = renderNocText('Project {{project_name}} for {{recipient_company}}', ctx);
check(
  'known placeholders resolve',
  rendered === 'Project DUBAI FESTIVAL CITY for PERFECT FINISH COATING L.L.C',
  rendered,
);

// 4. unknown token: braces stripped, plain in renderNocText, bold in segments
const rendered4 = renderNocText('note {{custom note}} end', ctx);
check('unknown token renders its text (plain render)', rendered4 === 'note custom note end', rendered4);
const segs4 = nocBodySegments('note {{custom note}} end', ctx, null);
check('unknown token is bold in segments', segs4[1].bold === true && segs4[1].text === 'custom note', JSON.stringify(segs4));

// 5. literal company name (no braces) still auto-bolds
const segs5 = nocBodySegments(
  'we M/s ARABIAN SHIELD A/C. UNITS FIX. CONT., take all claims.',
  ctx,
  'M/s ARABIAN SHIELD A/C. UNITS FIX. CONT.',
);
check('plain literal company name auto-bolds', segs5[1].bold === true && segs5[1].text.includes('ARABIAN SHIELD'), JSON.stringify(segs5));

// 6. {{company_name}} token bold + no prototype leakage ({{constructor}})
const segs6 = nocBodySegments('x {{constructor}} y', ctx, null);
check(
  '{{constructor}} is treated as a bold literal, not a prototype key',
  segs6[1].text === 'constructor' && segs6[1].bold === true,
  JSON.stringify(segs6),
);

// 7. date placeholder renders DD-MM-YYYY
check('{{date}} renders', renderNocText('dated {{date}}', ctx) === 'dated 29-12-2026', renderNocText('dated {{date}}', ctx));

if (failures > 0) {
  console.error(`\n${failures} FAILURE(S)`);
  process.exit(1);
}
console.log('\nAll parser checks passed.');
