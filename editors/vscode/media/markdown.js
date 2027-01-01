// The Markdown renderer for chat replies. The agent's text is untrusted, so
// everything is HTML-escaped before any tag is added, and only web and mail
// links become clickable. It covers what models write: headings, paragraphs,
// emphasis, code, fenced blocks, lists (nested, numbered, tasks), block
// quotes, tables with alignment, and rules.
(function (root) {
  "use strict";

  function escapeHtml(text) {
    return text
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  /** A link target that may open: web pages and mail only. */
  function safeHref(url) {
    return /^(https?:\/\/|mailto:)/i.test(url) ? url : null;
  }

  /** Inline Markdown on text that is already escaped. */
  function inline(text) {
    const codes = [];
    const hold = (html) => {
      codes.push(html);
      return "\u0000" + (codes.length - 1) + "\u0000";
    };
    let out = text.replace(/(`+)([\s\S]*?[^`])\1(?!`)/g, (_, _ticks, code) => hold("<code>" + code.trim() + "</code>"));
    // Images are not loaded (privacy); their alt text stands in.
    out = out.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+&quot;[^&]*&quot;)?\)/g, (_, alt) => hold(alt ? "<em>" + alt + "</em>" : ""));
    out = out.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+&quot;([^&]*)&quot;)?\)/g, (_, label, url, title) => {
      const href = safeHref(url.replace(/&amp;/g, "&"));
      const tip = title || url;
      return href
        ? hold('<a href="' + url + '">' + inlineText(label) + "</a>")
        : hold('<span class="md-link" title="' + tip + '">' + inlineText(label) + "</span>");
    });
    out = inlineText(out);
    // A link's label can hold code, so a held piece can contain another;
    // restore until none is left (a few levels are all Markdown nests).
    for (let pass = 0; pass < 4 && out.includes("\u0000"); pass += 1) {
      out = out.replace(/\u0000(\d+)\u0000/g, (_, index) => codes[Number(index)] ?? "");
    }
    return out.replace(/\u0000/g, "");
  }

  /** Emphasis and strikethrough. */
  function inlineText(text) {
    return text
      .replace(/\*\*(?=\S)([^*]*?\S)\*\*/g, "<strong>$1</strong>")
      .replace(/(^|[^\w_])__(?=\S)([^_]*?\S)__(?![\w_])/g, "$1<strong>$2</strong>")
      .replace(/(^|[^*])\*(?=[^*\s])([^*]*?[^*\s])\*(?!\*)/g, "$1<em>$2</em>")
      .replace(/(^|[^\w_])_(?=[^_\s])([^_]*?[^_\s])_(?![\w_])/g, "$1<em>$2</em>")
      .replace(/~~(?=\S)([^~]*?\S)~~/g, "<del>$1</del>");
  }

  const FENCE = /^\s*(`{3,}|~{3,})\s*([\w+#.-]*)/;
  const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
  const RULE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
  const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
  const QUOTE = /^\s{0,3}>\s?(.*)$/;
  const TABLE_DIVIDER = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

  /** A table row's cells, without the outer pipes; `\|` stays in a cell. */
  function cells(line) {
    let text = line.trim();
    if (text.startsWith("|")) {
      text = text.slice(1);
    }
    if (text.endsWith("|") && !text.endsWith("\\|")) {
      text = text.slice(0, -1);
    }
    return text.split(/(?<!\\)\|/).map((cell) => cell.trim().replace(/\\\|/g, "|"));
  }

  function isTableStart(lines, index) {
    return (
      index + 1 < lines.length &&
      lines[index].includes("|") &&
      TABLE_DIVIDER.test(lines[index + 1]) &&
      lines[index + 1].includes("-") &&
      cells(lines[index]).length === cells(lines[index + 1]).length
    );
  }

  function renderTable(header, divider, rows) {
    const align = cells(divider).map((cell) => {
      const left = cell.startsWith(":");
      const right = cell.endsWith(":");
      return left && right ? "center" : right ? "right" : left ? "left" : "";
    });
    const cell = (tag, text, column) => {
      const style = align[column] ? ' style="text-align:' + align[column] + '"' : "";
      return "<" + tag + style + ">" + inline(escapeHtml(text)) + "</" + tag + ">";
    };
    const head = cells(header)
      .map((text, column) => cell("th", text, column))
      .join("");
    const body = rows
      .map((row) => {
        const values = cells(row);
        return "<tr>" + align.map((_, column) => cell("td", values[column] ?? "", column)).join("") + "</tr>";
      })
      .join("");
    return '<div class="md-table"><table><thead><tr>' + head + "</tr></thead><tbody>" + body + "</tbody></table></div>";
  }

  /** The list starting at `lines[0]`: items at the first item's indent, each with its nested lines. */
  function renderList(lines) {
    const first = ITEM.exec(lines[0]);
    const indent = first[1].length;
    const ordered = /\d/.test(first[2]);
    const start = ordered ? parseInt(first[2], 10) : 1;
    const items = [];
    for (const line of lines) {
      const item = ITEM.exec(line);
      if (item && item[1].length <= indent + 1) {
        items.push({ text: item[3], more: [] });
      } else if (items.length) {
        items[items.length - 1].more.push(line.slice(Math.min(indent + 2, line.search(/\S|$/))));
      }
    }
    const body = items
      .map(({ text, more }) => {
        const task = /^\[([ xX])\]\s+(.*)$/.exec(text);
        const label = task
          ? '<input type="checkbox" disabled' + (task[1] === " " ? "" : " checked") + "> " + inline(escapeHtml(task[2]))
          : inline(escapeHtml(text));
        const nested = more.some((line) => line.trim()) ? renderBlocks(more) : "";
        return "<li" + (task ? ' class="task"' : "") + ">" + label + nested + "</li>";
      })
      .join("");
    const tag = ordered ? "ol" : "ul";
    const from = ordered && start !== 1 ? ' start="' + start + '"' : "";
    return "<" + tag + from + ">" + body + "</" + tag + ">";
  }

  function renderBlocks(lines) {
    const html = [];
    let paragraph = [];

    function flushParagraph() {
      if (paragraph.length) {
        html.push("<p>" + paragraph.map((line) => inline(escapeHtml(line.trim()))).join("<br>") + "</p>");
        paragraph = [];
      }
    }

    for (let index = 0; index < lines.length; index++) {
      const raw = lines[index];
      const fence = FENCE.exec(raw);
      if (fence) {
        flushParagraph();
        const marker = fence[1];
        const code = [];
        index++;
        while (index < lines.length) {
          const close = /^\s*(`{3,}|~{3,})\s*$/.exec(lines[index]);
          if (close && close[1][0] === marker[0] && close[1].length >= marker.length) {
            break;
          }
          code.push(escapeHtml(lines[index]));
          index++;
        }
        const label = fence[2] ? ' data-lang="' + escapeHtml(fence[2]) + '"' : "";
        html.push("<pre" + label + "><code>" + code.join("\n") + "</code></pre>");
        continue;
      }
      if (/^\s*$/.test(raw)) {
        flushParagraph();
        continue;
      }
      const heading = HEADING.exec(raw);
      if (heading) {
        flushParagraph();
        const level = Math.min(heading[1].length + 2, 6);
        html.push("<h" + level + ">" + inline(escapeHtml(heading[2])) + "</h" + level + ">");
        continue;
      }
      if (RULE.test(raw) && !paragraph.length) {
        html.push("<hr>");
        continue;
      }
      if (isTableStart(lines, index)) {
        flushParagraph();
        const header = raw;
        const divider = lines[index + 1];
        const rows = [];
        index += 2;
        while (index < lines.length && lines[index].includes("|") && lines[index].trim()) {
          rows.push(lines[index]);
          index++;
        }
        index--;
        html.push(renderTable(header, divider, rows));
        continue;
      }
      if (QUOTE.test(raw)) {
        flushParagraph();
        const quoted = [];
        while (index < lines.length && QUOTE.test(lines[index])) {
          quoted.push(QUOTE.exec(lines[index])[1]);
          index++;
        }
        index--;
        html.push("<blockquote>" + renderBlocks(quoted) + "</blockquote>");
        continue;
      }
      if (ITEM.test(raw)) {
        flushParagraph();
        const indent = ITEM.exec(raw)[1].length;
        const ordered = /\d/.test(ITEM.exec(raw)[2]);
        const block = [raw];
        index++;
        // The list runs on through its items, nested lines and single blank lines.
        while (index < lines.length) {
          const line = lines[index];
          const item = ITEM.exec(line);
          const blank = !line.trim();
          const nested = line.search(/\S/) > indent;
          // A bullet list and a numbered one at the same depth are two lists.
          if (item && item[1].length <= indent + 1 && /\d/.test(item[2]) !== ordered) {
            break;
          }
          if ((item && item[1].length >= indent) || nested || (blank && index + 1 < lines.length && (ITEM.test(lines[index + 1]) || lines[index + 1].search(/\S/) > indent))) {
            block.push(line);
            index++;
          } else {
            break;
          }
        }
        index--;
        html.push(renderList(block));
        continue;
      }
      paragraph.push(raw);
    }
    flushParagraph();
    return html.join("");
  }

  function renderMarkdown(source) {
    return renderBlocks(String(source).split(/\r\n?|\n/));
  }

  const api = { escapeHtml, renderMarkdown };
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  } else {
    root.crumbMarkdown = api;
  }
})(typeof window !== "undefined" ? window : globalThis);
