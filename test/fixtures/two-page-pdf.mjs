// The red page has unembedded Chinese text above a form field. The oversized blue
// page exercises scaling. Keep this fixture independent of desktop PDF writers.
export function twoPagePdf() {
  const stream = (content, dictionary = "") =>
    `<< ${dictionary} /Length ${content.length} >>\nstream\n${content}\nendstream`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [10 0 R] >> >>",
    "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Resources << /Font << /F 7 0 R >> >> /Contents 5 0 R /Annots [10 0 R] >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 3200 1600] /Resources << >> /Contents 6 0 R >>",
    // "中文" in UTF-16BE. The document deliberately supplies no font file.
    stream("1 0 0 rg 0 0 100 100 re f 0 g BT /F 18 Tf 10 70 Td <4E2D6587> Tj ET"),
    stream("0 0 1 rg 0 0 3200 1600 re f"),
    "<< /Type /Font /Subtype /Type0 /BaseFont /Heiti /Encoding /UniGB-UTF16-H /DescendantFonts [8 0 R] >>",
    "<< /Type /Font /Subtype /CIDFontType0 /BaseFont /Heiti /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 5 >> /FontDescriptor 9 0 R >>",
    "<< /Type /FontDescriptor /FontName /Heiti /Flags 4 /FontBBox [-200 -200 1200 1200] /Ascent 1000 /Descent -200 /ItalicAngle 0 /StemV 80 >>",
    "<< /Type /Annot /Subtype /Widget /FT /Tx /T (name) /V (PDF) /F 4 /Rect [10 10 80 35] /AP << /N 11 0 R >> >>",
    stream(
      "0 g BT /H 14 Tf 0 5 Td (PDF) Tj ET",
      "/Type /XObject /Subtype /Form /BBox [0 0 70 25] /Resources << /Font << /H 12 0 R >> >>"
    ),
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"
  ];
  let pdf = "%PDF-1.4\n";
  let table = "0000000000 65535 f \n";
  for (const [index, object] of objects.entries()) {
    table += `${String(pdf.length).padStart(10, "0")} 00000 n \n`;
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const count = objects.length + 1;
  return Buffer.from(
    `${pdf}xref\n0 ${count}\n${table}trailer\n<< /Size ${count} /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF\n`
  );
}
