/**
 * What the agent loop streams to the browser, one JSON object per line.
 *
 * The names and shapes of the shared events match `crumb exec --stream-json`,
 * so a Crumb process can stand behind the same interface. Chat adds an `id` to
 * tool events (parallel calls to one tool need it) plus asset, artifact and
 * sources events, which Crumb does not emit yet.
 */

export interface Source {
  title: string;
  url: string;
}

export interface AssetRef {
  id: string;
  kind: "image" | "video" | "audio" | "file";
  name: string;
  mime: string;
  prompt?: string;
}

export interface ArtifactRef {
  id: string;
  title: string;
  kind: "html" | "markdown" | "code" | "svg" | "mermaid" | "react";
  language?: string | null;
  version: number;
}

export interface Question {
  id: string;
  title: string;
  text: string;
  action: string;
  always: boolean;
}

/** A research plan, shown as a card. Nothing is searched until the person starts it. */
export interface ResearchPlan {
  id: string;
  title: string;
  questions: string[];
  /** One question to the person, only when the request cannot be researched without the answer. */
  ask?: string;
  answer?: string;
  state: "waiting" | "started" | "cancelled";
  /** Limits of the person's plan. */
  max: { questions: number; pages: number };
  /** Expected credits: base + perQuestion for each question. */
  cost: { base: number; perQuestion: number };
  /** The share by which a run may pass the expected credits. */
  margin: number;
}

export type AgentEvent =
  /** Everything so far, for someone who joins a turn that is already running. */
  | { type: "resumed"; parts: Part[] }
  | { type: "started"; conversation_id: string; run_id: string; model: string; pack: string }
  | { type: "text"; text: string }
  /** Crumb starts its last answer over, or replaces it. */
  | { type: "text_revised" }
  | { type: "text_corrected"; text: string }
  | { type: "reasoning"; text: string }
  | { type: "tool_started"; id: string; name: string; detail: string }
  /** The turn waits for the person to allow a tool. */
  | { type: "tool_asking"; id: string; ask: Question }
  | { type: "tool_allowed"; id: string }
  | { type: "tool_finished"; id: string; name: string; success: boolean; detail?: string }
  /** What a tool ran and what it printed. */
  | { type: "tool_output"; id: string; code?: string; output?: string }
  | { type: "sources"; id: string; sources: Source[] }
  | { type: "asset"; asset: AssetRef }
  | { type: "artifact"; artifact: ArtifactRef }
  | { type: "plan"; plan: ResearchPlan }
  | { type: "progress"; label: string }
  | { type: "usage"; input_tokens: number; output_tokens: number; credits: number }
  | { type: "result"; message_id: string; title?: string; finish_reason: FinishReason }
  | { type: "failed"; reason: string; code: string };

export type FinishReason = "completed" | "cancelled" | "limit" | "failed";

export type Part =
  | { type: "text"; text: string }
  | { type: "reasoning"; text: string }
  | {
      type: "tool";
      id: string;
      name: string;
      detail: string;
      state: "running" | "asking" | "done" | "failed";
      ask?: Question;
      note?: string;
      sources?: Source[];
      code?: string;
      output?: string;
    }
  | { type: "asset"; asset: AssetRef }
  | { type: "artifact"; artifact: ArtifactRef }
  | { type: "plan"; plan: ResearchPlan }
  /** The skill a person chose for this message. */
  | { type: "skill"; skill: { id: string; name: string } };

/** Folds one event into the message being shown. Used live and when saving. */
export function applyEvent(parts: Part[], event: AgentEvent): Part[] {
  const last = parts[parts.length - 1];
  switch (event.type) {
    case "text":
    case "reasoning":
      return last?.type === event.type
        ? [...parts.slice(0, -1), { ...last, text: last.text + event.text }]
        : [...parts, { type: event.type, text: event.text }];
    case "tool_started":
      return [...parts, { type: "tool", id: event.id, name: event.name, detail: event.detail, state: "running" }];
    case "tool_asking":
      return parts.map((part) =>
        part.type === "tool" && part.id === event.id ? { ...part, state: "asking", ask: event.ask } : part,
      );
    case "tool_allowed":
      return parts.map((part) =>
        part.type === "tool" && part.id === event.id ? { ...part, state: "running", ask: undefined } : part,
      );
    case "tool_finished":
      return parts.map((part) =>
        part.type === "tool" && part.id === event.id
          ? { ...part, state: event.success ? "done" : "failed", note: event.detail, ask: undefined }
          : part,
      );
    case "resumed":
      return event.parts;
    case "text_revised":
      return last?.type === "text" ? parts.slice(0, -1) : parts;
    case "text_corrected":
      return [...(last?.type === "text" ? parts.slice(0, -1) : parts), { type: "text", text: event.text }];
    case "tool_output":
      return parts.map((part) =>
        part.type === "tool" && part.id === event.id
          ? { ...part, code: event.code ?? part.code, output: event.output ?? part.output }
          : part,
      );
    case "sources":
      return parts.map((part) =>
        part.type === "tool" && part.id === event.id ? { ...part, sources: event.sources } : part,
      );
    case "asset":
      return [...parts, { type: "asset", asset: event.asset }];
    case "artifact":
      return [
        ...parts.filter((p) => p.type !== "artifact" || p.artifact.id !== event.artifact.id),
        { type: "artifact", artifact: event.artifact },
      ];
    case "plan":
      return [...parts, { type: "plan", plan: event.plan }];
    default:
      return parts;
  }
}

export const partsToText = (parts: Part[]): string =>
  parts
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("\n\n")
    .trim();
