/**
 * Stand-ins for the sandbox service, the Crumb release and GitHub, used by the
 * mock server. A "sandbox" is a folder in the temporary directory and commands
 * really run there with bash, so the app's own scripts are tested. It is for
 * this machine only: every call needs a header that a web page cannot send.
 */
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { gzipSync } from "node:zlib";

/** Speaks like `crumb exec --stream-json` in v1.9.0. The request picks what it does. */
const CRUMB = `#!/usr/bin/env node
const fs = require("fs");
const args = process.argv.slice(2);
if (args[0] !== "exec") { console.log("crumb 1.9.0"); process.exit(0); }
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : "");
const request = args.slice(args.indexOf("--") + 1).join(" ").toLowerCase();
const say = (event) => fs.writeSync(1, JSON.stringify(event) + "\\n");
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const tool = async (name, detail, work) => {
  say({ type: "tool_started", name, detail });
  await wait(40);
  const change = work ? work() : null;
  say({ name, success: change !== false, type: "tool_finished" });
  say({ bytes: 40, name, type: "tool_output" });
  if (change) say({ ...change, type: "file_changed" });
};
const speak = async (text) => { for (const word of text.match(/\\S+\\s*/g)) { say({ type: "text", text: word }); await wait(8); } };
const change = (path, text) => () => { fs.mkdirSync(require("path").dirname(path), { recursive: true }); fs.writeFileSync(path, text); return { path, additions: text.split("\\n").length - 1, deletions: 0 }; };
(async () => {
  const session = option("--resume") || "crumb-1-" + Date.now();
  const log = ".crumb/sessions/crumb/" + session + "/log";
  if (option("--resume") && !fs.existsSync(log)) { console.error("Error: session could not be resumed"); process.exit(1); }
  say({ type: "started" });
  if (request.includes("crash")) { console.error("Error: cannot reach the model with " + process.env.CRUMB_EXEC_API_KEY); process.exit(1); }
  const reply = await fetch(process.env.CRUMB_EXEC_BASE_URL + "/chat/completions", {
    method: "POST",
    headers: { Authorization: "Bearer " + process.env.CRUMB_EXEC_API_KEY, "Content-Type": "application/json" },
    body: JSON.stringify({ model: option("--model").replace("exec/", ""), stream: true, messages: [{ role: "user", content: request }] }),
  }).catch(() => null);
  if (!reply?.ok) { const reason = reply ? "HTTP " + reply.status : "no answer"; say({ type: "failed", reason }); console.error("Error: " + reason); process.exit(1); }
  await reply.text();
  say({ type: "reasoning", text: "I should look at the project first." });
  if (option("--resume")) await speak("Picking up where we left off. ");
  await speak("I will read the project before changing it. ");
  await tool("list_directory", ".");
  if (request.includes("slow")) for (let n = 1; n < 600; n++) { await tool("run_shell", "sleep " + n); await wait(150); }
  if (request.includes("token")) await tool("run_shell", "echo " + process.env.CRUMB_EXEC_API_KEY + " github_pat_11AAAAAAAAAAAAAAAAAAAAAA");
  const readOnly = option("--approvals") === "always-ask";
  if (!readOnly) {
    const old = fs.existsSync("README.md") ? fs.readFileSync("README.md", "utf8") : "# Project\\n";
    await tool("edit_file", "README.md", change("README.md", old.replace("# Demo", "# Demo greeter") + "\\nRun \`node src/greet.js\` to say hello.\\n"));
    await tool("write_file", "src/greet.js", change("src/greet.js", "const name = process.argv[2] ?? \\"world\\";\\n\\nconsole.log(\`Hello, \${name}!\`);\\n// <script>alert(1)</script>\\n"));
    if (option("--resume")) await tool("write_file", "test/greet.test.js", change("test/greet.test.js", "// checks the greeting\\n"));
    if (fs.existsSync("old.txt")) fs.unlinkSync("old.txt");
    await tool("run_shell", "node src/greet.js");
  }
  await tool("read_file", "missing.txt", () => false);
  await speak("A first draft of the answer.");
  say({ type: "usage", input_tokens: 900, output_tokens: 120 });
  say({ type: "text_revised" });
  const answer = readOnly ? "I looked around and changed nothing." : "The project now greets people by name.\\n\\n- **README.md** says how to run it\\n- **src/greet.js** prints the greeting\\n\\nI ran it once and it printed \`Hello, world!\`";
  await speak(answer);
  fs.mkdirSync(require("path").dirname(log), { recursive: true });
  fs.appendFileSync(log, request + "\\n");
  say({ reason: "stop", type: "completed" });
  say({ finish_reason: "stop", response: answer, session_id: session, type: "result", usage: { input_tokens: 900, output_tokens: 120 } });
})();
`;

function tar(name, text) {
  const body = Buffer.from(text);
  const header = Buffer.alloc(512);
  const put = (value, at) => header.write(value, at);
  put(name, 0);
  put("0000755\0", 100);
  put("0000000\0", 108);
  put("0000000\0", 116);
  put(`${body.length.toString(8).padStart(11, "0")}\0`, 124);
  put("00000000000\0", 136);
  put("        0", 148);
  put("ustar\x0000", 257);
  put(
    `${[...header]
      .reduce((sum, byte) => sum + byte, 0)
      .toString(8)
      .padStart(6, "0")}\0 `,
    148,
  );
  return Buffer.concat([header, body, Buffer.alloc((512 - (body.length % 512)) % 512), Buffer.alloc(1024)]);
}
const release = gzipSync(tar("./crumb", CRUMB));
export const RELEASE_SHA256 = createHash("sha256").update(release).digest("hex");
export const RELEASE_PATH = "/crumb/crumb-linux-x86_64.tar.gz";

const git = (folder, ...args) =>
  execFileSync("git", ["-c", "user.name=Demo", "-c", "user.email=demo@example.com", ...args], {
    cwd: folder,
    stdio: ["ignore", "pipe", "pipe"],
  })
    .toString()
    .trim();

/** A folder of bare repositories that stands for github.com. */
function makeRepositories(root) {
  const work = join(root, "seed");
  mkdirSync(work, { recursive: true });
  writeFileSync(join(work, "README.md"), "# Demo\n\nA small project.\n");
  writeFileSync(join(work, "package.json"), '{\n  "name": "demo"\n}\n');
  writeFileSync(join(work, "old.txt"), "Not needed any more.\n");
  git(work, "init", "-q", "-b", "main");
  git(work, "add", ".");
  git(work, "commit", "-qm", "First version");
  const bare = join(root, "github", "elixpo", "demo.git");
  mkdirSync(dirname(bare), { recursive: true });
  git(root, "clone", "-q", "--bare", work, bare);
  return { sha: git(work, "rev-parse", "HEAD"), work };
}

const CREATE_FIELDS = new Set([
  "templateID",
  "timeout",
  "autoPause",
  "metadata",
  "network",
  "allow_internet_access",
  "envVars",
]);

export function mockSandboxes() {
  const root = mkdtempSync(join(tmpdir(), "elixpo-sandbox-"));
  const demo = makeRepositories(root);
  const state = {
    root,
    demo,
    machines: new Map(),
    /** Every machine ever made, to check what became of it. */
    made: [],
    killed: [],
    paused: [],
    commands: [],
    /** Set to refuse new ones as the provider does when all are in use. */
    full: 0,
    /** A piece of a command. The next command with it answers as a broken sandbox does. */
    breakOn: "",
  };

  const endProcesses = (id) => {
    for (const pid of readdirSync("/proc").filter((name) => /^\d+$/.test(name))) {
      try {
        if (readFileSync(`/proc/${pid}/environ`, "utf8").includes(`MOCK_SANDBOX=${id}\0`)) {
          process.kill(Number(pid), "SIGKILL");
        }
      } catch {
        // It ended, or it is not ours.
      }
    }
  };
  const remove = (id) => {
    const machine = state.machines.get(id);
    if (!machine) return false;
    endProcesses(id);
    state.machines.delete(id);
    state.killed.push(id);
    rmSync(machine.home, { recursive: true, force: true, maxRetries: 3 });
    return true;
  };
  const describe = (machine) => ({
    sandboxID: machine.id,
    templateID: machine.templateID,
    clientID: "mock",
    envdVersion: "0.6.0",
    envdAccessToken: machine.token,
    trafficAccessToken: machine.traffic,
    domain: "pollinations.app",
    cpuCount: 2,
    memoryMB: 2048,
  });

  const create = (body) => {
    const unknown = Object.keys(body).filter((key) => !CREATE_FIELDS.has(key));
    if (unknown.length || !body.templateID)
      return Response.json({ code: 400, message: String(unknown) }, { status: 400 });
    if (state.full > 0) {
      state.full--;
      return Response.json({ code: 429, message: "limit" }, { status: 429 });
    }
    const id = `mock${randomBytes(6).toString("hex")}`;
    const home = join(root, id);
    mkdirSync(home);
    writeFileSync(join(home, ".bash_profile"), `export PATH=${JSON.stringify(process.env.PATH)}\n`);
    writeFileSync(
      join(home, ".gitconfig"),
      `[url "file://${join(root, "github")}/"]\n\tinsteadOf = https://github.com/\n[safe]\n\tdirectory = *\n`,
    );
    const machine = {
      id,
      home,
      ...body,
      token: randomBytes(12).toString("hex"),
      traffic: randomBytes(12).toString("hex"),
      state: "running",
      startedAt: new Date().toISOString(),
      timeouts: [body.timeout],
    };
    state.machines.set(id, machine);
    state.made.push(machine);
    return Response.json(describe(machine), { status: 201 });
  };

  const manage = (request, path, body, query) => {
    if (!request.headers.authorization?.startsWith("Bearer ")) return new Response("", { status: 401 });
    if (path === "/v2/sandboxes" && request.method === "POST") return create(body);
    if (path === "/v2/sandboxes") {
      const wanted = [...new URLSearchParams(query.get("metadata") ?? "")];
      return Response.json(
        [...state.machines.values()]
          .filter((m) => wanted.every(([key, value]) => m.metadata?.[key] === value))
          .map(({ id, startedAt, metadata }) => ({ sandboxID: id, startedAt, metadata, state: "running" })),
      );
    }
    const [, id, action] = /^(?:\/v2)?\/sandboxes\/([\w-]+)(?:\/(\w+))?$/.exec(path) ?? [];
    const machine = state.machines.get(id);
    if (!machine) return Response.json({ code: 404, message: "not found" }, { status: 404 });
    if (request.method === "DELETE") {
      remove(id);
      return new Response(null, { status: 204 });
    }
    if (action === "pause") {
      if (machine.state === "paused") return Response.json({ code: 409 }, { status: 409 });
      machine.state = "paused";
      state.paused.push(id);
      return new Response(null, { status: 204 });
    }
    if (action === "timeout") {
      machine.timeouts.push(body.timeout);
      return new Response(null, { status: 204 });
    }
    if (action === "connect") {
      const woken = machine.state === "paused";
      machine.state = "running";
      machine.timeouts.push(body.timeout);
      return Response.json(describe(machine), { status: woken ? 201 : 200 });
    }
    return Response.json(describe(machine));
  };

  const start = async (machine, raw, response) => {
    const { process: wanted } = JSON.parse(raw.subarray(5, 5 + raw.readUInt32BE(1)));
    const command = wanted.args.at(-1);
    state.commands.push({ id: machine.id, command, envs: wanted.envs });
    const frame = (message, flags = 0) => {
      const body = Buffer.from(JSON.stringify(message));
      const head = Buffer.alloc(5);
      head.writeUInt8(flags, 0);
      head.writeUInt32BE(body.length, 1);
      if (!response.destroyed) response.write(Buffer.concat([head, body]));
    };
    if (state.breakOn && command.includes(state.breakOn)) {
      state.breakOn = "";
      response.writeHead(502, { "Content-Type": "application/json" });
      return response.end('{"message":"The sandbox was not found"}');
    }
    response.writeHead(200, { "Content-Type": "application/connect+json" });
    const child = spawn(wanted.cmd, wanted.args, {
      cwd: machine.home,
      env: { HOME: machine.home, LANG: "C.UTF-8", MOCK_SANDBOX: machine.id, ...wanted.envs },
      stdio: ["ignore", "pipe", "pipe"],
    });
    frame({ event: { start: { pid: child.pid } } });
    child.stdout.on("data", (data) => frame({ event: { data: { stdout: data.toString("base64") } } }));
    child.stderr.on("data", (data) => frame({ event: { data: { stderr: data.toString("base64") } } }));
    response.on("close", () => child.exitCode === null && child.kill("SIGKILL"));
    await new Promise((done) => child.on("close", done));
    const code = child.exitCode ?? -1;
    frame({
      event: { end: { ...(code ? { exitCode: code } : {}), exited: code >= 0, status: `exit status ${code}` } },
    });
    frame({}, 2);
    response.end();
  };

  /** Returns true when the request was for a sandbox and has been answered. */
  const handle = async (request, raw, response) => {
    const url = new URL(request.url, "http://mock");
    const answer = async (result) => {
      response.writeHead(result.status, Object.fromEntries(result.headers));
      response.end(Buffer.from(await result.arrayBuffer()));
      return true;
    };
    if (url.pathname === RELEASE_PATH) {
      response.writeHead(200, { "Content-Type": "application/gzip" });
      response.end(release);
      return true;
    }
    if (url.pathname.startsWith("/alpha/e2b")) {
      const body = raw.length ? JSON.parse(raw) : {};
      return answer(manage(request, url.pathname.slice("/alpha/e2b".length), body, url.searchParams));
    }
    const isFile = url.pathname === "/files";
    if (!isFile && url.pathname !== "/process.Process/Start") return false;
    const machine = state.machines.get(request.headers["e2b-sandbox-id"]);
    if (machine?.state !== "running") return answer(Response.json({ message: "gone" }, { status: 502 }));
    const known =
      request.headers["x-access-token"] === machine.token &&
      request.headers["e2b-traffic-access-token"] === machine.traffic &&
      request.headers["e2b-sandbox-port"] === "49983";
    if (!known) return answer(Response.json({ code: 401, message: "unauthorized" }, { status: 401 }));
    if (!isFile) {
      await start(machine, raw, response);
      return true;
    }
    const path = resolve(machine.home, url.searchParams.get("path"));
    if (!path.startsWith(`${machine.home}/`)) return answer(Response.json({ code: 400 }, { status: 400 }));
    if (request.method === "GET") {
      if (!existsSync(path)) return answer(Response.json({ code: 404 }, { status: 404 }));
      return answer(new Response(readFileSync(path)));
    }
    const form = await new Response(raw, { headers: { "Content-Type": request.headers["content-type"] } }).formData();
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, Buffer.from(await form.get("file").arrayBuffer()));
    return answer(Response.json([{ name: path.split("/").pop(), path, type: "file" }]));
  };

  const close = () => {
    for (const id of [...state.machines.keys()]) remove(id);
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  };
  return { state, handle, close };
}

export const GITHUB_TOKEN = "github_pat_11GOODGOODGOODGOODGOOD";

/** The parts of GitHub's API that code sessions use, under /github. */
export function mockGithub(demo) {
  const state = { blobs: [], trees: [], commits: [], refs: new Map(), pulls: [], headers: [] };
  const sha = (value) => createHash("sha1").update(JSON.stringify(value)).digest("hex");
  const handle = (request, body) => {
    const url = new URL(request.url, "http://mock");
    if (!url.pathname.startsWith("/github/")) return null;
    const path = url.pathname.slice("/github".length);
    const answer = (data, status = 200) => Response.json(data, { status });
    if (request.headers.authorization !== `Bearer ${GITHUB_TOKEN}`) return answer({ message: "Bad credentials" }, 401);
    if (path === "/user") return answer({ login: "octo" });
    const repo = (name, hidden) => ({
      full_name: `elixpo/${name}`,
      private: hidden,
      default_branch: "main",
      pushed_at: "2026-12-20T10:00:00Z",
      description: hidden ? "The part nobody sees" : "A small project",
      permissions: { push: true },
      size: 12,
    });
    if (path === "/user/repos") return answer([repo("demo", false), repo("secret", true)]);
    const [, name, rest] = /^\/repos\/elixpo\/(demo|secret)(\/.*)?$/.exec(path) ?? [];
    if (!name) return answer({ message: "Not Found" }, 404);
    if (!rest) return answer(repo(name, name === "secret"));
    if (rest.startsWith("/commits/")) return answer({ sha: demo.sha, commit: { tree: { sha: "basetree" } } });
    if (rest.startsWith("/tarball/")) {
      return new Response(
        execFileSync("git", ["archive", "--format=tar.gz", "--prefix=elixpo-secret-abc/", "HEAD"], { cwd: demo.work }),
      );
    }
    if (rest === "/git/blobs") {
      state.blobs.push(body);
      return answer({ sha: sha(body) }, 201);
    }
    if (rest === "/git/trees") {
      state.trees.push(body);
      return answer({ sha: sha(body) }, 201);
    }
    if (rest === "/git/commits") {
      state.commits.push(body);
      return answer({ sha: sha(body) }, 201);
    }
    if (rest === "/git/refs") {
      if (state.refs.has(body.ref)) return answer({ message: "Reference already exists" }, 422);
      state.refs.set(body.ref, body.sha);
      return answer({ ref: body.ref }, 201);
    }
    if (rest.startsWith("/git/refs/heads/") && request.method === "PATCH") {
      state.refs.set(rest.slice("/git/".length), body.sha);
      return answer({});
    }
    if (rest === "/pulls") {
      state.pulls.push(body);
      return answer({ html_url: `https://github.com/elixpo/${name}/pull/${state.pulls.length}` }, 201);
    }
    return answer({ message: "Not Found" }, 404);
  };
  return { state, handle };
}
