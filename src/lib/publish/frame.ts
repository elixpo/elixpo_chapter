/**
 * The page an artifact runs in. Its code is untrusted: it gets no requests, no
 * storage and no access to the page around it. Used by the app, and by the
 * Worker for published pages, so nothing here may import app code.
 */
type Kind = "html" | "markdown" | "code" | "svg" | "mermaid" | "react";
export type RunningKind = "html" | "mermaid" | "react";

export const isRunning = (kind: Kind): kind is RunningKind => kind === "html" || kind === "mermaid" || kind === "react";

/** Files in `public` that are put into the page whole, because the frame cannot fetch them. */
export const RUNTIMES: Partial<Record<Kind, string>> = { mermaid: "/frame/mermaid.js", react: "/frame/react.js" };

/** Forms are allowed so that their submit event fires. The policy stops them from sending anything. */
export const SANDBOX = "allow-scripts allow-forms";

export const POLICY =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'; webrtc 'block'";

export const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * Chrome does not know the `webrtc` rule yet, and no other rule covers calls
 * between browsers. This removes the plain way to make one. Code that sets out
 * to can still get at it through a frame of its own. See docs/PUBLISHING.md.
 */
const NO_CALLS =
  "<script>for(const n of ['RTCPeerConnection','webkitRTCPeerConnection'])Object.defineProperty(window,n,{value:undefined})</script>";

const HEAD = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${POLICY}">${NO_CALLS}<meta name="viewport" content="width=device-width, initial-scale=1">`;

const DIAGRAM = `
const out = document.getElementById("out");
mermaid.initialize({ startOnLoad: false, securityLevel: "strict", theme: "neutral", fontFamily: "Arial, Helvetica, sans-serif" });
mermaid.render("diagram", JSON.parse(document.getElementById("source").textContent)).then(
  ({ svg }) => { out.innerHTML = svg; },
  (error) => {
    out.className = "problem";
    out.setAttribute("role", "alert");
    out.textContent = "This diagram could not be drawn.\\n\\n" + (error && error.message || error);
    document.querySelectorAll("body > [id^=ddiagram]").forEach((left) => left.remove());
  },
);`;

/** `runtime` is the text of the file RUNTIMES names for this kind. */
export function frameDocument(kind: Kind, content: string, runtime = ""): string {
  if (kind === "svg") {
    return `${HEAD}<style>body{margin:0;min-height:100vh;display:grid;place-items:center}svg{display:block;max-width:100%;max-height:100vh;height:auto}</style>${content}`;
  }
  if (kind === "html") return HEAD + content;
  // Escaping "<" keeps the source from ending its script element.
  const source = `<script id="source" type="application/json">${JSON.stringify(content).replaceAll("<", "\\u003c")}</script>`;
  if (kind === "mermaid") {
    return `${HEAD}<style>body{margin:0;min-height:100vh;display:grid;place-items:center;font-family:Arial,Helvetica,sans-serif}#out{box-sizing:border-box;width:100%;padding:24px;text-align:center}#out svg{max-width:100%;height:auto}#out.problem{text-align:left;white-space:pre-wrap;font:14px/1.6 ui-monospace,monospace;color:#b23a22}</style><div id="out"></div>${source}<script>${runtime}</script><script>${DIAGRAM}</script>`;
  }
  return `${HEAD}<style>body{margin:0;font-family:Arial,Helvetica,sans-serif}</style><body>${source}<script>${runtime}</script>`;
}
