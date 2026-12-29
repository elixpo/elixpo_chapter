// The small Markdown renderer for chat replies. The agent's text is untrusted,
// so everything is HTML-escaped before any tag is added.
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

  /** Inline Markdown on text that is already escaped. */
  function inline(text) {
    const codes = [];
    let out = text.replace(/`([^`]+)`/g, (_, code) => {
      codes.push(code);
      return "\u0000" + (codes.length - 1) + "\u0000";
    });
    out = out
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
      .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, "$1<em>$2</em>")
      .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2">$1</a>');
    return out.replace(/\u0000(\d+)\u0000/g, (_, index) => "<code>" + codes[Number(index)] + "</code>");
  }

  function renderMarkdown(source) {
    const lines = source.split(/\r\n?|\n/);
    const html = [];
    let paragraph = [];
    let list = null;

    function flushParagraph() {
      if (paragraph.length) {
        html.push("<p>" + paragraph.map(inline).join("<br>") + "</p>");
        paragraph = [];
      }
    }
    function flushList() {
      if (list) {
        html.push("<" + list.tag + ">" + list.items.map((item) => "<li>" + inline(item) + "</li>").join("") + "</" + list.tag + ">");
        list = null;
      }
    }

    for (let index = 0; index < lines.length; index++) {
      const line = escapeHtml(lines[index]);
      const fence = /^\s*(`{3,}|~{3,})\s*([\w+#.-]*)/.exec(lines[index]);
      if (fence) {
        flushParagraph();
        flushList();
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
      const heading = /^(#{1,6})\s+(.*)$/.exec(line);
      if (heading) {
        flushParagraph();
        flushList();
        const level = Math.min(heading[1].length + 2, 6);
        html.push("<h" + level + ">" + inline(heading[2]) + "</h" + level + ">");
        continue;
      }
      const bullet = /^\s*[-*+]\s+(.*)$/.exec(line);
      const numbered = /^\s*\d+[.)]\s+(.*)$/.exec(line);
      if (bullet || numbered) {
        flushParagraph();
        const tag = bullet ? "ul" : "ol";
        if (list && list.tag !== tag) {
          flushList();
        }
        if (!list) {
          list = { tag, items: [] };
        }
        list.items.push((bullet || numbered)[1]);
        continue;
      }
      if (/^\s*$/.test(line)) {
        flushParagraph();
        flushList();
        continue;
      }
      if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) {
        flushParagraph();
        flushList();
        html.push("<hr>");
        continue;
      }
      flushList();
      paragraph.push(line);
    }
    flushParagraph();
    flushList();
    return html.join("");
  }

  const api = { escapeHtml, renderMarkdown };
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  } else {
    root.crumbMarkdown = api;
  }
})(typeof window !== "undefined" ? window : globalThis);
