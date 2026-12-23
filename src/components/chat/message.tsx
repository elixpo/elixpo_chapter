"use client";

import {
  Brain,
  Check,
  ChevronDown,
  FileCode2,
  FileText,
  LoaderCircle,
  Pencil,
  RefreshCw,
  ThumbsDown,
  ThumbsUp,
  TriangleAlert,
  Volume2,
} from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { type ArtifactRef, type AssetRef, type Part, partsToText } from "@/lib/agent/events";
import type { MessageView } from "@/lib/chat/db";
import { api, message as errorText } from "@/lib/client";
import { AssetFigure, assetUrl, Player } from "./asset";
import { CopyButton, Markdown } from "./markdown";

const TOOL_LABELS: Record<string, string> = {
  web_search: "Searched the web",
  read_page: "Read a page",
  generate_image: "Made an image",
  edit_image: "Edited an image",
  generate_video: "Made a video",
  generate_speech: "Made a recording",
  generate_music: "Made music",
  create_artifact: "Created an artifact",
  update_artifact: "Updated the artifact",
  read_artifact: "Opened the artifact",
  remember: "Saved a memory",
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

function Steps({ steps, live }: { steps: Step[]; live: boolean }) {
  const tools = steps.filter((s) => s.type === "tool");
  const running = tools.find((s) => s.state === "running");
  const label = (step: Extract<Step, { type: "tool" }>) => TOOL_LABELS[step.name] ?? step.name.replaceAll("_", " ");
  const summary = running
    ? `${label(running)}${running.detail ? `: ${running.detail}` : ""}`
    : !tools.length
      ? "Reasoning"
      : tools.length === 1
        ? `${label(tools[0])}${tools[0].detail ? `: ${tools[0].detail}` : ""}`
        : `${tools.length} steps`;
  return (
    <details className="steps">
      <summary>
        {live && (running || !tools.length) ? (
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
              {step.state === "running" ? (
                <LoaderCircle className={live ? "spin" : ""} size={15} />
              ) : step.state === "failed" ? (
                <TriangleAlert size={15} />
              ) : (
                <Check size={15} />
              )}
              <div>
                {label(step)}
                {step.detail && <p>{step.detail}</p>}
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
  );
}

export function ArtifactCard({ artifact, onOpen }: { artifact: ArtifactRef; onOpen: (artifact: ArtifactRef) => void }) {
  return (
    <button type="button" className="artifact-card" onClick={() => onOpen(artifact)}>
      <span>{artifact.kind === "markdown" ? <FileText size={20} /> : <FileCode2 size={20} />}</span>
      <span>
        <strong>{artifact.title}</strong>
        <small className="meta">
          {artifact.kind === "code" ? (artifact.language ?? "code") : artifact.kind} · version {artifact.version}
        </small>
      </span>
    </button>
  );
}

export interface MessageActions {
  onRegenerate?: () => void;
  onEdit?: (text: string) => void;
}

export function Message({
  message,
  live = false,
  progress = "",
  readOnly = false,
  onOpenArtifact,
  onRegenerate,
  onEdit,
}: {
  message: MessageView;
  live?: boolean;
  progress?: string;
  readOnly?: boolean;
  onOpenArtifact: (artifact: ArtifactRef) => void;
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
            ) : (
              <Player key={part.asset.id} asset={part.asset} />
            )
          ) : null,
        )}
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
      setSpeech((await api<{ asset: AssetRef }>("/api/speech", { body: { text: text.slice(0, 4000) } })).asset);
    } catch (error) {
      setSpeech(null);
      toast.error(errorText(error));
    }
  };
  const last = message.parts[message.parts.length - 1];

  return (
    <article className="turn" aria-label="Elixpo" aria-busy={live}>
      {group(message.parts).map((part, index) => {
        if (part.type === "steps") return <Steps key={`steps-${index}`} steps={part.steps} live={live} />;
        if (part.type === "text") return <Markdown key={`text-${index}`} text={part.text} />;
        if (part.type === "asset") return <AssetFigure key={part.asset.id} asset={part.asset} />;
        return <ArtifactCard key={part.artifact.id} artifact={part.artifact} onOpen={onOpenArtifact} />;
      })}
      {live &&
        (progress || last?.type !== "text") &&
        !(last?.type === "tool" && last.state === "running" && !progress) && (
          <p className="working" role="status">
            <LoaderCircle className="spin" size={16} /> {progress || "Working"}
          </p>
        )}
      {!live && message.status === "cancelled" && <p className="meta">Stopped</p>}
      {!live && message.status === "limit" && (
        <p className="meta">This turn reached its step limit. Ask to continue.</p>
      )}
      {!live && !readOnly && (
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
          {onRegenerate && (
            <button type="button" className="icon-btn" aria-label="Try again" title="Try again" onClick={onRegenerate}>
              <RefreshCw size={16} />
            </button>
          )}
        </div>
      )}
      {speech && speech !== "loading" && (
        // biome-ignore lint/a11y/useMediaCaption: the spoken text is the message above
        <audio className="media" controls autoPlay src={assetUrl(speech.id)} />
      )}
    </article>
  );
}
