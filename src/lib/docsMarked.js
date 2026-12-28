import { Marked } from 'marked';
import { headingPlainText, slugifyHeading, uniqueHeadingId } from './extractHeadings.js';

// Renders a docs page and collects its "On this page" entries in the same
// pass, so every entry links to an id that exists in the HTML. Lines inside
// fenced code are code tokens to marked, so they never reach the heading renderer.
export function renderDocsMarkdown(md) {
  const headings = [];
  const usedIds = new Set();

  const marked = new Marked({
    breaks: true,
    renderer: {
      heading({ tokens, depth }) {
        const inner = this.parser.parseInline(tokens);
        const text = headingPlainText(inner);
        const id = uniqueHeadingId(slugifyHeading(text), usedIds);
        if (depth === 2 || depth === 3) headings.push({ level: depth, text, id });
        return `<h${depth} id="${id}">${inner}</h${depth}>\n`;
      },
    },
  });

  return { html: marked.parse(md), headings };
}
