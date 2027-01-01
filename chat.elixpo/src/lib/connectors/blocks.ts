/** Markdown to and from LixBlogs' blocks. Follows packages/lixblogs-cli/src/content/markdown.js in blogs.elixpo. */

interface Inline {
  type: string;
  text?: string;
  href?: string;
  styles?: Record<string, boolean>;
  content?: Inline[];
}
interface Block {
  type: string;
  props?: Record<string, any>;
  content?: Inline[] | string;
  children?: Block[];
}

const plain = (text: string): Inline => ({ type: "text", text, styles: {} });

function inline(source: string): Inline[] {
  const out: Inline[] = [];
  const pattern = /\*\*([^*]+)\*\*|\*([^*]+)\*|`([^`]+)`|\[([^\]]+)\]\((https:\/\/[^)\s]+)\)/g;
  let end = 0;
  for (const match of source.matchAll(pattern)) {
    if (match.index > end) out.push(plain(source.slice(end, match.index)));
    const [, bold, italic, code, label, href] = match;
    if (bold) out.push({ type: "text", text: bold, styles: { bold: true } });
    else if (italic) out.push({ type: "text", text: italic, styles: { italic: true } });
    else if (code) out.push({ type: "text", text: code, styles: { code: true } });
    else out.push({ type: "link", href, content: [plain(label)] });
    end = match.index + match[0].length;
  }
  if (end < source.length) out.push(plain(source.slice(end)));
  return out;
}

/** Lines that are a block by themselves. The first pattern that fits wins. */
const LINES: [RegExp, (match: RegExpExecArray) => Block][] = [
  [
    /^(#{1,6})\s+(.+)/,
    ([, marks, text]) => ({
      type: "heading",
      props: { level: String(Math.min(3, marks.length)) },
      content: inline(text),
    }),
  ],
  [
    /^[-*]\s+\[([ xX])\]\s*(.*)$/,
    ([, mark, text]) => ({ type: "checkListItem", props: { checked: mark !== " " }, content: inline(text) }),
  ],
  [/^([-*_])\1{2,}$/, () => ({ type: "divider" })],
  [/^[-*+]\s+(.+)/, ([, text]) => ({ type: "bulletListItem", content: inline(text) })],
  [/^\d+[.)]\s+(.+)/, ([, text]) => ({ type: "numberedListItem", content: inline(text) })],
  [/^>\s?(.*)/, ([, text]) => ({ type: "quote", content: inline(text) })],
  [/^!\[([^\]]*)\]\((https:\/\/[^)\s]+)\)$/, ([, caption, url]) => ({ type: "image", props: { url, caption } })],
];

function lineBlock(line: string): Block | null {
  for (const [pattern, make] of LINES) {
    const match = pattern.exec(line);
    if (match) return make(match);
  }
  return null;
}

export function markdownToBlocks(markdown: string): Block[] {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const blocks: Block[] = [];
  let paragraph: string[] = [];
  const flush = () => {
    if (paragraph.length) blocks.push({ type: "paragraph", content: inline(paragraph.join(" ")) });
    paragraph = [];
  };
  const add = (block: Block) => {
    flush();
    blocks.push(block);
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) {
      flush();
      continue;
    }
    const fence = /^```([\w+-]*)/.exec(line);
    if (fence) {
      const code: string[] = [];
      while (++i < lines.length && !lines[i].trim().startsWith("```")) code.push(lines[i]);
      const language = fence[1].toLowerCase();
      add(
        language === "mermaid"
          ? { type: "mermaidBlock", props: { diagram: code.join("\n") } }
          : { type: "codeBlock", props: { language }, content: [plain(code.join("\n"))] },
      );
      continue;
    }
    if (line.startsWith("|") && /^\|?[\s:|-]+\|[\s:|-]*$/.test(lines[i + 1]?.trim() ?? "")) {
      // Tables have no counterpart in the blog API's Markdown, so they are kept as they were typed.
      const rows: string[] = [];
      for (; lines[i]?.trim().startsWith("|"); i++) rows.push(lines[i].trim());
      i--;
      add({ type: "codeBlock", props: { language: "" }, content: [plain(rows.join("\n"))] });
      continue;
    }
    const block = lineBlock(line);
    if (block) add(block);
    else paragraph.push(line);
  }
  flush();
  return blocks;
}

function inlineText(content: Block["content"], marks = true): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((item) => {
      if (item.type === "link") return marks ? `[${inlineText(item.content)}](${item.href})` : inlineText(item.content);
      let text = item.text ?? "";
      if (!marks) return text;
      if (item.styles?.code) text = `\`${text}\``;
      if (item.styles?.italic) text = `*${text}*`;
      if (item.styles?.bold) text = `**${text}**`;
      return text;
    })
    .join("");
}

const WRITERS: Record<string, (text: string, block: Block) => string> = {
  paragraph: (text) => text,
  heading: (text, b) => `${"#".repeat(Number(b.props?.level) || 1)} ${text}`,
  checkListItem: (text, b) => `- [${b.props?.checked ? "x" : " "}] ${text}`,
  bulletListItem: (text) => `- ${text}`,
  numberedListItem: (text) => `1. ${text}`,
  quote: (text) => `> ${text}`,
  codeBlock: (_, b) => `\`\`\`${b.props?.language ?? ""}\n${inlineText(b.content, false)}\n\`\`\``,
  mermaidBlock: (_, b) => `\`\`\`mermaid\n${b.props?.diagram ?? ""}\n\`\`\``,
  image: (_, b) => `![${b.props?.caption ?? ""}](${b.props?.url ?? ""})`,
  divider: () => "---",
};

export const blocksToMarkdown = (blocks: Block[]): string =>
  blocks
    .flatMap((block) => {
      const write = WRITERS[block.type];
      const text = inlineText(block.content);
      const own = write ? write(text, block) : `[${block.type}] ${text}`.trim();
      return block.children?.length ? [own, blocksToMarkdown(block.children)] : [own];
    })
    .join("\n\n");

/** Kinds of content that would be lost if the post were rewritten from Markdown. */
export const foreignBlocks = (blocks: Block[]): string[] => [
  ...new Set(
    blocks.flatMap((block) => [
      ...(WRITERS[block.type] ? [] : [block.type]),
      ...(block.children?.length ? ["nested blocks"] : []),
    ]),
  ),
];
