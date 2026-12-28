import { ToolInputError } from "@/lib/agent/tools";
import type { RemoteTool } from "./store";

const VERSION = "2025-06-18";
const MAX_REPLY = 2_000_000;

export class NeedsSignIn extends Error {
  constructor(readonly challenge: string | null) {
    super("This server needs you to sign in.");
  }
}

interface Reply {
  id?: number;
  result?: any;
  error?: { message?: string };
}

/** A small client for remote MCP servers (streamable HTTP). It lists tools and calls them, and nothing else. */
export class McpClient {
  private session: string | null = null;
  private version = VERSION;
  private count = 0;

  constructor(
    private readonly address: string,
    private readonly token: string | undefined,
    private readonly signal: AbortSignal,
  ) {}

  private async send(message: object): Promise<Response> {
    const response = await fetch(this.address, {
      method: "POST",
      // Following a redirect would hand the token to another address.
      redirect: "manual",
      signal: this.signal,
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "User-Agent": "ElixpoChat/3.0",
        "MCP-Protocol-Version": this.version,
        ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
        ...(this.session ? { "Mcp-Session-Id": this.session } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", ...message }),
    });
    if (response.status === 401) throw new NeedsSignIn(response.headers.get("www-authenticate"));
    if (!response.ok) throw new ToolInputError(`The server answered with HTTP ${response.status}.`);
    this.session = response.headers.get("mcp-session-id") ?? this.session;
    return response;
  }

  private async request(method: string, params: object = {}): Promise<any> {
    const id = ++this.count;
    const reply = await readReply(await this.send({ id, method, params }), id);
    if (reply.error) throw new ToolInputError(String(reply.error.message ?? "The server refused.").slice(0, 500));
    return reply.result ?? {};
  }

  async connect(): Promise<{ name: string }> {
    const hello = await this.request("initialize", {
      protocolVersion: VERSION,
      capabilities: {},
      clientInfo: { name: "Elixpo Chat", version: "3.0.0" },
    });
    this.version = String(hello.protocolVersion ?? VERSION);
    const accepted = await this.send({ method: "notifications/initialized" });
    await accepted.body?.cancel();
    return { name: String(hello.serverInfo?.title ?? hello.serverInfo?.name ?? "") };
  }

  async listTools(): Promise<RemoteTool[]> {
    const tools: RemoteTool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 4; page++) {
      const result = await this.request("tools/list", cursor ? { cursor } : {});
      if (Array.isArray(result.tools)) tools.push(...result.tools);
      cursor = result.nextCursor;
      if (!cursor) break;
    }
    return tools;
  }

  async call(name: string, args: object): Promise<string> {
    const result = await this.request("tools/call", { name, arguments: args });
    const text = resultText(result);
    if (result.isError) throw new ToolInputError(text.slice(0, 1000) || "The tool failed.");
    return text;
  }
}

export function resultText(result: any): string {
  const content: any[] = Array.isArray(result.content) ? result.content : [];
  const text = content
    .map((item) => (item.type === "text" ? item.text : (item.resource?.text ?? item.uri ?? `[${item.type}]`)))
    .join("\n");
  return text || (result.structuredContent ? JSON.stringify(result.structuredContent) : "Done.");
}

/** The answer comes as JSON, or as one event in a stream that may carry others first. */
async function readReply(response: Response, id: number): Promise<Reply> {
  const reader = response.body?.getReader();
  if (!reader) throw new ToolInputError("The server sent an empty answer.");
  const streamed = (response.headers.get("content-type") ?? "").includes("text/event-stream");
  const decoder = new TextDecoder();
  let buffer = "";
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      size += value?.byteLength ?? 0;
      if (size > MAX_REPLY) throw new ToolInputError("The server's answer is too large.");
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      if (streamed) {
        const events = buffer.split(/\r?\n\r?\n/);
        buffer = done ? "" : (events.pop() ?? "");
        for (const event of events) {
          const data = event
            .split(/\r?\n/)
            .flatMap((line) => (line.startsWith("data:") ? [line.slice(5).trimStart()] : []))
            .join("\n");
          const reply = parse(data);
          if (reply?.id === id) return reply;
        }
      }
      if (done) break;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const reply = streamed ? null : parse(buffer);
  if (!reply) throw new ToolInputError("The server's answer could not be read.");
  return reply;
}

function parse(text: string): Reply | null {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
