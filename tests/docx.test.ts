import { expect, test } from "vitest";
import { markdownToDocx } from "@/lib/export/docx";
import { readZip } from "@/lib/zip";

const parts = async (markdown: string, title = "Title") => {
  const bytes = markdownToDocx(markdown, title);
  const files = await readZip(bytes, { files: 20, fileBytes: 1_000_000, totalBytes: 5_000_000 });
  const text = (name: string) => new TextDecoder().decode(files.find((file) => file.path === name)?.data);
  return { names: files.map((file) => file.path), text };
};

test("a document becomes a Word file with headings, lists, tables and links", async () => {
  const { names, text } = await parts(
    "# Plan\n\nSome **bold** and *slanted* and `code`.\n\n- one\n  - inner\n\n1. first\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n[site](https://example.com/?a=1&b=2)\n\n```js\nlet x = 1;\n```",
  );
  expect(names).toEqual(expect.arrayContaining(["[Content_Types].xml", "_rels/.rels", "word/document.xml"]));
  const document = text("word/document.xml");
  for (const piece of ["Heading1", "<w:b/>", "<w:i/>", "<w:numPr>", "<w:tbl>", "<w:hyperlink", "let x = 1;"]) {
    expect(document, piece).toContain(piece);
  }
  expect(text("word/_rels/document.xml.rels")).toContain("https://example.com/?a=1&#38;b=2");
});

test("text cannot break the file, and unsafe links stay text", async () => {
  const { text } = await parts('5 < 6 & "7" ]]> \u0001\u000b\n\n[x](javascript:alert(1))\n\n<b>raw</b>', "A & <B>");
  const all = text("word/document.xml") + text("word/_rels/document.xml.rels");
  expect(all).toContain("5 &#60; 6 &#38; ");
  for (const control of ["\u0001", "\u000b"]) expect(all.includes(control)).toBe(false);
  expect(all).not.toContain("javascript:");
  expect(all).not.toContain("<b>");
});
