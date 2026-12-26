import { nanoid } from "nanoid";
import type { Plan } from "@/lib/billing/plans";
import { recordUsage, requireCredits } from "@/lib/billing/usage";
import { modelsForTask } from "@/lib/models/registry";
import { getDb } from "@/lib/server/env";
import { HttpError } from "@/lib/server/http";
import { assetRef } from "@/lib/server/storage";
import { ARTIFACT_KINDS, createArtifact, getArtifact, updateArtifact } from "./artifacts";
import type { AgentEvent, ArtifactRef, Source } from "./events";
import {
  type Aspect,
  isAspect,
  type MadeAsset,
  type MediaContext,
  makeEdit,
  makeImage,
  makeMusic,
  makeSpeech,
  makeVideo,
} from "./media";
import { complete, type ToolSchema, withFallback } from "./pollinations";
import { pythonTool } from "./python";
import { readPage } from "./web";

export interface ToolContext extends MediaContext {
  conversationId: string;
  runId: string;
  plan: Plan;
  signal: AbortSignal;
  memoryEnabled: boolean;
  /**
   * Addresses the user wrote or a search or page returned. read_page opens only
   * these, so text on a hostile page cannot make the agent send private details
   * out inside a made-up address.
   */
  knownUrls: Set<string>;
  addCredits: (credits: number) => void;
  /** Whether programs can be run in a sandbox here. */
  sandboxes?: boolean;
  /** Tools of the apps the person has connected. */
  connected?: Tool[];
  timeZone?: string;
  /** A scheduled task: a tool that has to ask is refused. */
  unattended?: boolean;
  temporary?: boolean;
}

type Args = Record<string, unknown>;

export interface ToolResult {
  output: string;
  note?: string;
  sources?: Source[];
  events?: AgentEvent[];
  /** What a program printed, shown in the step. */
  printed?: string;
}

/** What the person is asked before a tool changes something outside this app. */
export interface Ask {
  title: string;
  text: string;
  action: string;
  /** Whether "always for this chat" is offered. */
  always: boolean;
}

export interface Tool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  /** Independent tools in one step run together; the rest run in order. */
  parallel: boolean;
  detail: (args: Args) => string;
  /** The program about to run, shown in the step. */
  code?: (args: Args) => string;
  /** Returns the question to ask before running, or null when none is needed. */
  asks?: (args: Args, ctx: ToolContext) => Promise<Ask | null>;
  available?: (ctx: ToolContext) => boolean;
  run: (args: Args, ctx: ToolContext) => Promise<ToolResult>;
}

/** Bad arguments. The message goes back to the model so it can correct the call. */
export class ToolInputError extends HttpError {
  constructor(message: string) {
    super(400, message, "bad_input");
  }
}

export function str(args: Args, key: string, max: number, required = true): string {
  const value = typeof args[key] === "string" ? (args[key] as string).trim() : "";
  if (required && !value) throw new ToolInputError(`${key} is required.`);
  if (value.length > max) throw new ToolInputError(`${key} is longer than ${max} characters.`);
  return value;
}

const num = (args: Args, key: string, fallback: number) =>
  typeof args[key] === "number" && Number.isFinite(args[key]) ? (args[key] as number) : fallback;

const aspect = (args: Args): Aspect => (isAspect(args.aspect) ? args.aspect : "square");

export const object = (properties: Record<string, unknown>, required: string[]) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});

const ASPECT_SCHEMA = { type: "string", enum: ["square", "landscape", "portrait"] };

export const URL_PATTERN = /https?:\/\/[^\s<>"'`)\]}]+/g;
export const normaliseUrl = (value: string) => value.replace(/[.,;:!?]+$/, "").replace(/#.*$/, "");

export function learnUrls(text: string, known: Set<string>) {
  for (const match of text.match(URL_PATTERN) ?? []) known.add(normaliseUrl(match));
}

function hostTitle(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

function made(result: MadeAsset, ctx: ToolContext, what: string): ToolResult {
  ctx.addCredits(result.credits);
  const asset = assetRef(result.row);
  return {
    output: `Created ${what} with asset_id ${asset.id}. The user can already see it; do not repeat it as a link.`,
    events: [{ type: "asset", asset }],
  };
}

function shown(artifact: ArtifactRef, verb: string): ToolResult {
  return {
    output: `${verb} artifact ${artifact.id}, now version ${artifact.version}. The user can see it beside the chat; do not repeat its contents.`,
    events: [{ type: "artifact", artifact }],
  };
}

const SEARCH_PROMPT =
  "Search the public web for the exact query. Keep every name, place, product and qualifier. " +
  "Report concise findings with dates, and say when sources disagree. Never share private contact details or credentials.";

export const TOOLS: Tool[] = [
  {
    name: "web_search",
    description:
      "Search the web for current or checkable information. Returns findings with numbered sources. Use one precise query per question.",
    parameters: object({ query: { type: "string" } }, ["query"]),
    parallel: true,
    detail: (a) => String(a.query ?? ""),
    async run(args, ctx) {
      const query = str(args, "query", 400);
      await requireCredits(ctx.userId, ctx.plan, 2);
      const { model, value } = await withFallback(await modelsForTask("search"), (m) =>
        complete(
          m,
          [
            { role: "system", content: SEARCH_PROMPT },
            { role: "user", content: query },
          ],
          ctx.signal,
        ),
      );
      ctx.addCredits(
        await recordUsage({ userId: ctx.userId, kind: "search", model, usage: value.usage, runId: ctx.runId }),
      );
      const urls = value.citations.length ? value.citations : (value.text.match(URL_PATTERN) ?? []);
      const unique = [...new Set(urls.map(normaliseUrl))].slice(0, 10);
      for (const url of unique) ctx.knownUrls.add(url);
      const sources = unique.map((url) => ({ url, title: hostTitle(url) }));
      return {
        output: `${value.text}\n\nSources:\n${sources.map((s, i) => `[${i + 1}] ${s.url}`).join("\n")}`,
        note: `${sources.length} sources`,
        sources,
      };
    },
  },
  {
    name: "read_page",
    description:
      "Open a web page and read its text. Only works for addresses the user gave or that a search or an opened page returned.",
    parameters: object({ url: { type: "string" } }, ["url"]),
    parallel: true,
    detail: (a) => hostTitle(String(a.url ?? "")),
    async run(args, ctx) {
      const url = normaliseUrl(str(args, "url", 2000));
      if (!ctx.knownUrls.has(url)) {
        throw new ToolInputError("Open only addresses from the user, a search or a page you opened.");
      }
      const page = await readPage(url, ctx.signal);
      learnUrls(page.text, ctx.knownUrls);
      return {
        output: `Page: ${page.title}\nAddress: ${page.url}\n\n${page.text}${page.truncated ? "\n\n[The rest of the page was cut.]" : ""}`,
        note: page.title,
        sources: [{ title: page.title, url: page.url }],
      };
    },
  },
  {
    name: "generate_image",
    description: "Create an image from a description. Describe subject, setting, style and light.",
    parameters: object({ prompt: { type: "string" }, aspect: ASPECT_SCHEMA }, ["prompt"]),
    parallel: true,
    detail: (a) => String(a.prompt ?? ""),
    run: async (args, ctx) =>
      made(await makeImage(ctx, { prompt: str(args, "prompt", 4000), aspect: aspect(args) }), ctx, "an image"),
  },
  {
    name: "edit_image",
    description:
      "Change an image the user uploaded or that was generated earlier. Pass its asset_id and say what to change and what to keep.",
    parameters: object(
      { asset_ids: { type: "array", items: { type: "string" }, maxItems: 4 }, prompt: { type: "string" } },
      ["asset_ids", "prompt"],
    ),
    parallel: true,
    detail: (a) => String(a.prompt ?? ""),
    async run(args, ctx) {
      const ids = Array.isArray(args.asset_ids) ? args.asset_ids.filter((x) => typeof x === "string") : [];
      return made(
        await makeEdit(ctx, { assetIds: ids as string[], prompt: str(args, "prompt", 4000) }),
        ctx,
        "an edited image",
      );
    },
  },
  {
    name: "generate_video",
    description:
      "Create a short video clip. It is slow and uses many credits, so call it only when the user asks for a video.",
    parameters: object(
      {
        prompt: { type: "string" },
        seconds: { type: "integer", minimum: 2, maximum: 10 },
        aspect: ASPECT_SCHEMA,
        first_frame_asset_id: { type: "string" },
      },
      ["prompt"],
    ),
    parallel: false,
    detail: (a) => String(a.prompt ?? ""),
    available: (ctx) => ctx.plan.video,
    run: async (args, ctx) =>
      made(
        await makeVideo(ctx, {
          prompt: str(args, "prompt", 2000),
          seconds: num(args, "seconds", 5),
          aspect: isAspect(args.aspect) ? args.aspect : "landscape",
          frameId: str(args, "first_frame_asset_id", 64, false) || undefined,
        }),
        ctx,
        "a video",
      ),
  },
  {
    name: "generate_speech",
    description: "Read text aloud as an audio file. Write exactly what should be spoken.",
    parameters: object({ text: { type: "string" } }, ["text"]),
    parallel: true,
    detail: (a) => String(a.text ?? "").slice(0, 120),
    run: async (args, ctx) => made(await makeSpeech(ctx, { text: str(args, "text", 4000) }), ctx, "a spoken recording"),
  },
  {
    name: "generate_music",
    description: "Create a short piece of music from a description of genre, mood and instruments.",
    parameters: object({ prompt: { type: "string" }, seconds: { type: "integer", minimum: 5, maximum: 60 } }, [
      "prompt",
    ]),
    parallel: true,
    detail: (a) => String(a.prompt ?? ""),
    run: async (args, ctx) =>
      made(
        await makeMusic(ctx, { prompt: str(args, "prompt", 1000), seconds: num(args, "seconds", 20) }),
        ctx,
        "a piece of music",
      ),
  },
  {
    name: "create_artifact",
    description:
      "Put a substantial document, program, web page, diagram or SVG beside the chat, where the user can view, edit and download it. " +
      "Use it for anything over about 15 lines that stands alone. html must be one self-contained file with inline CSS and JavaScript and no network requests. " +
      "mermaid is the source of one Mermaid diagram without a code fence. " +
      "react is one JSX or TSX file with a default export; only react can be imported, so style it with a style element or inline styles, not Tailwind.",
    parameters: object(
      {
        title: { type: "string" },
        kind: { type: "string", enum: ARTIFACT_KINDS },
        language: { type: "string", description: "For code, such as python" },
        content: { type: "string" },
      },
      ["title", "kind", "content"],
    ),
    parallel: false,
    detail: (a) => String(a.title ?? ""),
    async run(args, ctx) {
      const kind = args.kind as ArtifactRef["kind"];
      if (!ARTIFACT_KINDS.includes(kind)) throw new ToolInputError("kind is not supported.");
      return shown(
        await createArtifact({
          userId: ctx.userId,
          conversationId: ctx.conversationId,
          title: str(args, "title", 120),
          kind,
          language: str(args, "language", 30, false) || null,
          content: str(args, "content", 200_000),
        }),
        "Created",
      );
    },
  },
  {
    name: "update_artifact",
    description:
      "Revise an artifact. For a small change pass old_text (exact, occurring once) and new_text. For a rewrite pass content.",
    parameters: object(
      {
        artifact_id: { type: "string" },
        old_text: { type: "string" },
        new_text: { type: "string" },
        content: { type: "string" },
        title: { type: "string" },
      },
      ["artifact_id"],
    ),
    parallel: false,
    detail: (a) => String(a.title ?? a.artifact_id ?? ""),
    run: async (args, ctx) =>
      shown(
        await updateArtifact(ctx.userId, str(args, "artifact_id", 64), {
          content: typeof args.content === "string" ? str(args, "content", 200_000) : undefined,
          oldText: typeof args.old_text === "string" ? args.old_text : undefined,
          newText: typeof args.new_text === "string" ? args.new_text : undefined,
          title: str(args, "title", 120, false) || undefined,
        }),
        "Updated",
      ),
  },
  {
    name: "read_artifact",
    description: "Read the current contents of an artifact before changing it.",
    parameters: object({ artifact_id: { type: "string" } }, ["artifact_id"]),
    parallel: true,
    detail: (a) => String(a.artifact_id ?? ""),
    async run(args, ctx) {
      const artifact = await getArtifact(ctx.userId, str(args, "artifact_id", 64));
      return { output: artifact.content, note: artifact.title };
    },
  },
  {
    name: "remember",
    description:
      "Save one lasting fact or preference for future chats. Use it when the user asks you to remember something, states a clear standing preference, or has let you save memories on your own. Never save passwords, health or financial details.",
    parameters: object({ fact: { type: "string" } }, ["fact"]),
    parallel: false,
    detail: (a) => String(a.fact ?? ""),
    available: (ctx) => ctx.memoryEnabled,
    async run(args, ctx) {
      const fact = str(args, "fact", 500);
      const db = await getDb();
      const { n } = (await db
        .prepare("SELECT COUNT(*) AS n FROM memories WHERE user_id = ?")
        .bind(ctx.userId)
        .first<{ n: number }>()) ?? { n: 0 };
      if (n >= 200) throw new ToolInputError("Memory is full. The user can remove entries in Settings.");
      await db
        .prepare("INSERT INTO memories (id, user_id, content, source, created_at) VALUES (?, ?, ?, 'agent', ?)")
        .bind(nanoid(), ctx.userId, fact, Date.now())
        .run();
      return { output: "Saved.", note: "Saved to memory" };
    },
  },
];

export const toolsFor = (ctx: ToolContext): Tool[] => [
  ...[...TOOLS, pythonTool].filter((tool) => tool.available?.(ctx) ?? true),
  ...(ctx.connected ?? []),
];

export const toolSchemas = (tools: Tool[]): ToolSchema[] =>
  tools.map(({ name, description, parameters }) => ({
    type: "function",
    function: { name, description, parameters },
  }));
