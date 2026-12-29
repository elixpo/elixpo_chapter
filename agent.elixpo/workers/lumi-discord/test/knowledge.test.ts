// Lumi's reading tools and the lookup loop. fetch is mocked.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, mock, test } from "node:test";

import { ROUNDS, plan } from "../src/ai.ts";
import { checkKnowledge, pageText, runKnowledge } from "../src/knowledge.ts";
import { checkLookup, isLookup } from "../src/lookup.ts";

const ENV = { POLLINATIONS_KEY: "pk", GITHUB_ORG: "elixpo" } as any;

beforeEach(() => mock.restoreAll());
afterEach(() => mock.restoreAll());

describe("checkKnowledge", () => {
  test("read: known repos, README by default, project names work", () => {
    assert.deepEqual(checkKnowledge({ tool: "read", repo: "crumb.elixpo" }), { tool: "read", repo: "crumb.elixpo", path: "README.md" });
    assert.deepEqual(checkKnowledge({ tool: "read", repo: "elixpo/sketch.elixpo", path: "/docs/setup.md" }), { tool: "read", repo: "sketch.elixpo", path: "docs/setup.md" });
    assert.match(String(checkKnowledge({ tool: "read", repo: "secret-repo" })), /don't know/);
    assert.match(String(checkKnowledge({ tool: "read", repo: "crumb.elixpo", path: "../../etc/passwd" })), /doesn't look right/);
    assert.match(String(checkKnowledge({ tool: "read", repo: "crumb.elixpo", path: "assets/logo.png" })), /only read text files/);
  });

  test("web: only elixpo.com over https", () => {
    assert.deepEqual(checkKnowledge({ tool: "web", url: "https://gsoc.elixpo.com/ideas/" }), { tool: "web", url: "https://gsoc.elixpo.com/ideas/" });
    assert.match(String(checkKnowledge({ tool: "web", url: "https://elixpo.com.evil.test/" })), /only read pages on elixpo\.com/);
    assert.match(String(checkKnowledge({ tool: "web", url: "http://elixpo.com/" })), /only read pages/);
    assert.match(String(checkKnowledge({ tool: "web", url: "nope" })), /isn't a web address/);
  });

  test("search_code needs a query; reading tools are lookups", () => {
    assert.match(String(checkKnowledge({ tool: "search_code", query: "" })), /what to search/);
    assert.deepEqual(checkKnowledge({ tool: "search_code", query: 'say "hi"' }), { tool: "search_code", query: "say  hi", repo: undefined });
    for (const tool of ["read", "ls", "search_code", "web"]) assert.ok(isLookup({ tool }), tool);
    assert.equal((checkLookup({ tool: "ls", repo: "crumb.elixpo" }) as any).tool, "ls");
  });
});

test("pageText drops scripts, styles and tags", () => {
  const html = `<html><style>p{}</style><script>alert(1)</script><h1>Ideas</h1><p>Sketch &amp; Crumb</p></html>`;
  assert.equal(pageText(html), "Ideas\nSketch & Crumb");
});

describe("runKnowledge", () => {
  test("read advertises later headings and selects a section with its subsections", async () => {
    const doc = [
      "# Guide", "x".repeat(3600), "~~~sh", "## Contributing example", "~~~",
      "## Install", "setup", "## Contributing to Sketch", "fork it", "### Tests", "npm test",
      "```sh", "# shell comment", "```", "open a PR", "## License", "MIT",
    ].join("\r\n");
    mock.method(globalThis, "fetch", async () => new Response(doc));
    const read = { tool: "read", repo: "sketch.elixpo", path: "README.md" } as const;
    const preview = await runKnowledge(ENV, read);
    assert.match(preview, /the file goes on: ## Install, ## Contributing to Sketch, ### Tests, ## License/);
    const lookup = checkKnowledge({ ...read, section: "  cOnTrIbUt  " });
    assert.ok(typeof lookup !== "string");
    const out = await runKnowledge(ENV, lookup);
    assert.match(out, /## Contributing to Sketch[\s\S]*### Tests[\s\S]*open a PR/);
    assert.doesNotMatch(out, /setup|License|example/);
    assert.match(await runKnowledge(ENV, { ...read, section: "absent" }), /No matching/);
  });

  test("read stops at higher headings and still bounds long sections", async () => {
    mock.method(globalThis, "fetch", async () => new Response("## Build\nrun\n# Next\n" + "x".repeat(4000)));
    const read = { tool: "read", repo: "crumb.elixpo", path: "docs/setup.md" } as const;
    assert.match(await runKnowledge(ENV, { ...read, section: "Build" }), /## Build\nrun\n$/);
    const out = await runKnowledge(ENV, { ...read, section: "Next" });
    assert.match(out, /the file goes on/);
    assert.ok(out.length < 3800);
    assert.deepEqual(checkKnowledge({ ...read, path: "app.ts", section: "Build" }), { ...read, path: "app.ts" });
  });

  test("read fetches the raw file and links it", async () => {
    const urls: string[] = [];
    mock.method(globalThis, "fetch", async (url: string) => {
      urls.push(url);
      return new Response("# Crumb\nA terminal with an AI agent.");
    });
    const out = await runKnowledge(ENV, { tool: "read", repo: "crumb.elixpo", path: "README.md" });
    assert.equal(urls[0], "https://raw.githubusercontent.com/elixpo/crumb.elixpo/HEAD/README.md");
    assert.match(out, /crumb\.elixpo\/README\.md \(https:\/\/github\.com\/elixpo\/crumb\.elixpo\/blob\/HEAD\/README\.md\):\n# Crumb/);
  });

  test("missing files, folders and failures come back as text", async () => {
    mock.method(globalThis, "fetch", async () => new Response("", { status: 404 }));
    assert.match(await runKnowledge(ENV, { tool: "read", repo: "crumb.elixpo", path: "nope.md" }), /no such file/);
    mock.restoreAll();
    mock.method(globalThis, "fetch", async () => new Response(JSON.stringify([{ name: "src", type: "dir" }, { name: "README.md", type: "file" }])));
    assert.equal(await runKnowledge(ENV, { tool: "ls", repo: "crumb.elixpo", path: "" }), "crumb.elixpo/:\n📁 src/\n- README.md");
    mock.restoreAll();
    mock.method(globalThis, "fetch", async () => { throw new Error("down"); });
    assert.match(await runKnowledge(ENV, { tool: "web", url: "https://elixpo.com/" }), /didn't answer/);
    assert.match(await runKnowledge(ENV, { tool: "search_code", query: "x" }), /isn't available/);
  });

  test("web reads pages on elixpo.com and subdomains", async () => {
    mock.method(globalThis, "fetch", async () => {
      const res = new Response("<h1>Ideas</h1><p>Welcome</p>");
      Object.defineProperty(res, "url", { value: "https://gsoc.elixpo.com/ideas/" });
      return res;
    });
    assert.equal(
      await runKnowledge(ENV, { tool: "web", url: "https://elixpo.com/gsoc" }),
      "https://elixpo.com/gsoc:\nIdeas\nWelcome",
    );

    mock.restoreAll();
    mock.method(globalThis, "fetch", async () => new Response("<p>Mocked without url</p>"));
    assert.equal(
      await runKnowledge(ENV, { tool: "web", url: "https://elixpo.com/" }),
      "https://elixpo.com/:\nMocked without url",
    );
  });

  test("web rejects redirects off elixpo.com, non-https, and invalid res.url", async () => {
    for (const redirectedTo of [
      "https://evil.example/phish",
      "https://notelixpo.com/",
      "https://elixpo.com.evil.test/",
      "http://elixpo.com/",
      "not a valid url",
    ]) {
      mock.restoreAll();
      mock.method(globalThis, "fetch", async () => {
        const res = new Response("<p>Secret off-site content</p>");
        Object.defineProperty(res, "url", { value: redirectedTo });
        return res;
      });
      assert.equal(
        await runKnowledge(ENV, { tool: "web", url: "https://elixpo.com/redirect" }),
        "https://elixpo.com/redirect leads off elixpo.com, so I didn't read it.",
        `expected rejection for ${redirectedTo}`,
      );
    }
  });
});

describe("the loop", () => {
  function model(steps: string[]) {
    const prompts: string[] = [];
    let i = 0;
    mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
      if (!String(url).includes("pollinations")) return new Response(`file ${url}`);
      prompts.push(JSON.parse(String(init?.body)).messages.at(-1).content);
      return new Response(JSON.stringify({ choices: [{ message: { content: steps[Math.min(i++, steps.length - 1)] } }] }));
    });
    return prompts;
  }

  test("reads, reads further, then answers", async () => {
    const prompts = model([
      JSON.stringify({ reply: "", actions: [{ tool: "ls", repo: "crumb.elixpo" }] }),
      JSON.stringify({ reply: "", actions: [{ tool: "read", repo: "crumb.elixpo", path: "docs/install.md" }] }),
      JSON.stringify({ reply: "Run the installer from docs/install.md.", actions: [] }),
    ]);
    const p = await plan(ENV, "how do I install crumb?", "member");
    assert.equal(prompts.length, 3);
    assert.match(prompts[1], /Round 2 of 3/);
    assert.match(prompts[2], /docs\/install\.md/);
    assert.equal(p.reply, "Run the installer from docs/install.md.");
  });

  test(`after ${ROUNDS} rounds she has to answer; writes from any round are kept once`, async () => {
    const write = { tool: "comment", repo: "crumb.elixpo", number: 1, body: "hi" };
    const prompts = model([
      JSON.stringify({ reply: "", actions: [{ tool: "read", repo: "crumb.elixpo" }, write] }),
      JSON.stringify({ reply: "", actions: [{ tool: "read", repo: "crumb.elixpo" }, write] }),
      JSON.stringify({ reply: "", actions: [{ tool: "read", repo: "crumb.elixpo" }] }),
      "Here's what I found.",
    ]);
    const p = await plan(ENV, "tell me everything", "admin");
    assert.equal(prompts.length, ROUNDS + 1);
    assert.match(prompts.at(-1)!, /Answer the request now/);
    assert.equal(p.reply, "Here's what I found.");
    assert.deepEqual(p.actions, [write]);
  });
});

test("the prompt tells her to act, retry, and keep tool names to herself", async () => {
  const { agentSystem } = await import("../src/ai.ts");
  const s = agentSystem("member");
  assert.match(s, /Act, don't ask/);
  assert.match(s, /run the lookup again/);
  assert.match(s, /Never name your tools/);
});

test("search needs no repo, and the prompt shows it with an example", async () => {
  const { agentSystem } = await import("../src/ai.ts");
  const s = agentSystem("member");
  assert.match(s, /never ask which repository/);
  assert.match(s, /"search the code for DIGEST_CRON" → \{"reply": "", "actions": \[\{"tool": "search_code", "query": "DIGEST_CRON"\}\]\}/);
});
