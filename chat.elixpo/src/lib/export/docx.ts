/** Writes Markdown as a Word document: headings, lists, tables, links, quotes and code. */
import type { Nodes, RootContent, Table } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { writeZip } from "@/lib/zip";

const xml = (value: string) =>
  value
    // Word refuses a file with control characters or half of a surrogate pair.
    // biome-ignore lint/suspicious/noControlCharactersInRegex: they are removed
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, "")
    .replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, "")
    .replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

interface Marks {
  bold?: boolean;
  italic?: boolean;
  strike?: boolean;
  code?: boolean;
  link?: boolean;
}

function run(text: string, marks: Marks): string {
  const style = [
    marks.link ? '<w:rStyle w:val="Hyperlink"/>' : "",
    marks.code ? '<w:rStyle w:val="InlineCode"/>' : "",
    marks.bold ? "<w:b/>" : "",
    marks.italic ? "<w:i/>" : "",
    marks.strike ? "<w:strike/>" : "",
  ].join("");
  const lines = text.split("\n").map((line) => `<w:t xml:space="preserve">${xml(line)}</w:t>`);
  return `<w:r>${style && `<w:rPr>${style}</w:rPr>`}${lines.join("<w:br/>")}</w:r>`;
}

interface Place {
  style?: string;
  /** Numbering instance and depth, for list items. */
  list?: { id: number; level: number };
  indent?: number;
}

class Writer {
  links: string[] = [];
  /** One entry for each list: whether it is numbered and where it starts. */
  lists: { ordered: boolean; start: number }[] = [];

  inline(nodes: Nodes[], marks: Marks = {}): string {
    return nodes
      .map((node): string => {
        switch (node.type) {
          case "text":
            // A line break in the source is only a space.
            return run(node.value.replace(/\s*\n\s*/g, " "), marks);
          case "strong":
            return this.inline(node.children, { ...marks, bold: true });
          case "emphasis":
            return this.inline(node.children, { ...marks, italic: true });
          case "delete":
            return this.inline(node.children, { ...marks, strike: true });
          case "inlineCode":
            return run(node.value, { ...marks, code: true });
          case "break":
            return "<w:r><w:br/></w:r>";
          case "link":
            return this.link(node.url, this.inline(node.children, { ...marks, link: true }));
          case "image":
            return this.link(node.url, run(node.alt || "Image", { ...marks, link: true }));
          case "footnoteReference":
            return run(`[${node.identifier}]`, marks);
          case "html":
            return run(node.value, marks);
          default:
            return "children" in node ? this.inline(node.children as Nodes[], marks) : "";
        }
      })
      .join("");
  }

  link(url: string, content: string): string {
    if (!/^(https?:|mailto:)/i.test(url)) return content;
    this.links.push(url);
    return `<w:hyperlink r:id="link${this.links.length}">${content}</w:hyperlink>`;
  }

  paragraph(content: string, place: Place = {}): string {
    const style = place.style ?? (place.list ? "ListParagraph" : "");
    const properties = [
      style && `<w:pStyle w:val="${style}"/>`,
      place.list && `<w:numPr><w:ilvl w:val="${place.list.level}"/><w:numId w:val="${place.list.id}"/></w:numPr>`,
      place.indent && `<w:ind w:left="${place.indent}"/>`,
    ].filter(Boolean);
    return `<w:p>${properties.length ? `<w:pPr>${properties.join("")}</w:pPr>` : ""}${content}</w:p>`;
  }

  blocks(nodes: RootContent[], place: Place = {}, level = 0): string {
    return nodes
      .map((node): string => {
        switch (node.type) {
          case "heading":
            return this.paragraph(this.inline(node.children), { ...place, style: `Heading${node.depth}` });
          case "paragraph":
            return this.paragraph(this.inline(node.children), place);
          case "blockquote":
            return this.blocks(node.children, { ...place, style: "Quote" }, level);
          case "code":
            return this.paragraph(run(node.value, {}), { style: "CodeBlock", indent: place.indent });
          case "thematicBreak":
            return '<w:p><w:pPr><w:pBdr><w:bottom w:val="single" w:sz="6" w:space="1" w:color="BFC5C0"/></w:pBdr></w:pPr></w:p>';
          case "list": {
            this.lists.push({ ordered: Boolean(node.ordered), start: node.start ?? 1 });
            const id = this.lists.length;
            const depth = Math.min(level, 8);
            return node.children
              .map((item) => {
                const [first, ...rest] = item.children;
                const box = item.checked === null || item.checked === undefined ? "" : item.checked ? "☒ " : "☐ ";
                const opening = first?.type === "paragraph" ? this.inline(first.children) : "";
                const others = first?.type === "paragraph" ? rest : item.children;
                return (
                  this.paragraph((box && run(box, {})) + opening, { list: { id, level: depth } }) +
                  this.blocks(others, { style: "ListParagraph", indent: 720 * (depth + 1) }, level + 1)
                );
              })
              .join("");
          }
          case "table":
            return this.table(node);
          case "html":
            return this.paragraph(run(node.value, {}), place);
          case "footnoteDefinition":
            return this.paragraph(run(`[${node.identifier}] `, {})) + this.blocks(node.children, place, level);
          default:
            return "";
        }
      })
      .join("");
  }

  table(node: Table): string {
    const columns = Math.max(1, ...node.children.map((row) => row.children.length));
    const width = Math.floor(9360 / columns);
    const rows = node.children.map((row, index) => {
      const cells = Array.from({ length: columns }, (_, at) => {
        const cell = row.children[at];
        const align = node.align?.[at];
        const content = cell ? this.inline(cell.children, { bold: index === 0 }) : "";
        const shade = index === 0 ? '<w:shd w:val="clear" w:color="auto" w:fill="EFF1ED"/>' : "";
        return `<w:tc><w:tcPr><w:tcW w:w="${width}" w:type="dxa"/>${shade}</w:tcPr><w:p><w:pPr><w:spacing w:before="60" w:after="60"/>${align ? `<w:jc w:val="${align}"/>` : ""}</w:pPr>${content}</w:p></w:tc>`;
      });
      return `<w:tr>${index === 0 ? "<w:trPr><w:tblHeader/></w:trPr>" : ""}${cells.join("")}</w:tr>`;
    });
    const edge = (side: string) => `<w:${side} w:val="single" w:sz="4" w:space="0" w:color="BFC5C0"/>`;
    const edges = ["top", "left", "bottom", "right", "insideH", "insideV"].map(edge).join("");
    const grid = `<w:tblGrid>${`<w:gridCol w:w="${width}"/>`.repeat(columns)}</w:tblGrid>`;
    // Word joins two tables that touch, so an empty line follows.
    return `<w:tbl><w:tblPr><w:tblW w:w="${width * columns}" w:type="dxa"/><w:tblBorders>${edges}</w:tblBorders></w:tblPr>${grid}${rows.join("")}</w:tbl><w:p/>`;
  }
}

const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const PACKAGE = "http://schemas.openxmlformats.org/package/2006";

const heading = (level: number, size: number) =>
  `<w:style w:type="paragraph" w:styleId="Heading${level}"><w:name w:val="heading ${level}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="${level === 1 ? 360 : 280}" w:after="100"/><w:outlineLvl w:val="${level - 1}"/></w:pPr><w:rPr><w:b/><w:sz w:val="${size}"/></w:rPr></w:style>`;

const STYLES = `${HEAD}<w:styles ${W}><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="Calibri" w:eastAsia="Calibri"/><w:sz w:val="22"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="140" w:line="276" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>${[36, 30, 26, 24, 22, 22].map((size, index) => heading(index + 1, size)).join("")}<w:style w:type="paragraph" w:styleId="ListParagraph"><w:name w:val="List Paragraph"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:after="60"/></w:pPr></w:style><w:style w:type="paragraph" w:styleId="Quote"><w:name w:val="Quote"/><w:basedOn w:val="Normal"/><w:pPr><w:pBdr><w:left w:val="single" w:sz="18" w:space="12" w:color="BFC5C0"/></w:pBdr><w:ind w:left="360"/></w:pPr><w:rPr><w:i/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="CodeBlock"><w:name w:val="Code Block"/><w:basedOn w:val="Normal"/><w:pPr><w:shd w:val="clear" w:color="auto" w:fill="EFF1ED"/><w:spacing w:line="240" w:lineRule="auto"/></w:pPr><w:rPr><w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:cs="Consolas"/><w:sz w:val="19"/></w:rPr></w:style><w:style w:type="character" w:styleId="InlineCode"><w:name w:val="Inline Code"/><w:rPr><w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:cs="Consolas"/><w:sz w:val="20"/></w:rPr></w:style><w:style w:type="character" w:styleId="Hyperlink"><w:name w:val="Hyperlink"/><w:rPr><w:color w:val="3A65C7"/><w:u w:val="single"/></w:rPr></w:style></w:styles>`;

function numbering(lists: Writer["lists"]): string {
  const levels = (ordered: boolean) =>
    Array.from({ length: 9 }, (_, level) => {
      const format = ordered ? ["decimal", "lowerLetter", "lowerRoman"][level % 3] : "bullet";
      const text = ordered ? `%${level + 1}.` : ["•", "◦", "▪"][level % 3];
      return `<w:lvl w:ilvl="${level}"><w:start w:val="1"/><w:numFmt w:val="${format}"/><w:lvlText w:val="${text}"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="${720 * (level + 1)}" w:hanging="360"/></w:pPr></w:lvl>`;
    }).join("");
  const kinds = [false, true].map(
    (ordered, id) =>
      `<w:abstractNum w:abstractNumId="${id}"><w:multiLevelType w:val="hybridMultilevel"/>${levels(ordered)}</w:abstractNum>`,
  );
  // Each list is its own instance, so that numbering starts again.
  const instances = lists.map(({ ordered, start }, index) => {
    const restart = ordered
      ? Array.from(
          { length: 9 },
          (_, level) =>
            `<w:lvlOverride w:ilvl="${level}"><w:startOverride w:val="${Math.max(0, start)}"/></w:lvlOverride>`,
        ).join("")
      : "";
    return `<w:num w:numId="${index + 1}"><w:abstractNumId w:val="${ordered ? 1 : 0}"/>${restart}</w:num>`;
  });
  return `${HEAD}<w:numbering ${W}>${kinds.join("")}${instances.join("")}</w:numbering>`;
}

export function markdownToDocx(markdown: string, title: string): Uint8Array<ArrayBuffer> {
  const tree = unified().use(remarkParse).use(remarkGfm).parse(markdown);
  const writer = new Writer();
  const body = writer.blocks(tree.children);
  const relation = (id: string, type: string, target: string, extra = "") =>
    `<Relationship Id="${id}" Type="${type}" Target="${target}"${extra}/>`;
  const relations = (list: string[]) =>
    `${HEAD}<Relationships xmlns="${PACKAGE}/relationships">${list.join("")}</Relationships>`;
  const part = (name: string, type: string) =>
    `<Override PartName="${name}" ContentType="application/vnd.openxmlformats-${type}+xml"/>`;
  const word = "officedocument.wordprocessingml";
  return writeZip([
    {
      path: "[Content_Types].xml",
      data: `${HEAD}<Types xmlns="${PACKAGE}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${part("/word/document.xml", `${word}.document.main`)}${part("/word/styles.xml", `${word}.styles`)}${part("/word/numbering.xml", `${word}.numbering`)}${part("/docProps/core.xml", "package.core-properties")}</Types>`,
    },
    {
      path: "_rels/.rels",
      data: relations([
        relation("r1", `${REL}/officeDocument`, "word/document.xml"),
        relation("r2", `${PACKAGE}/relationships/metadata/core-properties`, "docProps/core.xml"),
      ]),
    },
    {
      path: "docProps/core.xml",
      data: `${HEAD}<cp:coreProperties xmlns:cp="${PACKAGE}/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${xml(title)}</dc:title></cp:coreProperties>`,
    },
    {
      path: "word/document.xml",
      data: `${HEAD}<w:document ${W} xmlns:r="${REL}"><w:body>${body || "<w:p/>"}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr></w:body></w:document>`,
    },
    {
      path: "word/_rels/document.xml.rels",
      data: relations([
        relation("styles", `${REL}/styles`, "styles.xml"),
        relation("numbering", `${REL}/numbering`, "numbering.xml"),
        ...writer.links.map((url, index) =>
          relation(`link${index + 1}`, `${REL}/hyperlink`, xml(url), ' TargetMode="External"'),
        ),
      ]),
    },
    { path: "word/styles.xml", data: STYLES },
    { path: "word/numbering.xml", data: numbering(writer.lists) },
  ]);
}
