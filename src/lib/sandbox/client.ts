import { getEnv } from "@/lib/server/env";
import { HttpError } from "@/lib/server/http";

/**
 * E2B sandboxes, rented through Pollinations with the platform key.
 * Management calls go to /alpha/e2b (https://gen.pollinations.ai/openapi.json).
 * Files and commands go to the daemon inside the sandbox on port 49983, with a
 * token of its own (https://docs.e2b.dev/api-reference).
 */

const DAEMON_PORT = 49983;
/** The user of E2B's own templates. */
const USER = "user";

export class SandboxError extends HttpError {
  constructor(
    /** What the service answered. 0 when it did not answer. */
    readonly answered: number,
    message = "The sandbox had a problem. Try again.",
    code = "sandbox_failed",
  ) {
    super(code === "sandboxes_busy" ? 503 : 502, message, code);
  }
  /** The sandbox does not exist any more. */
  get gone(): boolean {
    return this.answered === 404 || this.answered === 410;
  }
}

export interface Network {
  /** Host names that may be reached. Everything else is refused. */
  allow: string[];
}

export interface Machine {
  id: string;
  domain: string;
  token: string;
  /** Opens the sandbox's ports, which answer nobody else. */
  traffic?: string;
  /** Pollen a second. */
  rate: number;
}

const VCPU_SECOND = 0.0000035;
const GIB_SECOND = 0.000001125;
export const rateFor = (cpus: number, memoryMb: number) => cpus * VCPU_SECOND + (memoryMb / 1024) * GIB_SECOND;

/** On only when switched on, because the Pollinations key needs a permission of its own. */
export async function sandboxesOn(): Promise<boolean> {
  return (await getEnv()).SANDBOXES === "on";
}

async function call(path: string, init: { method: string; body?: unknown; signal?: AbortSignal }): Promise<Response> {
  const env = await getEnv();
  const base = env.POLLINATIONS_BASE_URL || "https://gen.pollinations.ai";
  let response: Response;
  try {
    response = await fetch(`${base}/alpha/e2b${path}`, {
      method: init.method,
      headers: {
        Authorization: `Bearer ${env.POLLINATIONS_API_KEY ?? ""}`,
        ...(init.body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: AbortSignal.any([AbortSignal.timeout(60_000), ...(init.signal ? [init.signal] : [])]),
    });
  } catch (error) {
    init.signal?.throwIfAborted();
    console.error(`Sandbox ${init.method} ${path.slice(0, 40)} did not answer`, error);
    throw new SandboxError(0);
  }
  if (response.ok) return response;
  const body = await response.text().catch(() => "");
  // A sandbox that has gone is an ordinary answer for the callers that ask.
  if (response.status !== 404) {
    console.error(`Sandbox ${init.method} ${path.slice(0, 40)}: HTTP ${response.status} ${body.slice(0, 300)}`);
  }
  if (response.status === 429) {
    throw new SandboxError(429, "All sandboxes are in use right now. Try again in a few minutes.", "sandboxes_busy");
  }
  if ([401, 402, 403].includes(response.status)) {
    throw new SandboxError(response.status, "Sandboxes are not available right now.", "sandbox_unavailable");
  }
  throw new SandboxError(response.status);
}

interface Described {
  sandboxID?: unknown;
  domain?: unknown;
  envdAccessToken?: unknown;
  trafficAccessToken?: unknown;
  cpuCount?: unknown;
  memoryMB?: unknown;
}

const HOSTS = /^([a-z0-9-]+\.)*(pollinations\.app|e2b\.app|e2b\.dev)$/;

async function machineFrom(answer: Described): Promise<Machine> {
  const id = answer.sandboxID;
  if (typeof id !== "string" || !/^[\w-]{1,100}$/.test(id)) throw new SandboxError(0);
  let found = answer;
  if (typeof found.envdAccessToken !== "string" || typeof found.memoryMB !== "number") {
    found = { ...found, ...((await (await call(`/sandboxes/${id}`, { method: "GET" })).json()) as Described) };
  }
  const domain = typeof found.domain === "string" ? found.domain.toLowerCase() : "pollinations.app";
  // The token goes to this host, so it must be one of the provider's.
  if (typeof found.envdAccessToken !== "string" || !HOSTS.test(domain)) throw new SandboxError(0);
  const cpus = typeof found.cpuCount === "number" ? found.cpuCount : 2;
  const memory = typeof found.memoryMB === "number" ? found.memoryMB : 2048;
  const traffic = typeof found.trafficAccessToken === "string" ? found.trafficAccessToken : undefined;
  return { id, domain, token: found.envdAccessToken, traffic, rate: rateFor(cpus, memory) };
}

export async function createSandbox(options: {
  template: string;
  timeout: number;
  /** null means no internet at all. */
  network: Network | null;
  /** Keep it asleep when its time is up, instead of deleting it. */
  keep: boolean;
  metadata: Record<string, string>;
}): Promise<Machine> {
  const response = await call("/v2/sandboxes", {
    method: "POST",
    body: {
      templateID: options.template,
      timeout: options.timeout,
      autoPause: options.keep,
      metadata: options.metadata,
      // Without this, anyone who learned the id could reach a server started inside.
      network: {
        allowPublicTraffic: false,
        ...(options.network ? { allowOut: options.network.allow, denyOut: ["0.0.0.0/0"] } : {}),
      },
      ...(options.network ? {} : { allow_internet_access: false }),
    },
  });
  const answer = (await response.json()) as Described;
  try {
    return await machineFrom(answer);
  } catch (error) {
    if (typeof answer.sandboxID === "string") await killSandbox(answer.sandboxID).catch(() => {});
    throw error;
  }
}

/** Opens a sandbox, waking it if it is asleep, and gives it at least `timeout` more seconds. */
export async function connectSandbox(id: string, timeout: number): Promise<Machine> {
  const response = await call(`/v2/sandboxes/${encodeURIComponent(id)}/connect`, { method: "POST", body: { timeout } });
  return machineFrom({ sandboxID: id, ...((await response.json()) as Described) });
}

export async function setSandboxTimeout(id: string, timeout: number): Promise<void> {
  await call(`/sandboxes/${encodeURIComponent(id)}/timeout`, { method: "POST", body: { timeout } });
}

export async function pauseSandbox(id: string): Promise<void> {
  try {
    await call(`/sandboxes/${encodeURIComponent(id)}/pause`, { method: "POST", body: {} });
  } catch (error) {
    // 409: it is asleep already.
    if (!(error instanceof SandboxError && error.answered === 409)) throw error;
  }
}

/** Deletes a sandbox. One that is already gone counts as done. */
export async function killSandbox(id: string): Promise<void> {
  try {
    await call(`/sandboxes/${encodeURIComponent(id)}`, { method: "DELETE" });
  } catch (error) {
    if (!(error instanceof SandboxError && error.gone)) throw error;
  }
}

export interface ListedSandbox {
  sandboxID: string;
  startedAt: string;
  metadata?: Record<string, string>;
}

export async function listSandboxes(metadata: Record<string, string>): Promise<ListedSandbox[]> {
  const query = new URLSearchParams({ metadata: new URLSearchParams(metadata).toString(), limit: "100" });
  const answer = await (await call(`/v2/sandboxes?${query}`, { method: "GET" })).json();
  const rows = Array.isArray(answer) ? (answer as ListedSandbox[]) : [];
  // The filter is applied here too: what is listed may be deleted.
  return rows.filter((row) => Object.entries(metadata).every(([key, value]) => row.metadata?.[key] === value));
}

async function daemon(machine: Machine, path: string, init: RequestInit): Promise<Response> {
  const base = (await getEnv()).SANDBOX_BASE_URL || `https://${DAEMON_PORT}-${machine.id}.${machine.domain}`;
  const headers = new Headers(init.headers);
  headers.set("X-Access-Token", machine.token);
  if (machine.traffic) headers.set("e2b-traffic-access-token", machine.traffic);
  headers.set("Authorization", `Basic ${btoa(`${USER}:`)}`);
  headers.set("E2b-Sandbox-Id", machine.id);
  headers.set("E2b-Sandbox-Port", String(DAEMON_PORT));
  let response: Response;
  try {
    response = await fetch(`${base}${path}`, { ...init, headers });
  } catch (error) {
    init.signal?.throwIfAborted();
    console.error("The sandbox did not answer", error);
    throw new SandboxError(0);
  }
  if (response.ok) return response;
  const body = await response.text().catch(() => "");
  console.error(`Sandbox daemon ${path.split("?")[0]}: HTTP ${response.status} ${body.slice(0, 200)}`);
  throw new SandboxError(response.status);
}

const fileQuery = (path: string) => new URLSearchParams({ path, username: USER });

/** Writes a file. A relative path starts at the home folder, and missing folders are made. */
export async function writeFile(machine: Machine, path: string, contents: BlobPart): Promise<void> {
  const form = new FormData();
  form.set("file", new Blob([contents]), path.split("/").pop() || "file");
  await daemon(machine, `/files?${fileQuery(path)}`, {
    method: "POST",
    body: form,
    signal: AbortSignal.timeout(120_000),
  });
}

/** Opens a file. The body is what a program in the sandbox left there, so it is untrusted. */
export async function openFile(machine: Machine, path: string): Promise<Response> {
  return daemon(machine, `/files?${fileQuery(path)}`, { method: "GET", headers: { "Accept-Encoding": "identity" } });
}

export async function readFile(machine: Machine, path: string, max: number): Promise<Uint8Array<ArrayBuffer>> {
  const response = await openFile(machine, path);
  const reader = (response.body as ReadableStream<Uint8Array> | null)?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      throw new HttpError(413, "That file is too large.", "too_large");
    }
    chunks.push(value);
  }
  return join(chunks, size);
}

function join(chunks: Uint8Array[], size: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}

export interface Ran {
  /** null when the command was still running at the time limit. */
  exitCode: number | null;
  stdout: Uint8Array<ArrayBuffer>;
  stderr: string;
}

const MAX_FRAME = 16 * 1024 * 1024;

/** Splits a Connect stream into its messages: one flag byte, four length bytes, then JSON. */
export async function* readFrames(body: ReadableStream<Uint8Array>): AsyncGenerator<{ last: boolean; message: any }> {
  const reader = body.getReader();
  let buffer = new Uint8Array(0);
  try {
    while (true) {
      while (buffer.length >= 5) {
        const length = new DataView(buffer.buffer, buffer.byteOffset).getUint32(1);
        if (length > MAX_FRAME) throw new SandboxError(0);
        if (buffer.length < 5 + length) break;
        const last = (buffer[0] & 2) !== 0;
        yield { last, message: JSON.parse(new TextDecoder().decode(buffer.subarray(5, 5 + length)) || "{}") };
        buffer = buffer.slice(5 + length);
        if (last) return;
      }
      const { done, value } = await reader.read();
      if (done) return;
      buffer = join([buffer, value], buffer.length + value.length);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

const fromBase64 = (value: string) => Uint8Array.from(atob(value), (c) => c.charCodeAt(0));

/** Runs a bash command and waits for it. Output past `maxOutput` bytes is dropped. */
export async function run(
  machine: Machine,
  command: string,
  options: { envs?: Record<string, string>; timeoutMs?: number; maxOutput?: number; signal?: AbortSignal } = {},
): Promise<Ran> {
  const { timeoutMs = 60_000, maxOutput = 1_000_000 } = options;
  const request = new TextEncoder().encode(
    JSON.stringify({
      process: { cmd: "/bin/bash", args: ["-l", "-c", command], envs: options.envs ?? {} },
      stdin: false,
    }),
  );
  const framed = new Uint8Array(5 + request.length);
  new DataView(framed.buffer).setUint32(1, request.length);
  framed.set(request, 5);
  const limit = AbortSignal.timeout(timeoutMs + 5000);
  const signal = options.signal ? AbortSignal.any([options.signal, limit]) : limit;
  const out: Uint8Array[] = [];
  const problems: Uint8Array[] = [];
  let size = 0;
  let noise = 0;
  let exitCode: number | null = null;
  try {
    const response = await daemon(machine, "/process.Process/Start", {
      method: "POST",
      headers: {
        "Content-Type": "application/connect+json",
        "Connect-Protocol-Version": "1",
        "Connect-Timeout-Ms": String(timeoutMs),
      },
      body: framed,
      signal,
    });
    for await (const { last, message } of readFrames(response.body as ReadableStream<Uint8Array>)) {
      if (last && message.error) {
        if (message.error.code === "deadline_exceeded") break;
        console.error("Sandbox command failed to start", String(message.error.code));
        throw new SandboxError(message.error.code === "not_found" ? 404 : 0);
      }
      const event = message.event ?? {};
      if (event.data?.stdout && size < maxOutput) {
        const bytes = fromBase64(event.data.stdout).subarray(0, maxOutput - size);
        size += bytes.length;
        out.push(bytes);
      }
      if (event.data?.stderr && noise < 20_000) {
        const bytes = fromBase64(event.data.stderr).subarray(0, 20_000 - noise);
        noise += bytes.length;
        problems.push(bytes);
      }
      // Zero is left out of the message, as protobuf JSON does.
      if (event.end) exitCode = event.end.exitCode ?? (event.end.exited === false ? -1 : 0);
    }
  } catch (error) {
    options.signal?.throwIfAborted();
    if (!limit.aborted) throw error instanceof HttpError ? error : new SandboxError(0);
  }
  return { exitCode, stdout: join(out, size), stderr: new TextDecoder().decode(join(problems, noise)) };
}

export const textOf = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

/** Quotes one word for bash. */
export const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
