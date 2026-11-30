/**
 * A tiny, valid, uncompressed PDF with selectable text. Enough for extraction tests without
 * checking a binary fixture into the repository. ASCII only, one content stream per page.
 */
export function pdfFixture(text = "VicBot attachment fixture", pages = 1, padding = 0): Uint8Array {
  const enc = new TextEncoder();
  const escape = (s: string) => s.replace(/[\\()]/g, (c) => `\\${c}`);
  const pageIds = Array.from({ length: pages }, (_, i) => 3 + i * 2);
  const fontId = 3 + pages * 2;
  const objs: string[] = [];
  objs[1] = "<< /Type /Catalog /Pages 2 0 R >>";
  objs[2] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pages} >>`;
  for (let i = 0; i < pages; i++) {
    const pageId = pageIds[i]!;
    const content = `BT /F1 24 Tf 72 700 Td (${escape(text)} page ${i + 1}) Tj ET`;
    objs[pageId] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${pageId + 1} 0 R >>`;
    objs[pageId + 1] = `<< /Length ${content.length} >>\nstream\n${content}\nendstream`;
  }
  objs[fontId] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>";
  let body = "%PDF-1.4\n";
  if (padding > 0) {
    // Legal comments before the first object; lets a test build a large PDF with little text.
    const line = `%${"p".repeat(1023)}\n`;
    body += line.repeat(Math.ceil(padding / line.length));
  }
  const offsets: number[] = [];
  for (let i = 1; i < objs.length; i++) {
    offsets[i] = enc.encode(body).length;
    body += `${i} 0 obj\n${objs[i]}\nendobj\n`;
  }
  const startxref = enc.encode(body).length;
  body += `xref\n0 ${objs.length}\n0000000000 65535 f \n`;
  for (let i = 1; i < objs.length; i++) body += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  body += `trailer\n<< /Size ${objs.length} /Root 1 0 R >>\nstartxref\n${startxref}\n%%EOF\n`;
  return enc.encode(body);
}
