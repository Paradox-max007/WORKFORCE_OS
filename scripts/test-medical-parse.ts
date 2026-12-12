// Unit-test the medical fitness parser against the real sample certificate
// text layer (extracted exactly as pdf.js produces it) + edge cases.
import { parseMedicalFitnessText, officialJoinDateOf, addDaysYmd } from '../src/lib/files/medical-fitness';

let failed = 0;
function check(name: string, got: unknown, want: unknown): void {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} → ${JSON.stringify(got)}${ok ? '' : ` (want ${JSON.stringify(want)})`}`);
}

// --- the exact lines pdf.js produces for the uploaded sample certificate ---
const SAMPLE = [
  'ﺔﻣﺎﻌﻟا ﺔﺤﺼﻟا تﺎﻣﺪﺧ اداره',
  'Public Health Services Dep.',
  'Medical Fitness Centers Sec',
  '2026/10/24 ﺦﻳرﺎﺘﻟا',
  '26109056723 XX ﻞﺠﺴﻟا ﻢﻗر',
  'Name in Arabic ﻮﺒﻴﺟ ىسﻮﻣ ﺔﻴﺑﺮﻌﻟا ﺔﻐﻠﻟﺎﺑ ﻢﺳﻻا',
  'Name in English MOUSSA DJIBO ﺔﻳزيﻠﺠﻧﻻا ﺔﻐﻠﻟﺎﺑ ﻢﺳﻻا',
  'UID Number 90260570 ﺪﺣﻮﻤﻟا ﻢﻗﺮﻟا Age 48 ﺮﻤﻌﻟا',
  'Nationality NIGER ﺮﺠﻴﻨﻟا ﺔﻳرﻮﻬﻤﺟ ﺔﻴﺴﻨﺠﻟا',
  'Occupation Scaffolder لﺎﻘﺳ ﺔﻨﻬﻤﻟا',
  'Visa Number 301/2026/2/98960 ﺔﻣﺎﻗﻻا/لﻮﺨﺪﻟا اذن ﻢﻗر',
  'Passport Number 14PC11295 ازﻮﺠﻟا ﻢﻗر',
  'Medically Fit',
  '2026/10/24 ﺦﻳرﺎﺘﺑ INV-20261024-1675A69E ﻢﻗر لﺎﺼﻳﻻﺎﺑ مﻮﺳﺮﻟا دتﺪﺳ',
  'Audit Trail c3a5443f-87c9-49fc-aead-fed11313b475 Auth Key ELSAA6Q53MW4H6BH',
  '01-01-F-SCM-PHL-PHD',
  '97165623333 shjmun.gov.ae infoshjmun.gov.ae 22 AlMusallah,SHJ',
].join('\n');

check('sample certificate issue date', parseMedicalFitnessText(SAMPLE), '2026-10-24');
check('official join = issue + 1 day', officialJoinDateOf('2026-10-24'), '2026-10-25');
check('user example: 15 Dec 2026 → 16 Dec 2026', officialJoinDateOf('2026-12-15'), '2026-12-16');
check('month rollover 2026-10-31 → 11-01', officialJoinDateOf('2026-10-31'), '2026-11-01');
check('year rollover 2026-12-31 → 2027-01-01', officialJoinDateOf('2026-12-31'), '2027-01-01');
check('leap year 2028-02-28 → 02-29', officialJoinDateOf('2028-02-28'), '2028-02-29');
check('addDaysYmd(-1) inverse', addDaysYmd('2026-10-25', -1), '2026-10-24');

// --- edge cases ---
check('visa-number noise only → null', parseMedicalFitnessText('Visa Number 301/2026/2/98960\nUID 90260570'), null);
check('audit-trail UUID noise → null', parseMedicalFitnessText('Audit Trail c3a5443f-87c9-49fc-aead-fed11313b475'), null);
check('receipt only', parseMedicalFitnessText('Fees paid INV-20251205-9911A2FF receipt'), '2025-12-05');
check('labelled YMD only', parseMedicalFitnessText('2025/12/05 التاريخ\nName in English AHMED ALI'), '2025-12-05');
// issue date must outvote a validity-end date
check(
  'issue beats validity end',
  parseMedicalFitnessText('2026/03/10 التاريخ\nValid until 2026/06/10\nFees paid INV-20260310-1AB2'),
  '2026-03-10',
);
// ISO dashes
check('ISO dashes', parseMedicalFitnessText('2026-01-02 التاريخ'), '2026-01-02');
// invalid calendar date must be rejected
check('2026-02-31 rejected', parseMedicalFitnessText('2026/02/31 التاريخ'), null);
check('2026-13-01 rejected', parseMedicalFitnessText('2026/13/01 التاريخ'), null);
// out-of-range years rejected
check('year 1999 rejected', parseMedicalFitnessText('1999/10/24 التاريخ'), null);
// DMY only on an unlabelled line → not trusted alone
check('bare DMY not trusted', parseMedicalFitnessText('Ref 24/10/2026 filing'), null);
// DMY on a labelled line is fine
check('labelled DMY', parseMedicalFitnessText('Date of issue 24/10/2026'), '2026-10-24');

if (failed > 0) { console.error(`\n${failed} CHECK(S) FAILED`); process.exit(1); }
console.log('\nALL CHECKS PASSED');
