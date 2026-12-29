// Headless unit test of the pure Emirates-ID helpers (dev only).
// The full PDF pipeline needs pdf.js's browser worker — covered by the
// agent-browser run against the dev server.
import { normaliseEmiratesId } from '../src/lib/files/doc-extract';

let fails = 0;
const check = (label: string, got: unknown, want: unknown): void => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) fails++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}: got ${JSON.stringify(got)}${ok ? '' : ` want ${JSON.stringify(want)}`}`);
};

check('EID dashed', normaliseEmiratesId('784-1990-1234567-1'), '784-1990-1234567-1');
check('EID plain digits', normaliseEmiratesId('784199012345671'), '784-1990-1234567-1');
check('EID spaces', normaliseEmiratesId('784 1990 1234567 1'), '784-1990-1234567-1');
check('EID rejects non-784', normaliseEmiratesId('123-1990-1234567-1'), null);
check('EID rejects short', normaliseEmiratesId('784-1990-1234567'), null);
check('EID rejects junk', normaliseEmiratesId('ID CARD'), null);

console.log(fails === 0 ? 'ALL PASS' : `${fails} FAILURES`);
process.exit(fails === 0 ? 0 : 1);
