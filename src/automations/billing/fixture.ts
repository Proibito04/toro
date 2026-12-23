/** First line of the synthetic bill. No real provider prints it. */
export const FIXTURE_HEADER = "Toro fixture bill v1";

/** A one-page PDF with one line of text per entry (printable ASCII only). */
export function textPdf(lines: string[]): Buffer {
  const text = lines.map((line) => `(${line.replace(/[\\()]/g, "\\$&")}) Tj T*`).join("\n");
  const content = `BT\n/F1 12 Tf\n16 TL\n72 770 Td\n${text}\nET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = objects.map((body, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
    return offset;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  pdf += offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("");
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, "latin1");
}

/** The synthetic bill used by previews and tests: EUR 83.41 for account DEMO-001. */
export function fixturePdf(): Buffer {
  return textPdf([
    FIXTURE_HEADER,
    "Document: invoice",
    "Account: DEMO-001",
    "Number: FX-2026-0042",
    "Period: 2026-11",
    "Due: 2027-01-15",
    "Total: EUR 83.41",
  ]);
}
