// Sanity check for the ICP paste parser nationality fix + total formula.
import { parseIcpPasteText, cleanIcpNationality, icpTotal } from '../src/lib/icp';

const cases: { input: string; wantNat: string | null; wantStatus: string | null }[] = [
  { input: 'Visa Holder - Employment  30/01/2027  BURUNDI  USED', wantNat: 'BURUNDI', wantStatus: 'USED' },
  { input: 'Visa Holder - Employment  30/01/2027  BURUNDI NEARLY', wantNat: 'BURUNDI', wantStatus: null },
  { input: 'Visa Holder - Employment  30/01/2027  BURUNDI NEARLY EXPIRED', wantNat: 'BURUNDI', wantStatus: 'NEARLY EXPIRED' },
  { input: 'Visa Holder - Employment  30/01/2027  BURUNDI NEARLY EXPIRED USED', wantNat: 'BURUNDI', wantStatus: 'USED' },
  { input: 'Visa Holder - Employment  30/01/2027  SRI LANKA  ACTIVE', wantNat: 'SRI LANKA', wantStatus: 'ACTIVE' },
  { input: 'Visa Holder - Employment  30/01/2027  SOUTH AFRICA', wantNat: 'SOUTH AFRICA', wantStatus: null },
  { input: 'Visa Holder - Employment  30/01/2027  UNITED KINGDOM  VALID', wantNat: 'UNITED KINGDOM', wantStatus: 'VALID' },
  { input: 'Visa Holder - Employment  30/01/2027  WAKANDA', wantNat: 'WAKANDA', wantStatus: null },
  { input: 'Visa Holder - Employment  30/01/2027  INDIA 30/01/2027', wantNat: 'INDIA', wantStatus: null },
];

let failures = 0;
cases.forEach((c, i) => {
  const text = `TEST WORKER ${i}\nUnified Number: 90000${i}\n${c.input}`;
  const rows = parseIcpPasteText(text);
  const row = rows[0];
  const ok = row && row.nationality === c.wantNat && row.icp_status === c.wantStatus;
  if (!ok) {
    failures += 1;
    console.log(`FAIL case ${i}: "${c.input}" -> nat=${row?.nationality} status=${row?.icp_status} (want ${c.wantNat} / ${c.wantStatus})`);
  } else {
    console.log(`ok   case ${i}: nat=${row.nationality} status=${row.icp_status}`);
  }
});

// cleanIcpNationality on stored values
const cleanCases: [string | null, string | null][] = [
  ['BURUNDI NEARLY', 'BURUNDI'],
  ['BURUNDI NEARLY EXPIRED', 'BURUNDI'],
  ['burundi nearly', 'burundi'],
  ['SRI LANKA', 'SRI LANKA'],
  ['SRI LANKA USED ACTIVE', 'SRI LANKA'],
  [null, null],
  ['  ', null],
];
cleanCases.forEach(([v, want], i) => {
  const got = cleanIcpNationality(v);
  if (got !== want) { failures += 1; console.log(`FAIL clean ${i}: ${JSON.stringify(v)} -> ${JSON.stringify(got)} (want ${JSON.stringify(want)})`); }
  else console.log(`ok   clean ${i}: ${JSON.stringify(v)} -> ${JSON.stringify(got)}`);
});

// icpTotal formula
const totalCases: [Parameters<typeof icpTotal>[0], number | null][] = [
  [{ iloe: 120, whi: 45, icp_fee: 150, fines: 15 }, 330],
  [{ iloe: 120, whi: 45, icp_fee: 150, fines: null }, 315],
  [{ iloe: null, whi: null, icp_fee: null, fines: null }, null],
  [{ iloe: null, whi: 30, icp_fee: null, fines: 50 }, 80],
  [{ iloe: 0, whi: 0, icp_fee: 0, fines: 0 }, 0],
];
totalCases.forEach(([v, want], i) => {
  const got = icpTotal(v);
  if (got !== want) { failures += 1; console.log(`FAIL total ${i}: got ${got} want ${want}`); }
  else console.log(`ok   total ${i}: ${got}`);
});

console.log(failures === 0 ? 'ALL PASS' : `${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
