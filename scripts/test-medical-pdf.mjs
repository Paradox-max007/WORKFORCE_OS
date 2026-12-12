// Test: extract the text layer of the uploaded medical fitness PDF exactly
// the way the app does (pdf.js text content → lines) to ground the parser.
import * as fs from 'node:fs';

async function main() {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const data = new Uint8Array(fs.readFileSync('/home/z/my-project/upload/MOUSSA DJIBO MEDICAL.pdf'));
  const pdf = await pdfjs.getDocument({ data }).promise;
  console.log('numPages:', pdf.numPages);
  for (let p = 1; p <= pdf.numPages; p++) {
    const page = await pdf.getPage(p);
    const tc = await page.getTextContent();
    const lines = [];
    let line = '';
    for (const item of tc.items) {
      if (typeof item.str !== 'string') continue;
      line += item.str;
      if (item.hasEOL) {
        if (line.trim()) lines.push(line.trim());
        line = '';
      }
    }
    if (line.trim()) lines.push(line.trim());
    console.log(`--- PAGE ${p} (${lines.length} lines) ---`);
    lines.forEach((l, i) => console.log(String(i).padStart(2), JSON.stringify(l)));
  }
}

main().catch((e) => { console.error('FAILED', e); process.exit(1); });
