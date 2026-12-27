/** Makes the documents the tests attach, so no binary files are kept in the repository. */
import { crc32, deflateRawSync } from "node:zlib";

const escapeXml = (value) => String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");

/** A zip of text files. `lie` changes the unpacked size it claims for an entry. */
export function zip(files, lie = {}) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const body = Buffer.from(content);
    const packed = deflateRawSync(body);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(8, 8);
    head.writeUInt32LE(crc32(body), 14);
    head.writeUInt32LE(packed.length, 18);
    head.writeUInt32LE(lie[name] ?? body.length, 22);
    head.writeUInt16LE(Buffer.byteLength(name), 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    head.copy(entry, 6, 4, 30);
    entry.writeUInt32LE(offset, 42);
    locals.push(head, Buffer.from(name), packed);
    central.push(entry, Buffer.from(name));
    offset += head.length + Buffer.byteLength(name) + packed.length;
  }
  const list = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(list.length, 12);
  end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...locals, list, end]));
}

const rels = (items) =>
  `<?xml version="1.0"?><Relationships>${items
    .map(([id, target, type = "x"]) => `<Relationship Id="${id}" Type="http://x/${type}" Target="${target}"/>`)
    .join("")}</Relationships>`;

/** Each page is a list of paragraphs. A paragraph that is an array is a table. */
export function docx(pages) {
  const run = (text) => `<w:r><w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r>`;
  const block = (item, start) => {
    const mark = start ? "<w:r><w:lastRenderedPageBreak/></w:r>" : "";
    if (Array.isArray(item)) {
      const rows = item.map((row) => `<w:tr>${row.map((c) => `<w:tc><w:p>${run(c)}</w:p></w:tc>`).join("")}</w:tr>`);
      return `<w:tbl>${rows.join("")}</w:tbl>`;
    }
    const heading = item.startsWith("# ");
    const style = heading ? '<w:pPr><w:pStyle w:val="Heading1"/></w:pPr>' : "";
    return `<w:p>${style}${mark}${run(heading ? item.slice(2) : item)}</w:p>`;
  };
  const body = pages.map((page, p) => page.map((item, i) => block(item, p > 0 && i === 0)).join("")).join("");
  return zip({ "word/document.xml": `<?xml version="1.0"?><w:document><w:body>${body}</w:body></w:document>` });
}

/** `sheets` maps a name to rows. A Date becomes a cell with a date style. */
export function xlsx(sheets) {
  const strings = [];
  const files = {};
  const column = (i) => (i < 26 ? String.fromCharCode(65 + i) : `A${String.fromCharCode(39 + i)}`);
  Object.values(sheets).forEach((rows, s) => {
    const cells = (row, r) =>
      row
        .map((value, c) => {
          const at = `r="${column(c)}${r + 1}"`;
          if (value === null) return "";
          if (value instanceof Date) return `<c ${at} s="1"><v>${value.getTime() / 86_400_000 + 25_569}</v></c>`;
          if (typeof value === "number") return `<c ${at}><v>${value}</v></c>`;
          strings.push(value);
          return `<c ${at} t="s"><v>${strings.length - 1}</v></c>`;
        })
        .join("");
    const data = rows.map((row, r) => `<row r="${r + 1}">${cells(row, r)}</row>`).join("");
    files[`xl/worksheets/sheet${s + 1}.xml`] = `<worksheet><sheetData>${data}</sheetData></worksheet>`;
  });
  const names = Object.keys(sheets);
  files["xl/workbook.xml"] =
    `<workbook><sheets>${names.map((n, i) => `<sheet name="${escapeXml(n)}" sheetId="${i + 1}" r:id="r${i + 1}"/>`).join("")}</sheets></workbook>`;
  files["xl/_rels/workbook.xml.rels"] = rels(names.map((_, i) => [`r${i + 1}`, `worksheets/sheet${i + 1}.xml`]));
  files["xl/sharedStrings.xml"] = `<sst>${strings.map((s) => `<si><t>${escapeXml(s)}</t></si>`).join("")}</sst>`;
  files["xl/styles.xml"] = '<styleSheet><cellXfs><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs></styleSheet>';
  return zip(files);
}

export function pptx(slides) {
  const files = {};
  const shape = (text) => `<p:sp><p:txBody><a:p><a:r><a:t>${escapeXml(text)}</a:t></a:r></a:p></p:txBody></p:sp>`;
  // The files are numbered backwards: the order comes from presentation.xml, not from their names.
  const file = (i) => `slide${slides.length - i}.xml`;
  slides.forEach(({ text, notes }, i) => {
    files[`ppt/slides/${file(i)}`] = `<p:sld>${text.map(shape).join("")}</p:sld>`;
    if (!notes) return;
    files[`ppt/slides/_rels/${file(i)}.rels`] = rels([["r1", `../notesSlides/notes${i}.xml`, "notesSlide"]]);
    files[`ppt/notesSlides/notes${i}.xml`] =
      `<p:notes><p:sp><p:nvSpPr><p:ph type="sldNum"/></p:nvSpPr><a:p><a:t>99</a:t></a:p></p:sp><p:sp><p:nvSpPr><p:ph type="body"/></p:nvSpPr><a:p><a:t>${escapeXml(notes)}</a:t></a:p></p:sp></p:notes>`;
  });
  files["ppt/presentation.xml"] =
    `<p:presentation><p:sldIdLst>${slides.map((_, i) => `<p:sldId id="${i}" r:id="r${i}"/>`).join("")}</p:sldIdLst></p:presentation>`;
  files["ppt/_rels/presentation.xml.rels"] = rels(slides.map((_, i) => [`r${i}`, `slides/${file(i)}`]));
  return zip(files);
}

/** A PDF with one list of lines per page. An empty list draws a shape and no text, as a scan would. */
export function pdf(pages) {
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>", "", "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"];
  const kids = [];
  for (const lines of pages) {
    const shown = lines.map((line) => `(${line.replace(/[\\()]/g, "\\$&")}) Tj T*`).join("\n");
    const stream = lines.length ? `BT /F1 13 Tf 60 720 Td 20 TL\n${shown}\nET` : "0.2 g 80 300 400 240 re f";
    objects.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${objects.length} 0 R >>`,
    );
    kids.push(`${objects.length} 0 R`);
  }
  objects[1] = `<< /Type /Pages /Kids [${kids.join(" ")}] /Count ${pages.length} >>`;
  let out = "%PDF-1.4\n";
  const offsets = objects.map((body, i) => {
    const at = out.length;
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
    return at;
  });
  const start = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const at of offsets) out += `${String(at).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF`;
  return new Uint8Array(Buffer.from(out, "latin1"));
}

const TOPICS = ["cooling water", "staff training", "pump maintenance", "fire doors", "visitor access", "waste storage"];
/** A long handbook with one fact that is only on `page`. */
export const handbook = (pages, page, fact) =>
  Array.from({ length: pages }, (_, i) => [
    `Section ${i + 1}: ${TOPICS[i % TOPICS.length]}`,
    ...Array.from(
      { length: 9 },
      (_, n) => `Rule ${i + 1}.${n + 1} covers ${TOPICS[(i + n) % TOPICS.length]} and is reviewed every year.`,
    ),
    ...(i + 1 === page ? [fact] : []),
  ]);
