/**
 * A local stand-in for the Pollinations API, for development and tests without
 * a key: `npm run mock`, then start the app with
 * POLLINATIONS_BASE_URL=http://127.0.0.1:4010
 *
 * The last user message picks the behaviour: "search", "draw", "app", "speak",
 * "remember", "minutes" (loads a skill), "newskill", "diagram", "component", "handbook", "schedule", "slow", "down" (first model fails), anything else is plain text.
 *
 * It also runs sandboxes and answers for GitHub: see mock-sandbox.mjs.
 * It also answers for Cloudinary: set CLOUDINARY_BASE_URL to the same address.
 */
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import { crc32, deflateSync } from "node:zlib";
import { askFile, embeddings, readPicture } from "./mock-documents.mjs";
import { mostUsage, research, researchReply, researchSearch, webPage } from "./mock-research.mjs";
import { mockGithub, mockSandboxes } from "./mock-sandbox.mjs";

const chunk = (type, data) => {
  const body = Buffer.concat([Buffer.from(type), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), body.length + 4);
  return out;
};

/** A 512 pixel gradient PNG. */
export function png(size = 512) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const rows = Buffer.alloc((size * 3 + 1) * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const at = y * (size * 3 + 1) + 1 + x * 3;
      const inside = (x - size / 2) ** 2 + (y - size / 2) ** 2 < (size / 3) ** 2;
      rows.set(inside ? [243, 181, 41] : [58 + (y >> 3), 101, 199], at);
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(rows)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Two seconds of a quiet tone. */
export function wav() {
  const rate = 8000;
  const samples = rate * 2;
  const out = Buffer.alloc(44 + samples);
  out.write("RIFF", 0);
  out.writeUInt32LE(36 + samples, 4);
  out.write("WAVEfmt ", 8);
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(1, 22);
  out.writeUInt32LE(rate, 24);
  out.writeUInt32LE(rate, 28);
  out.writeUInt16LE(1, 32);
  out.writeUInt16LE(8, 34);
  out.write("data", 36);
  out.writeUInt32LE(samples, 40);
  for (let i = 0; i < samples; i++) out[44 + i] = 128 + Math.round(20 * Math.sin((i * 2 * Math.PI * 330) / rate));
  return out;
}

const PAGE = `<style>body{font:18px sans-serif;padding:32px}button{padding:10px 18px}</style><h1>Counter</h1><button id="b">Clicked 0 times</button><script>let n=0;b.onclick=()=>{b.textContent="Clicked "+(++n)+" times"}</script>`;

/** Reads a CSV, drops incomplete rows, saves the rest and draws a bar chart, with the standard library only. */
const ANALYSIS = `import csv, struct, zlib
from pathlib import Path

rows = list(csv.DictReader(open("sales.csv")))
clean = [r for r in rows if r["amount"].strip()]
with open("sales-clean.csv", "w", newline="") as out:
    writer = csv.DictWriter(out, rows[0].keys())
    writer.writeheader()
    writer.writerows(clean)

totals = [(r["region"], float(r["amount"])) for r in clean]
top = max(value for _, value in totals)
width, height = 90 * len(totals) + 40, 260
image = [bytearray(b"\\xff" * width * 3) for _ in range(height)]
for i, (_, value) in enumerate(totals):
    for y in range(height - 20 - int(200 * value / top), height - 20):
        for x in range(40 + i * 90, 100 + i * 90):
            image[y][x * 3 : x * 3 + 3] = b"\\x3a\\x65\\xc7"
chunk = lambda t, d: struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d))
raw = b"".join(b"\\0" + bytes(row) for row in image)
Path("sales.png").write_bytes(
    b"\\x89PNG\\r\\n\\x1a\\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0))
    + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b"")
)
print(f"Kept {len(clean)} of {len(rows)} rows")
for region, value in totals:
    print(f"{region:<8}{value:>8.0f}")`;
const COMPONENT = `import { useState } from "react";

export default function Tips() {
  const [bill, setBill] = useState<number>(40);
  return (
    <main style={{ padding: 32 }}>
      <h1>Tip helper</h1>
      <label>
        Bill <input type="number" value={bill} onChange={(event) => setBill(Number(event.target.value))} />
      </label>
      <p>A tip of 15% is {(bill * 0.15).toFixed(2)}</p>
    </main>
  );
}`;
const HANDBOOK = `# Garden handbook

Water the beds **twice a week** in summer.

## Tools

| Tool | Where |
|---|---|
| Spade | Shed |
| Hose | Back wall |

1. Weed the beds
2. Water them
3. Lock the shed`;

const PLANS = {
  analyse: [{ name: "run_python", args: { purpose: "Clean the sales and chart them", code: ANALYSIS } }],
  count: [{ name: "run_python", args: { code: "n = globals().get('n', 0) + 1\nprint('n is', n)" } }],
  forever: [{ name: "run_python", args: { code: "while True: pass" } }],
  search: [{ name: "web_search", args: { query: "latest ocean exploration news" } }],
  draw: [{ name: "generate_image", args: { prompt: "A yellow sun over a blue sea", aspect: "square" } }],
  app: [{ name: "create_artifact", args: { title: "Click counter", kind: "html", content: PAGE } }],
  diagram: [
    {
      name: "create_artifact",
      args: {
        title: "How an order moves",
        kind: "mermaid",
        content: "flowchart LR\n  A[Order] --> B{In stock?}\n  B -->|Yes| C[Ship]\n  B -->|No| D[Reorder]",
      },
    },
  ],
  component: [{ name: "create_artifact", args: { title: "Tip helper", kind: "react", content: COMPONENT } }],
  handbook: [{ name: "create_artifact", args: { title: "Garden handbook", kind: "markdown", content: HANDBOOK } }],
  speak: [{ name: "generate_speech", args: { text: "Once upon a time." } }],
  blogpost: [
    {
      name: "blogs__create_draft",
      args: { title: "Why reefs matter", content: "# Reefs\n\nA reef is a **city**.\n\n- fish\n- coral" },
    },
  ],
  publish: [{ name: "blogs__publish_post", args: { blog_id: "b1" } }],
  remember: [{ name: "remember", args: { fact: "Prefers metric units" } }],
  minutes: [{ name: "load_skill", args: { name: "meeting-notes" } }],
  newskill: [
    {
      name: "create_skill",
      args: {
        name: "friday-update",
        description: "Writes my Friday update. Use when I ask for the weekly update.",
        instructions: "1. Start with what changed.\n2. List what is blocked.\n3. Stay under 150 words.",
      },
    },
  ],
  schedule: [
    {
      name: "create_task",
      args: {
        title: "Morning news",
        instructions: "Search the news about reefs and list the three main stories.",
        repeat: "weekdays",
        time: "08:00",
      },
    },
  ],
};
const ANSWERS = {
  analyse: "I removed the row with no amount and charted the rest. The cleaned file is ready to download.",
  count: "Counted.",
  forever: "It took too long.",
  search:
    "Two findings stand out.\n\n| Topic | Source |\n|---|---|\n| New reef mapped | [Example](https://example.com/reef) |\n| Deep sea sensors | [Example](https://example.org/sensors) |\n\nBoth were published this month.",
  draw: "Here is the picture, with a warm sun over calm water.",
  app: "The counter is ready. Press the button to try it.",
  diagram: "The diagram shows both ways an order can go.",
  component: "The tip helper is ready.",
  handbook: "The handbook is ready. It has a section on tools.",
  speak: "Here is the recording.",
  blogpost: "The draft is on LixBlogs. Only you can see it.",
  publish: "The post step is finished.",
  remember: "I will use metric units from now on.",
  minutes: "Here are the minutes, with two actions that still need an owner.",
  newskill: "The skill step is finished.",
  schedule: "Your task is on the Tasks page.",
};
const PLAIN =
  "Here is a short answer.\n\n## Example\n\n1. Read the file\n2. Count the words\n\n```python\nfrom pathlib import Path\n\nprint(len(Path('notes.txt').read_text().split()))\n```\n\nThis prints **one number**.";

const textOf = (content) =>
  typeof content === "string" ? content : (content ?? []).map((part) => part.text ?? "").join(" ");
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const PLATFORM_SECRET = "platform-secret";
const sign = (algorithm, text, encoding) =>
  createHash(algorithm)
    .update(text + PLATFORM_SECRET)
    .digest(encoding);

/** Stores files in memory and checks signatures and tokens the way Cloudinary does. */
function mockCloudinary() {
  const state = {
    files: new Map(),
    tokens: new Set(),
    refreshTokens: new Set(),
    issued: 0,
    revoked: [],
    omitCloud: false,
  };
  const issue = () => {
    const n = ++state.issued;
    state.tokens.add(`access-${n}`);
    state.refreshTokens.add(`refresh-${n}`);
    return {
      access_token: `access-${n}`,
      refresh_token: `refresh-${n}`,
      expires_in: 300,
      ...(state.omitCloud ? {} : { ext: { cloud_name: "my-cloud" } }),
    };
  };
  const handle = async (request, raw) => {
    const url = new URL(request.url, "http://mock");
    const path = url.pathname;
    const form = () => new Response(raw, { headers: { "Content-Type": request.headers["content-type"] } }).formData();
    const bearer = state.tokens.has(request.headers.authorization?.replace("Bearer ", ""));
    if (path === "/oauth2/auth") {
      const back = new URL(url.searchParams.get("redirect_uri"));
      back.searchParams.set("code", "good-code");
      back.searchParams.set("state", url.searchParams.get("state"));
      return new Response(null, { status: 302, headers: { location: back.href } });
    }
    if (path === "/oauth2/token") {
      const params = new URLSearchParams(raw.toString());
      const allowed =
        params.get("grant_type") === "refresh_token"
          ? state.refreshTokens.delete(params.get("refresh_token"))
          : params.get("code") === "good-code";
      return allowed ? Response.json(issue()) : Response.json({ error: "invalid_grant" }, { status: 400 });
    }
    if (path === "/oauth2/revoke") {
      state.revoked.push(new URLSearchParams(raw.toString()).get("token"));
      return Response.json({});
    }
    if (path === "/userinfo") return Response.json({});
    let match = /^\/v1_1\/([^/]+)\/(image|video|raw)\/(upload|destroy)$/.exec(path);
    if (match) {
      const [, cloud, type, action] = match;
      const data = await form();
      if (cloud === "platform") {
        const signed = [...data.entries()]
          .filter(([key]) => !["file", "api_key", "signature"].includes(key))
          .sort(([a], [b]) => (a < b ? -1 : 1))
          .map(([key, value]) => `${key}=${value}`)
          .join("&");
        if (sign("sha1", signed, "hex") !== data.get("signature"))
          return new Response("bad signature", { status: 401 });
      } else if (!bearer) return new Response("bad token", { status: 401 });
      const id = data.get("public_id");
      const key = `/${cloud}/${type}/${data.get("type")}/${id}`;
      if (action === "destroy") return Response.json({ result: state.files.delete(key) ? "ok" : "not found" });
      const bytes = Buffer.from(await data.get("file").arrayBuffer());
      const format = { "image/png": "png", "image/jpeg": "jpg", "audio/wav": "wav" }[data.get("file").type] ?? "bin";
      state.files.set(key, { bytes, format });
      return Response.json({ public_id: id, version: 1700000000, format, bytes: bytes.length });
    }
    match = /^\/v1_1\/([^/]+)\/resources\/(image|video|raw)(\/authenticated)?$/.exec(path);
    if (match) {
      if (request.method === "GET")
        return bearer ? Response.json({ resources: [] }) : new Response("", { status: 401 });
      const prefix = `/${match[1]}/${match[2]}/authenticated/${url.searchParams.get("prefix")}`;
      for (const key of state.files.keys()) if (key.startsWith(prefix)) state.files.delete(key);
      return Response.json({ deleted: {} });
    }
    match = /^\/([^/]+)\/(image|video|raw)\/(upload|authenticated)\/(?:s--(.+?)--\/)?v\d+\/(.+?)(?:\.(\w+))?$/.exec(
      path,
    );
    if (match) {
      const [, cloud, type, delivery, signature, id, format] = match;
      if (
        delivery === "authenticated" &&
        sign("sha1", format ? `${id}.${format}` : id, "base64url").slice(0, 8) !== signature
      ) {
        return new Response("", { status: 401 });
      }
      const file = state.files.get(`/${cloud}/${type}/${delivery}/${id}`);
      if (!file) return new Response("", { status: 404 });
      const range = /bytes=(\d+)-(\d+)/.exec(request.headers.range ?? "");
      return new Response(range ? file.bytes.subarray(Number(range[1]), Number(range[2]) + 1) : file.bytes, {
        status: range ? 206 : 200,
      });
    }
    return null;
  };
  return { state, handle };
}

/** The parts of the LixBlogs API that the connector uses. */
function mockBlogs() {
  const posts = new Map();
  const handle = (request, body) => {
    const url = new URL(request.url, "http://mock");
    if (!url.pathname.startsWith("/api/v1/blogs")) return null;
    const answer = (data, status = 200) =>
      Response.json(status < 400 ? { data } : { error: { message: data } }, { status });
    if (request.headers.authorization !== "Bearer lix_pat_good") return answer("The token is not valid.", 401);
    const [, , , , id, action] = url.pathname.split("/");
    if (!id && request.method === "GET") return answer([...posts.values()]);
    if (!id) {
      const post = { ...body, id: `b${posts.size + 1}`, status: "draft", version: 1 };
      posts.set(post.id, post);
      return answer({ id: post.id }, 201);
    }
    const post = posts.get(id);
    if (!post) return answer("The blog was not found.", 404);
    const etag = () => `"v${post.version}"`;
    if (request.method !== "GET") {
      if (request.headers["if-match"] !== etag()) return answer("The blog changed after it was loaded.", 412);
      Object.assign(post, body, { version: post.version + 1 });
    }
    return answer({ ...post, etag: etag(), url: `https://blogs.elixpo.com/@dev/${id}${action ? "?live" : ""}` });
  };
  return { posts, handle };
}

export function startMock(port = 4010, { delay = 12 } = {}) {
  const sandboxes = mockSandboxes();
  const github = mockGithub(sandboxes.state.demo);
  const requests = [];
  const cloudinary = mockCloudinary();
  const blogs = mockBlogs();
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const part of request) chunks.push(part);
    const raw = Buffer.concat(chunks);
    const path = request.url.split("?")[0];
    const json = (body, status = 200) => {
      response.writeHead(status, { "Content-Type": "application/json" });
      response.end(JSON.stringify(body));
    };
    if (await sandboxes.handle(request, raw, response)) return;
    const cloud = await cloudinary.handle(request, raw);
    if (cloud) {
      response.writeHead(cloud.status, Object.fromEntries(cloud.headers));
      return response.end(Buffer.from(await cloud.arrayBuffer()));
    }
    const isJson = request.headers["content-type"]?.includes("json");
    const body = isJson && raw.length ? JSON.parse(raw) : {};
    const blog = blogs.handle(request, body);
    if (blog) return json(await blog.json(), blog.status);
    const code = github.handle(request, body);
    if (code) {
      github.state.headers.push(request.headers.authorization);
      response.writeHead(code.status, Object.fromEntries(code.headers));
      return response.end(Buffer.from(await code.arrayBuffer()));
    }
    requests.push({ method: request.method, url: request.url, body });

    if (path === "/v1/images/generations" || path === "/v1/images/edits") {
      return json({ data: [{ b64_json: png().toString("base64") }] });
    }
    if (path === "/v1/audio/speech") {
      response.writeHead(200, { "Content-Type": "audio/wav" });
      return response.end(wav());
    }
    if (path === "/v1/audio/transcriptions") return json({ text: "Hello from the microphone" });
    if (path === "/page") {
      response.writeHead(200, { "Content-Type": "text/html" });
      return response.end(webPage(new URL(request.url, "http://mock").searchParams.get("url")));
    }
    if (path === "/v1/embeddings") {
      const made = embeddings(body);
      return made ? json(made) : json({ error: "too many inputs" }, 400);
    }
    if (path !== "/v1/chat/completions") return json({ error: "not found" }, 404);

    const lastUser = body.messages.findLastIndex((m) => m.role === "user");
    const asked = textOf(body.messages[lastUser]?.content).toLowerCase();
    const usage = { prompt_tokens: 900, completion_tokens: 120 };
    const picture = readPicture(body.messages);
    if (picture) return json({ choices: [{ message: { content: picture } }], usage });
    if (!body.stream) {
      const search = /sonar|search/.test(body.model);
      const researched = researchReply(body.messages);
      const wide = search && textOf(body.messages[0]?.content).includes("original and official sources");
      if (researched || wide) {
        // A question with "slowly" leaves a browser test time to reload.
        await wait(research.hold || (/slowly/.test(asked) ? 1500 : delay * 20));
        return json({
          choices: [{ message: { content: researched ?? "Two pages help." } }],
          ...(wide ? { citations: researchSearch() } : {}),
          usage: research.costly ? mostUsage(body) : usage,
        });
      }
      return json({
        choices: [
          { message: { content: search ? "A reef was mapped and sensors were deployed." : "Sample chat title" } },
        ],
        ...(search ? { citations: ["https://example.com/reef", "https://example.org/sensors"] } : {}),
        usage,
      });
    }
    const attempts = requests.filter((r) => r.body?.stream && r.body.messages.length === body.messages.length).length;
    if (/\bdown\b/.test(asked) && attempts % 2 === 1) return json({ error: "unavailable" }, 503);

    response.writeHead(200, { "Content-Type": "text/event-stream" });
    const send = (delta, extra = {}) =>
      response.write(`data: ${JSON.stringify({ choices: [{ delta }], ...extra })}\n\n`);
    const file = body.tools && askFile(body.messages, lastUser);
    const key = file ? undefined : Object.keys(PLANS).find((word) => new RegExp(`\\b${word}\\b`).test(asked));
    const ranTools = body.messages.slice(lastUser + 1).some((m) => m.role === "tool");
    if (file?.call) {
      const call = { name: file.call.name, arguments: JSON.stringify(file.call.args) };
      send({ tool_calls: [{ index: 0, id: `call_${requests.length}`, function: call }] });
    } else if (key && !ranTools && body.tools) {
      send({ reasoning_content: "The request needs a tool." });
      PLANS[key].forEach((call, index) => {
        const args = JSON.stringify(call.args);
        const half = Math.floor(args.length / 2);
        send({
          tool_calls: [
            {
              index,
              id: `call_${requests.length}_${index}`,
              function: { name: call.name, arguments: args.slice(0, half) },
            },
          ],
        });
        send({ tool_calls: [{ index, function: { arguments: args.slice(half) } }] });
      });
    } else {
      const answer = file ? file.text : key ? ANSWERS[key] : asked.includes("slow") ? `${PLAIN} `.repeat(20) : PLAIN;
      for (const word of answer.match(/\S*\s*/g).filter(Boolean)) {
        if (response.destroyed) return;
        send({ content: word });
        await wait(delay);
      }
    }
    response.write(`data: ${JSON.stringify({ choices: [], usage })}\n\n`);
    response.end("data: [DONE]\n\n");
  });
  return new Promise((resolve) => {
    server.listen(port, "127.0.0.1", () =>
      resolve({
        url: `http://127.0.0.1:${server.address().port}`,
        requests,
        cloudinary: cloudinary.state,
        posts: blogs.posts,
        sandboxes: sandboxes.state,
        github: github.state,
        close: () => {
          sandboxes.close();
          return new Promise((r) => server.close(r));
        },
      }),
    );
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const { url, close } = await startMock(Number(process.env.PORT) || 4010);
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => close().finally(() => process.exit(0)));
  console.log(`Mock Pollinations at ${url}`);
}
