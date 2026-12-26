import { createLixSketchMcpServer, LIXSKETCH_MCP_TOOLS, RemoteSceneStore } from "@elixpo/lixsketch/mcp";
import { createArtifact } from "@/lib/agent/artifacts";
import { type Tool, ToolInputError } from "@/lib/agent/tools";
import { HttpError } from "@/lib/server/http";
import { resultText } from "./mcp";
import { type ConnectorRow, readSecret } from "./store";

const BASE = "https://sketch.elixpo.com";

/** Clearing a canvas is left to the person, and checking one is part of every change. */
const HIDDEN = new Set(["canvas_new", "canvas_validate"]);

const store = (workspaceId: string, token: string, encryptionKey: string) =>
  new RemoteSceneStore({
    baseUrl: BASE,
    workspaceId,
    token,
    encryptionKey,
    // A plain reference to fetch loses its `this` in a Worker.
    fetchImpl: ((input: RequestInfo, init?: RequestInit) => {
      const { cache: _, ...rest } = init ?? {};
      return fetch(input, { ...rest, signal: AbortSignal.timeout(20_000) });
    }) as typeof fetch,
  });

/** Reads the workspace, token and key out of the configuration LixSketch gives the person to copy. */
export function parseSketchConfig(text: string) {
  const workspaceId = /"?--workspace"?\s*,?\s*"?([\w-]{4,128})/.exec(text)?.[1];
  const token = /lixmcp_[\w-]{20,}/.exec(text)?.[0];
  const key = /LIXSKETCH_ENCRYPTION_KEY"?\s*[:=]\s*"?([\w-]{43})/.exec(text)?.[1];
  if (!workspaceId || !token || !key) {
    throw new HttpError(
      400,
      "Paste the whole configuration that LixSketch shows after you create access.",
      "bad_config",
    );
  }
  return { workspaceId, token, key };
}

export async function openCanvas(config: ReturnType<typeof parseSketchConfig>): Promise<string> {
  try {
    const scene = await store(config.workspaceId, config.token, config.key).read();
    return scene.name || "Untitled canvas";
  } catch (error) {
    console.error("Opening a LixSketch canvas failed", error);
    throw new HttpError(400, "LixSketch did not open that canvas. The access may have expired.", "refused");
  }
}

export function sketchTools(row: ConnectorRow, prefix: string): Tool[] {
  return LIXSKETCH_MCP_TOOLS.filter((tool) => !HIDDEN.has(tool.name)).map((tool): Tool => {
    const reads = tool.annotations?.readOnlyHint === true;
    return {
      name: `${prefix}__${tool.name}`,
      description: `${tool.description} Canvas: ${row.name}.`,
      parameters: tool.inputSchema as Record<string, unknown>,
      parallel: reads,
      detail: (a) => String(a.query ?? a.slug ?? row.name),
      asks: reads
        ? undefined
        : async (args) =>
            args.dryRun === true
              ? null
              : {
                  title: `Change “${row.name}” in LixSketch?`,
                  text: describe(args),
                  action: "Change canvas",
                  always: true,
                },
      async run(args, ctx) {
        const secret = await readSecret(row);
        if (secret.type !== "sketch") throw new ToolInputError("Connect this canvas again in Settings.");
        const server = createLixSketchMcpServer({ store: store(row.address, secret.token, secret.key) });
        const result = await server.callTool(tool.name, args);
        const text = resultText(result);
        if (result.isError) throw new ToolInputError(text.slice(0, 1000));
        if (tool.name !== "canvas_preview") return { output: text };
        const artifact = await createArtifact({
          userId: ctx.userId,
          conversationId: ctx.conversationId,
          title: row.name,
          kind: "svg",
          language: null,
          content: String((result.structuredContent as { svg?: string })?.svg ?? text),
        });
        return {
          output: `The user can see the preview beside the chat (artifact ${artifact.id}).\n${text.slice(0, 12_000)}`,
          events: [{ type: "artifact", artifact }],
        };
      },
    };
  });
}

function describe(args: Record<string, unknown>): string {
  if (typeof args.source === "string") return args.source.slice(0, 600);
  if (typeof args.slug === "string") return `Insert the template ${args.slug}`;
  if (!Array.isArray(args.operations)) return "";
  const counts = new Map<string, number>();
  for (const { op } of args.operations) counts.set(String(op), (counts.get(String(op)) ?? 0) + 1);
  return [...counts].map(([op, n]) => `${op.replaceAll("_", " ")}: ${n}`).join("\n");
}
