"use client";

import {
  Brain,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  FileCode2,
  FileText,
  GitBranch,
  LoaderCircle,
  PanelRight,
  Pencil,
  RefreshCw,
  ThumbsDown,
  ThumbsUp,
  TriangleAlert,
  Volume2,
} from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { type ArtifactRef, type AssetRef, type Part, partsToText, type Question } from "@/lib/agent/events";
import type { MessageView } from "@/lib/chat/db";
import { api, message as errorText } from "@/lib/client";
import { CRUMB_TOOLS } from "../code/labels";
import type { LoadedArtifact } from "./artifact-panel";
import { AssetFigure, assetUrl, Player } from "./asset";
import { CopyButton, Markdown } from "./markdown";
import { isResearch, PlanCard, type ResearchStart, ResearchSteps } from "./research";
import { SkillsUsed } from "./skill-menu";

const TOOL_LABELS: Record<string, string> = {
  web_search: "Searched the web",
  read_page: "Read a page",
  search_files: "Searched the files",
  read_file_pages: "Read a file",
  generate_image: "Made an image",
  edit_image: "Edited an image",
  generate_video: "Made a video",
  generate_speech: "Made a recording",
  generate_music: "Made music",
  create_artifact: "Created an artifact",
  update_artifact: "Updated the artifact",
  read_artifact: "Opened the artifact",
  remember: "Saved a memory",
  run_python: "Ran Python",
  ...CRUMB_TOOLS,
  load_skill: "Used a skill",
  read_skill_file: "Read a skill file",
  create_skill: "Saved a skill",
  create_task: "Scheduled a task",
};

const host = (url: string) => {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
};

type Step = Extract<Part, { type: "tool" | "reasoning" }>;

/** Consecutive tool and reasoning parts fold into one block of steps. */
function group(parts: Part[]): (Exclude<Part, Step> | { type: "steps"; steps: Step[] })[] {
  const out: (Exclude<Part, Step> | { type: "steps"; steps: Step[] })[] = [];
  for (const part of parts) {
    if (part.type !== "tool" && part.type !== "reasoning") out.push(part);
    else {
      const last = out[out.length - 1];
      if (last?.type === "steps") last.steps.push(part);
      else out.push({ type: "steps", steps: [part] });
    }
  }
  return out;
}

const APPS: Record<string, string> = { blogs: "LixBlogs", sketch: "LixSketch" };

/** A connected app's tool is called `app__tool_name`. */
function label({ name }: { name: string }): string {
  const [app, tool] = name.split("__");
  if (!tool) return TOOL_LABELS[name] ?? name.replaceAll("_", " ");
  const known = APPS[app.replace(/\d+$/, "")];
  const title = known ?? app.charAt(0).toUpperCase() + app.slice(1).replaceAll("_", " ");
  return `${title}: ${tool.replace(/[_-]+/g, " ")}`;
}

/** Asks before a connected app is changed. The turn waits for the answer. */
function Approval({ ask }: { ask: Question }) {
  const [sent, setSent] = useState(false);
  const answer = async (value: "once" | "always" | "no") => {
    setSent(true);
    try {
      await api(`/api/approvals/${ask.id}`, { body: { answer: value } });
    } catch (error) {
      setSent(false);
      toast.error(errorText(error));
    }
  };
  return (
    <section className="approval" role="alertdialog" aria-label={ask.title}>
      <h3>{ask.title}</h3>
      {ask.text && <pre>{ask.text}</pre>}
      <div className="dialog-actions">
        <button type="button" className="btn btn-small" disabled={sent} onClick={() => answer("no")}>
          No
        </button>
        {ask.always && (
          <button type="button" className="btn btn-small" disabled={sent} onClick={() => answer("always")}>
            Always in this chat
          </button>
        )}
        <button type="button" className="btn btn-dark btn-small" disabled={sent} onClick={() => answer("once")}>
          {ask.action}
        </button>
      </div>
    </section>
  );
}

const Printed = ({ label, text }: { label: string; text: string }) => (
  // biome-ignore lint/a11y/noNoninteractiveTabindex: it scrolls, so the keyboard must reach it
  <section className="step-code" data-kind={label.toLowerCase()} aria-label={label} tabIndex={0}>
    {text}
  </section>
);

function Steps({ steps, live, last }: { steps: Step[]; live: boolean; last: boolean }) {
  const tools = steps.filter((s) => s.type === "tool");
  const running = tools.find((s) => s.state === "running" || s.state === "asking");
  const asking = live ? tools.flatMap((s) => (s.state === "asking" && s.ask ? [s.ask] : [])) : [];
  const summary = running
    ? `${label(running)}${running.detail ? `: ${running.detail}` : ""}`
    : !tools.length
      ? "Reasoning"
      : tools.length === 1
        ? `${label(tools[0])}${tools[0].detail ? `: ${tools[0].detail}` : ""}`
        : `${tools.length} steps`;
  return (
    <>
      <details className="steps">
        <summary>
          {live && (running || (last && !tools.length)) ? (
            <LoaderCircle className="spin" size={16} />
          ) : tools.length ? (
            <Check size={16} />
          ) : (
            <Brain size={16} />
          )}
          <span className="clamp" style={{ flex: 1, WebkitLineClamp: 1 }}>
            {summary}
          </span>
          <ChevronDown size={15} />
        </summary>
        <ol>
          {steps.map((step, index) =>
            step.type === "reasoning" ? (
              <li key={`reasoning-${index}`}>
                <Brain size={15} />
                <p style={{ whiteSpace: "pre-wrap" }}>{step.text.trim()}</p>
              </li>
            ) : (
              <li key={step.id}>
                {step.state === "running" || step.state === "asking" ? (
                  <LoaderCircle className={live ? "spin" : ""} size={15} />
                ) : step.state === "failed" ? (
                  <TriangleAlert size={15} />
                ) : (
                  <Check size={15} />
                )}
                <div>
                  {label(step)}
                  {step.detail && <p>{step.detail}</p>}
                  {step.code && <Printed label="Code" text={step.code} />}
                  {step.output && <Printed label="Output" text={step.output} />}
                  {step.state === "failed" && step.note && <p className="error">{step.note}</p>}
                  {step.sources?.length ? (
                    <div className="sources">
                      {step.sources.map((source) => (
                        <a
                          key={source.url}
                          href={source.url}
                          title={source.title}
                          target="_blank"
                          rel="noreferrer noopener nofollow"
                        >
                          {host(source.url)}
                        </a>
                      ))}
                    </div>
                  ) : null}
                </div>
              </li>
            ),
          )}
        </ol>
      </details>
      {asking.map((ask) => (
        <Approval key={ask.id} ask={ask} />
      ))}
    </>
  );
}

const KIND_LABELS: Partial<Record<ArtifactRef["kind"], string>> = { mermaid: "diagram", react: "app" };

export function ArtifactCard({ artifact, onOpen }: { artifact: ArtifactRef; onOpen: (artifact: ArtifactRef) => void }) {
  return (
    <button type="button" className="artifact-card" onClick={() => onOpen(artifact)}>
      <span>{artifact.kind === "markdown" ? <FileText size={20} /> : <FileCode2 size={20} />}</span>
      <span>
        <strong>{artifact.title}</strong>
        <small className="meta">
          {artifact.kind === "code" ? (artifact.language ?? "code") : (KIND_LABELS[artifact.kind] ?? artifact.kind)} ·
          version {artifact.version}
        </small>
      </span>
    </button>
  );
}

/** Moves between the versions of an edited message or a repeated answer. */
function Versions({ message, onVersion }: { message: MessageView; onVersion?: (id: string) => void }) {
  const all = message.versions;
  if (!all || !onVersion) return null;
  const now = all.indexOf(message.id);
  const step = (by: number, label: string, icon: React.ReactNode) => (
    <button
      type="button"
      className="icon-btn"
      aria-label={label}
      title={label}
      disabled={!all[now + by]}
      onClick={() => onVersion(all[now + by])}
    >
      {icon}
    </button>
  );
  return (
    <span className="versions">
      {step(-1, "Earlier version", <ChevronLeft size={15} />)}
      <span>
        <span className="sr-only">Version </span>
        {now + 1} / {all.length}
      </span>
      {step(1, "Later version", <ChevronRight size={15} />)}
    </span>
  );
}

function BranchButton({ onBranch }: { onBranch?: () => void }) {
  if (!onBranch) return null;
  return (
    <button
      type="button"
      className="icon-btn"
      aria-label="Branch into a new chat"
      title="Branch into a new chat"
      onClick={onBranch}
    >
      <GitBranch size={15} />
    </button>
  );
}

export interface MessageActions {
  /** Shows another version of this message. */
  onVersion?: (id: string) => void;
  onBranch?: () => void;
  onRegenerate?: () => void;
  onEdit?: (text: string) => void;
}

export function Message({
  message,
  live = false,
  progress = "",
  readOnly = false,
  onOpenArtifact,
  onOpenFile,
  onRegenerate,
  onEdit,
  onResearch,
  onVersion,
  onBranch,
}: {
  message: MessageView;
  live?: boolean;
  progress?: string;
  readOnly?: boolean;
  onOpenArtifact: (artifact: ArtifactRef | LoadedArtifact) => void;
  onOpenFile?: (asset: AssetRef) => void;
  onResearch?: (start: ResearchStart) => void;
} & MessageActions) {
  const [draft, setDraft] = useState<string | null>(null);
  const [rating, setRating] = useState(message.rating ?? 0);
  const [speech, setSpeech] = useState<AssetRef | "loading" | null>(null);
  const text = partsToText(message.parts);

  if (message.role === "user") {
    return (
      <article className="turn turn-user" aria-label="You">
        {message.parts.map((part) =>
          part.type === "asset" ? (
            part.asset.kind === "image" ? (
              <img className="shot" key={part.asset.id} src={assetUrl(part.asset.id)} alt={part.asset.name} />
            ) : part.asset.kind === "file" && onOpenFile ? (
              <button
                type="button"
                className="attachment attachment-open"
                key={part.asset.id}
                onClick={() => onOpenFile(part.asset)}
              >
                <FileText size={18} />
                <span>{part.asset.name}</span>
              </button>
            ) : (
              <Player key={part.asset.id} asset={part.asset} />
            )
          ) : null,
        )}
        <SkillsUsed parts={message.parts} />
        {draft === null ? (
          text && <div className="bubble">{text}</div>
        ) : (
          <form
            style={{ width: "100%" }}
            onSubmit={(event) => {
              event.preventDefault();
              if (!draft.trim()) return;
              onEdit?.(draft.trim());
              setDraft(null);
            }}
          >
            <textarea
              className="input"
              rows={4}
              autoFocus
              aria-label="Edit message"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
            />
            <div className="dialog-actions" style={{ marginTop: "0.6rem" }}>
              <button type="button" className="btn btn-small" onClick={() => setDraft(null)}>
                Cancel
              </button>
              <button type="submit" className="btn btn-dark btn-small">
                Send again
              </button>
            </div>
          </form>
        )}
        {!readOnly && draft === null && onEdit && text && (
          <div className="turn-actions">
            <CopyButton text={text} />
            <button
              type="button"
              className="icon-btn"
              aria-label="Edit message"
              title="Edit"
              onClick={() => setDraft(text)}
            >
              <Pencil size={15} />
            </button>
            <BranchButton onBranch={onBranch} />
            <Versions message={message} onVersion={onVersion} />
          </div>
        )}
      </article>
    );
  }

  const rate = async (value: -1 | 1) => {
    const next = rating === value ? 0 : value;
    const before = rating;
    setRating(next);
    try {
      await api(`/api/messages/${message.id}`, { method: "PATCH", body: { rating: next } });
    } catch (error) {
      setRating(before);
      toast.error(errorText(error));
    }
  };
  const readAloud = async () => {
    setSpeech("loading");
    try {
      setSpeech(
        (await api<{ asset: AssetRef }>("/api/speech", { body: { text: text.slice(0, 4000), message_id: message.id } }))
          .asset,
      );
    } catch (error) {
      setSpeech(null);
      toast.error(errorText(error));
    }
  };
  const last = message.parts[message.parts.length - 1];

  return (
    <article className="turn" aria-label="Elixpo" aria-busy={live}>
      {group(message.parts).map((part, index, all) => {
        if (part.type === "plan") return <PlanCard key={part.plan.id} plan={part.plan} onStart={onResearch} />;
        if (part.type === "steps" && part.steps.some(isResearch))
          return <ResearchSteps key={`steps-${index}`} steps={part.steps.filter(isResearch)} live={live} />;
        if (part.type === "steps")
          return <Steps key={`steps-${index}`} steps={part.steps} live={live} last={index === all.length - 1} />;
        if (part.type === "text") return <Markdown key={`text-${index}`} text={part.text} />;
        if (part.type === "asset") return <AssetFigure key={part.asset.id} asset={part.asset} />;
        if (part.type === "skill") return null;
        return <ArtifactCard key={part.artifact.id} artifact={part.artifact} onOpen={onOpenArtifact} />;
      })}
      <SkillsUsed parts={message.parts} />
      {live &&
        (progress || last?.type !== "text") &&
        !(last?.type === "tool" && (last.state === "running" || last.state === "asking") && !progress) &&
        last?.type !== "plan" && (
          <p className="working" role="status">
            <LoaderCircle className="spin" size={16} /> {progress || "Working"}
          </p>
        )}
      {!live && message.status === "cancelled" && <p className="meta">Stopped</p>}
      {!live && message.status === "limit" && (
        <p className="meta">This turn reached its step limit. Ask to continue.</p>
      )}
      {!live && !readOnly && (text || onRegenerate) && (
        <div className="turn-actions">
          {text && <CopyButton text={text} />}
          <button
            type="button"
            className="icon-btn"
            aria-label="Good reply"
            title="Good reply"
            aria-pressed={rating === 1}
            onClick={() => rate(1)}
          >
            <ThumbsUp size={16} />
          </button>
          <button
            type="button"
            className="icon-btn"
            aria-label="Bad reply"
            title="Bad reply"
            aria-pressed={rating === -1}
            onClick={() => rate(-1)}
          >
            <ThumbsDown size={16} />
          </button>
          {text && (
            <button
              type="button"
              className="icon-btn"
              aria-label="Read aloud"
              title="Read aloud"
              disabled={speech === "loading"}
              onClick={readAloud}
            >
              {speech === "loading" ? <LoaderCircle className="spin" size={16} /> : <Volume2 size={16} />}
            </button>
          )}
          {text.length > 1500 && (
            <button
              type="button"
              className="icon-btn"
              aria-label="Open beside the chat"
              title="Open beside the chat"
              onClick={() =>
                onOpenArtifact({ id: message.id, title: "Reply", kind: "markdown", version: 1, content: text })
              }
            >
              <PanelRight size={16} />
            </button>
          )}
          {onRegenerate && (
            <button type="button" className="icon-btn" aria-label="Try again" title="Try again" onClick={onRegenerate}>
              <RefreshCw size={16} />
            </button>
          )}
          <BranchButton onBranch={onBranch} />
          <Versions message={message} onVersion={onVersion} />
        </div>
      )}
      {speech && speech !== "loading" && (
        // biome-ignore lint/a11y/useMediaCaption: the spoken text is the message above
        <audio className="media" controls autoPlay src={assetUrl(speech.id)} />
      )}
    </article>
  );
}
