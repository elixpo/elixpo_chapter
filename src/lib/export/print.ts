import { escapeHtml } from "@/lib/publish/frame";

const STYLE = `@page{margin:20mm}body{margin:0;color:#111;font:11pt/1.6 Georgia,serif}h1,h2,h3,h4{font-family:Arial,sans-serif;line-height:1.25;break-after:avoid}h1{font-size:22pt}h2{font-size:15pt}h3{font-size:12pt}a{color:#2b4fa3}pre,blockquote,table,img{break-inside:avoid}pre{padding:10pt;border:1px solid #ccc;border-radius:4pt;font:9pt/1.5 monospace;white-space:pre-wrap;overflow-wrap:anywhere}code{font-family:monospace;font-size:.92em}blockquote{margin:0;padding-left:12pt;border-left:3px solid #ccc;color:#444}table{width:100%;border-collapse:collapse;font:10pt/1.45 Arial,sans-serif}th,td{padding:5pt 7pt;border:1px solid #bbb;text-align:left;vertical-align:top}thead{display:table-header-group}th{background:#f2f2ef}img{max-width:100%}button,.code-block>div{display:none}`;

/** Opens the browser's print window with a rendered document. "Save as PDF" is one of its choices. */
export function printDocument(title: string, rendered: HTMLElement) {
  const frame = document.createElement("iframe");
  frame.setAttribute("aria-hidden", "true");
  frame.style.cssText = "position:fixed;width:0;height:0;border:0;visibility:hidden";
  frame.srcdoc = `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title><style>${STYLE}</style></head><body>${rendered.innerHTML}</body></html>`;
  frame.onload = () => {
    const page = frame.contentWindow;
    if (!page) return;
    // Browsers name the file after the page that is open.
    const before = document.title;
    document.title = title;
    page.onafterprint = () => {
      document.title = before;
      setTimeout(() => frame.remove(), 500);
    };
    page.focus();
    page.print();
  };
  document.body.appendChild(frame);
}
