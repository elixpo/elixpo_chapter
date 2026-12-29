import type { CatalogModel } from "@/lib/models/catalog";
import type { Effort } from "@/lib/models/packs";
import { getEnv } from "@/lib/server/env";

export type ContentPart = { type: "text"; text: string } | { type: "image_url"; image_url: { url: string } };

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export type ChatMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string | ContentPart[] }
  | { role: "assistant"; content: string | null; tool_calls?: ToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

export interface ToolSchema {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export interface TokenUsage {
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
}

/** A provider failure with a message written for the person using the app. */
export class ProviderError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
  /** Another model may succeed where this one was missing, busy or broken. */
  get retryable(): boolean {
    return (
      this.status === 402 || this.status === 404 || this.status === 408 || this.status === 429 || this.status >= 500
    );
  }
}

function describe(status: number): string {
  if (status === 401 || status === 402) return "The model service is not available right now.";
  if (status === 403) return "The model service declined this request. Try different wording.";
  if (status === 429) return "The model service is busy. Try again in a moment.";
  if (status >= 500) return "The model service had a problem. Try again.";
  return "The model service could not handle this request.";
}

export async function pollinations(path: string, init: RequestInit & { signal?: AbortSignal }): Promise<Response> {
  const env = await getEnv();
  const base = env.POLLINATIONS_BASE_URL || "https://gen.pollinations.ai";
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${env.POLLINATIONS_API_KEY ?? ""}`);
  const response = await fetch(`${base}${path}`, { ...init, headers });
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    console.error(`Pollinations ${path.slice(0, 60)}: HTTP ${response.status} ${body.slice(0, 300)}`);
    throw new ProviderError(response.status, describe(response.status));
  }
  return response;
}

const postJson = (path: string, body: unknown, signal?: AbortSignal) =>
  pollinations(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });

/** Yields the `data:` payloads of a server-sent event stream. */
export async function* readSse(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.pipeThrough(new TextDecoderStream() as any).getReader() as ReadableStreamDefaultReader<string>;
  let buffer = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      buffer += done ? "\n" : value;
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (line.startsWith("data:")) yield line.slice(5).trim();
      }
      if (done) return;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export type ChatDelta = { type: "text" | "reasoning"; text: string };

export interface ChatResult {
  toolCalls: ToolCall[];
  usage: TokenUsage;
}

export async function* streamChat(request: {
  model: CatalogModel;
  messages: ChatMessage[];
  tools: ToolSchema[];
  effort?: Effort;
  signal: AbortSignal;
}): AsyncGenerator<ChatDelta, ChatResult> {
  const response = await postJson(
    "/v1/chat/completions",
    {
      model: request.model.id,
      messages: request.messages,
      stream: true,
      stream_options: { include_usage: true },
      ...(request.model.reasoning && request.effort && request.effort !== "auto"
        ? { reasoning_effort: request.effort }
        : {}),
      ...(request.tools.length ? { tools: request.tools, tool_choice: "auto" } : {}),
    },
    request.signal,
  );
  const calls: ToolCall[] = [];
  const usage: TokenUsage = { inputTokens: 0, cachedTokens: 0, outputTokens: 0 };
  let characters = 0;

  for await (const data of readSse(response.body as ReadableStream<Uint8Array>)) {
    if (data === "[DONE]") break;
    let chunk: any;
    try {
      chunk = JSON.parse(data);
    } catch {
      continue;
    }
    if (chunk.error) {
      console.error("Pollinations stream error", JSON.stringify(chunk.error).slice(0, 300));
      throw new ProviderError(502, describe(502));
    }
    if (chunk.usage) {
      usage.inputTokens = chunk.usage.prompt_tokens ?? 0;
      usage.outputTokens = chunk.usage.completion_tokens ?? 0;
      usage.cachedTokens = chunk.usage.prompt_tokens_details?.cached_tokens ?? 0;
    }
    const delta = chunk.choices?.[0]?.delta;
    if (!delta) continue;
    const reasoning = delta.reasoning_content ?? delta.reasoning;
    if (typeof reasoning === "string" && reasoning) yield { type: "reasoning", text: reasoning };
    if (typeof delta.content === "string" && delta.content) {
      characters += delta.content.length;
      yield { type: "text", text: delta.content };
    }
    for (const part of delta.tool_calls ?? []) {
      const index = part.index ?? 0;
      calls[index] ??= { id: "", type: "function", function: { name: "", arguments: "" } };
      if (part.id) calls[index].id = part.id;
      if (part.function?.name) calls[index].function.name += part.function.name;
      if (part.function?.arguments) calls[index].function.arguments += part.function.arguments;
    }
  }
  // Some routes never report usage. Estimate it, so the turn is still metered.
  if (!usage.outputTokens) usage.outputTokens = Math.ceil(characters / 4);
  if (!usage.inputTokens) usage.inputTokens = Math.ceil(JSON.stringify(request.messages).length / 4);
  const toolCalls = calls.filter((c) => c?.function.name);
  toolCalls.forEach((call, i) => {
    call.id ||= `call_${i}_${crypto.randomUUID().slice(0, 8)}`;
  });
  return { toolCalls, usage };
}

const usageOf = (raw: any): TokenUsage => ({
  inputTokens: raw?.usage?.prompt_tokens ?? 0,
  cachedTokens: raw?.usage?.prompt_tokens_details?.cached_tokens ?? 0,
  outputTokens: raw?.usage?.completion_tokens ?? 0,
});

export async function complete(
  model: CatalogModel,
  messages: ChatMessage[],
  signal?: AbortSignal,
  /** `maxTokens` includes thinking. */
  limits: { maxTokens?: number; effort?: "none" | "low" } = {},
): Promise<{ text: string; citations: string[]; usage: TokenUsage }> {
  const response = await postJson(
    "/v1/chat/completions",
    {
      model: model.id,
      messages,
      ...(limits.maxTokens ? { max_tokens: limits.maxTokens } : {}),
      ...(limits.effort ? { reasoning_effort: limits.effort } : {}),
    },
    signal,
  );
  const raw = (await response.json()) as any;
  return {
    text: raw.choices?.[0]?.message?.content ?? "",
    citations: (raw.citations ?? []).filter((c: unknown) => typeof c === "string"),
    usage: usageOf(raw),
  };
}

export interface Media {
  bytes: ArrayBuffer;
  mime: string;
}

async function imageFrom(response: Response): Promise<Media> {
  const raw = (await response.json()) as any;
  const encoded = raw.data?.[0]?.b64_json;
  if (!encoded) throw new ProviderError(502, "The image model returned no image. Try again.");
  const bytes = Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0));
  return { bytes: bytes.buffer, mime: sniffImage(bytes) };
}

export function sniffImage(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return "image/jpeg";
  if (bytes[0] === 0x89 && bytes[1] === 0x50) return "image/png";
  if (bytes[0] === 0x47 && bytes[1] === 0x49) return "image/gif";
  if (bytes[8] === 0x57 && bytes[9] === 0x45) return "image/webp";
  return "application/octet-stream";
}

export async function generateImage(
  model: CatalogModel,
  options: { prompt: string; width: number; height: number; seed: number },
  signal?: AbortSignal,
): Promise<Media> {
  return imageFrom(
    await postJson(
      "/v1/images/generations",
      {
        model: model.id,
        prompt: options.prompt,
        size: `${options.width}x${options.height}`,
        seed: options.seed,
        response_format: "b64_json",
      },
      signal,
    ),
  );
}

export async function editImage(
  model: CatalogModel,
  options: { prompt: string; images: { media: Media; name: string }[] },
  signal?: AbortSignal,
): Promise<Media> {
  const form = new FormData();
  form.set("model", model.id);
  form.set("prompt", options.prompt);
  form.set("response_format", "b64_json");
  for (const { media, name } of options.images) {
    form.append("image", new Blob([media.bytes], { type: media.mime }), name);
  }
  return imageFrom(await pollinations("/v1/images/edits", { method: "POST", body: form, signal }));
}

/** Video models take a frame by URL, so it goes to Pollinations' unlisted store. */
async function uploadFrame(media: Media): Promise<string> {
  const env = await getEnv();
  const form = new FormData();
  form.set("file", new Blob([media.bytes], { type: media.mime }), "frame");
  const base = env.POLLINATIONS_BASE_URL || "https://media.pollinations.ai";
  const response = await fetch(`${base}/upload`, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.POLLINATIONS_API_KEY ?? ""}` },
    body: form,
  });
  if (!response.ok) throw new ProviderError(response.status, "The first frame could not be uploaded.");
  return ((await response.json()) as { url: string }).url;
}

export async function generateVideo(
  model: CatalogModel,
  options: { prompt: string; seconds: number; aspectRatio: string; frame?: Media },
  signal?: AbortSignal,
): Promise<Media> {
  const query = new URLSearchParams({
    model: model.id,
    duration: String(options.seconds),
    aspectRatio: options.aspectRatio,
  });
  if (options.frame) query.set("image", await uploadFrame(options.frame));
  const response = await pollinations(`/video/${encodeURIComponent(options.prompt)}?${query}`, {
    method: "GET",
    signal,
  });
  return { bytes: await response.arrayBuffer(), mime: response.headers.get("content-type") ?? "video/mp4" };
}

export async function generateAudio(
  model: CatalogModel,
  options: { input: string; voice?: string; seconds?: number },
  signal?: AbortSignal,
): Promise<Media> {
  const response = await postJson(
    "/v1/audio/speech",
    {
      model: model.id,
      input: options.input,
      ...(options.voice ? { voice: options.voice } : {}),
      ...(options.seconds ? { duration: options.seconds } : {}),
    },
    signal,
  );
  return { bytes: await response.arrayBuffer(), mime: response.headers.get("content-type") ?? "audio/mpeg" };
}

export async function transcribe(model: CatalogModel, file: File, signal?: AbortSignal): Promise<string> {
  const form = new FormData();
  form.set("model", model.id);
  form.set("file", file);
  const response = await pollinations("/v1/audio/transcriptions", { method: "POST", body: form, signal });
  return ((await response.json()) as { text?: string }).text?.trim() ?? "";
}

/** Runs `work` against each model in turn until one succeeds. */
export async function withFallback<T>(
  models: CatalogModel[],
  work: (model: CatalogModel) => Promise<T>,
): Promise<{ model: CatalogModel; value: T }> {
  let failure: unknown = new ProviderError(503, "No model is available for this right now.");
  for (const model of models) {
    try {
      return { model, value: await work(model) };
    } catch (error) {
      failure = error;
      if (!(error instanceof ProviderError) || !error.retryable) throw error;
    }
  }
  throw failure;
}
