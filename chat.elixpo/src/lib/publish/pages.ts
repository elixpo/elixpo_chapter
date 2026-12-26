/**
 * The separate host for published pages that run code. The Worker answers it
 * before the app does, so no app route, cookie or header exists there.
 *
 *   /<slug>       a bar with the title and the report link, around a frame
 *   /<slug>/run   the artifact itself, sandboxed by its own headers
 */
import { escapeHtml, frameDocument, isRunning, POLICY, RUNTIMES, SANDBOX } from "./frame";
import { countView, describePage, type PublishedPage, pagesOrigin, readPublished } from "./read";

export interface PagesEnv {
  DB: D1Database;
  ASSETS: { fetch: (request: Request) => Promise<Response> };
  PUBLISHED_ORIGIN?: string;
  APP_URL?: string;
}

export function isPagesHost(request: Request, env: PagesEnv): boolean {
  if (!env.PUBLISHED_ORIGIN) return false;
  const origin = pagesOrigin(env);
  return origin !== null && new URL(request.url).host === new URL(origin).host;
}

const COMMON = {
  "Content-Type": "text/html; charset=utf-8",
  // Unpublishing must work at once, so nothing may keep a copy.
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Permissions-Policy":
    "camera=(), microphone=(), geolocation=(), payment=(), usb=(), serial=(), hid=(), midi=(), clipboard-read=(), display-capture=()",
  "Strict-Transport-Security": "max-age=31536000",
};
/** The bar has no script. `frame-src` also stops the artifact from moving its frame to another site. */
const BAR_POLICY =
  "default-src 'none'; style-src 'unsafe-inline'; frame-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const RUN_POLICY = `sandbox ${SANDBOX}; ${POLICY}; frame-ancestors 'self'`;

const STYLE = `*{box-sizing:border-box}html{color-scheme:light dark}body{margin:0;height:100vh;height:100dvh;display:flex;flex-direction:column;background:#fbfbf8;color:#142018;font:14px/1.5 Arial,Helvetica,sans-serif}header{display:flex;align-items:center;gap:4px 18px;padding:10px 16px;border-bottom:1px solid #d7dbd6}h1{flex:1;min-width:0;margin:0;overflow:hidden;font-size:15px;text-overflow:ellipsis;white-space:nowrap}a{color:inherit}header a{font-size:13px;white-space:nowrap;text-underline-offset:3px}iframe{flex:1;width:100%;border:0;background:#fff}main{margin:auto;max-width:460px;padding:24px;text-align:center}main h1{margin-bottom:12px;font-size:26px;white-space:normal}@media(prefers-color-scheme:dark){body{background:#121814;color:#eef1ea}header{border-color:#303a33}}@media(max-width:560px){header{flex-wrap:wrap}h1{flex-basis:100%}}`;

const shell = (head: string, body: string) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${head}<style>${STYLE}</style></head><body>${body}</body></html>`;

function bar(page: PublishedPage, origin: string, app: string): string {
  const title = escapeHtml(page.title);
  const description = escapeHtml(describePage(page));
  const address = `${origin}/${page.slug}`;
  const meta = [
    ["og:type", "website"],
    ["og:site_name", "Elixpo Chat"],
    ["og:title", title],
    ["og:description", description],
    ["og:url", address],
    ["og:image", `${app}/og-image.png`],
    ["og:image:width", "1200"],
    ["og:image:height", "630"],
  ].map(([name, value]) => `<meta property="${name}" content="${value}">`);
  return shell(
    `<title>${title}</title><meta name="description" content="${description}"><link rel="canonical" href="${address}"><meta name="twitter:card" content="summary_large_image">${meta.join("")}`,
    `<header><h1>${title}</h1><a href="${app}/p/${page.slug}/copy">Make your own copy</a><a href="${app}/p/${page.slug}/report" rel="nofollow">Report</a><a href="${app}">Made with Elixpo Chat</a></header><iframe title="${title}" sandbox="${SANDBOX}" src="/${page.slug}/run"></iframe>`,
  );
}

export async function handlePages(request: Request, env: PagesEnv): Promise<Response> {
  const url = new URL(request.url);
  const origin = pagesOrigin(env) ?? url.origin;
  const app = env.APP_URL ?? "https://chat.elixpo.com";
  const answer = (body: string | null, status: number, headers: Record<string, string>) =>
    new Response(request.method === "HEAD" ? null : body, { status, headers: { ...COMMON, ...headers } });
  const gone = () =>
    answer(
      shell(
        "<title>Nothing here</title>",
        `<main><h1>Nothing is published here</h1><p>The link may be old, or its author may have taken the page back.</p><p><a href="${app}">Go to Elixpo Chat</a></p></main>`,
      ),
      404,
      { "Content-Security-Policy": BAR_POLICY, "X-Robots-Tag": "noindex" },
    );

  if (request.method !== "GET" && request.method !== "HEAD") {
    return answer("", 405, { Allow: "GET, HEAD", "Content-Security-Policy": BAR_POLICY });
  }
  if (url.pathname === "/robots.txt") {
    return answer("User-agent: *\nAllow: /\n", 200, { "Content-Type": "text/plain; charset=utf-8" });
  }
  const [, slug, run] = /^\/([\w-]+)(\/run)?$/.exec(url.pathname) ?? [];
  const page = slug ? await readPublished(env.DB, slug) : null;
  if (!page) return gone();
  const redirect = (to: string) => answer(null, 302, { Location: to, "Content-Security-Policy": BAR_POLICY });
  if (!isRunning(page.kind)) return redirect(`${app}/p/${page.slug}`);

  const robots = page.indexed && !run ? "all" : "noindex";
  if (!run) {
    if (request.method === "GET") await countView(env.DB, page.slug, request.headers.get("user-agent"));
    return answer(bar(page, origin, app), 200, { "Content-Security-Policy": BAR_POLICY, "X-Robots-Tag": robots });
  }
  // Opened on its own it would have no bar, and so no way to report it.
  if (request.headers.get("sec-fetch-dest") === "document") return redirect(`/${page.slug}`);
  const file = RUNTIMES[page.kind];
  let runtime = "";
  if (file) {
    const response = await env.ASSETS.fetch(new Request(new URL(file, "https://assets.local")));
    if (!response.ok) return gone();
    runtime = await response.text();
  }
  return answer(frameDocument(page.kind, page.content, runtime), 200, {
    "Content-Security-Policy": RUN_POLICY,
    "X-Robots-Tag": robots,
  });
}
