// Generate a minimal PDF (with a text layer) containing NO valid date — used
// to verify the Medical Fitness reader's rejection path end-to-end.
import { writeFileSync } from 'node:fs';

export {};

const text = 'Medical fitness test certificate with no date printed on it';
const stream = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;

const objects = [
  '<< /Type /Catalog /Pages 2 0 R >>',
  '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
  '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
  `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
  '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
];

let pdf = '%PDF-1.4\n';
const offsets: number[] = [];
objects.forEach((body, i) => {
  offsets.push(pdf.length);
  pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
});
const xrefStart = pdf.length;
pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
offsets.forEach((off) => { pdf += `${String(off).padStart(10, '0')} 00000 n \n`; });
pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;

writeFileSync('/tmp/no-date-certificate.pdf', pdf, 'utf-8');
console.log('written /tmp/no-date-certificate.pdf', pdf.length, 'bytes');
