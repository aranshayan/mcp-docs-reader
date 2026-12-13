import ExcelJS from "exceljs";
import JSZip from "jszip";

/** Builds a valid minimal PDF with optional image-only or mixed pages. Image indices are zero-based. */
export function makePdf(lines: string[], imagePages: number[] = [], oversizedImagePages: number[] = []): Buffer {
  const objs: string[] = [];
  const n = lines.length;
  objs.push("<< /Type /Catalog /Pages 2 0 R >>");
  objs.push(`<< /Type /Pages /Kids [${lines.map((_, i) => `${4 + i * 2} 0 R`).join(" ")}] /Count ${n} >>`);
  objs.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  const imageId = 4 + n * 2;
  const oversizedImageId = imageId + Number(imagePages.length > 0);
  lines.forEach((line, i) => {
    const hasImage = imagePages.includes(i);
    const hasOversizedImage = oversizedImagePages.includes(i);
    const image = (hasImage ? "q 128 0 0 128 72 530 cm /Im0 Do Q " : "")
      + (hasOversizedImage ? "q 128 0 0 128 250 530 cm /Im1 Do Q " : "");
    const text = line ? `BT /F1 18 Tf 24 TL 72 700 Td ${line.split("\n").map(
      (part) => `(${part.replace(/[()\\]/g, "\\$&")}) Tj`,
    ).join(" T* ")} ET` : "";
    const stream = image + text;
    const refs = (hasImage ? ` /Im0 ${imageId} 0 R` : "") + (hasOversizedImage ? ` /Im1 ${oversizedImageId} 0 R` : "");
    const resources = refs ? ` /XObject <<${refs} >>` : "";
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >>${resources} >> /Contents ${5 + i * 2} 0 R >>`);
    objs.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  });
  if (imagePages.length) {
    const pixels = "ff0000ff0000ffff".repeat(8) + ">";
    objs.push(`<< /Type /XObject /Subtype /Image /Width 8 /Height 8 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /ASCIIHexDecode /Length ${pixels.length} >>\nstream\n${pixels}\nendstream`);
  }
  if (oversizedImagePages.length) {
    // A valid, compressed, 1-bit 8,128 x 4,000 source. Keep the encoded fixture small.
    const pixels = "81ff".repeat(31_750) + "80>";
    objs.push(`<< /Type /XObject /Subtype /Image /Width 8128 /Height 4000 /ColorSpace /DeviceGray /BitsPerComponent 1 /Filter [/ASCIIHexDecode /RunLengthDecode] /Length ${pixels.length} >>\nstream\n${pixels}\nendstream`);
  }
  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(pdf.length);
    pdf += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, "latin1");
}

export async function makeDocx(): Promise<Buffer> {
  const zip = new JSZip();
  zip.file("[Content_Types].xml", `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`);
  zip.file("_rels/.rels", `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`);
  zip.file("word/document.xml", `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Quarterly Report</w:t></w:r></w:p>
<w:p><w:r><w:t>Revenue grew </w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t>12%</w:t></w:r><w:r><w:t> this quarter.</w:t></w:r></w:p>
</w:body></w:document>`);
  return zip.generateAsync({ type: "nodebuffer" });
}

export async function makeXlsx(): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const a = wb.addWorksheet("Sales");
  a.addRow(["Region", "Units", "Total"]);
  a.addRow(["North", 10, { formula: "B2*2", result: 20 }]);
  a.addRow(["South", 5, { formula: "B3*2", result: 10 }]);
  a.addRow(["East", 7, new Date("2026-01-02T00:00:00Z")]);
  wb.addWorksheet("Notes").addRow(["Only", "a note"]);
  return Buffer.from(await wb.xlsx.writeBuffer());
}
