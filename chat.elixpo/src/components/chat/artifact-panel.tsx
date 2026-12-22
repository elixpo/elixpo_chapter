"use client";

import { Code, Download, Eye, Pencil, X } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import type { ArtifactRef } from "@/lib/agent/events";
import { api, message } from "@/lib/client";
import { CopyButton, Markdown } from "./markdown";

/**
 * Artifact code is untrusted. It runs in an iframe with an opaque origin, so it
 * cannot reach the page, cookies or storage, and the policy blocks the network.
 */
const POLICY =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; form-action 'none'; base-uri 'none'";

export const frameDocument = (content: string) =>
  `<!doctype html><meta http-equiv="Content-Security-Policy" content="${POLICY}"><meta name="viewport" content="width=device-width">${content}`;

const EXTENSIONS = { html: "html", svg: "svg", markdown: "md", code: "txt" } as const;

export interface LoadedArtifact extends ArtifactRef {
  content: string;
}

export function ArtifactPanel({
  artifact,
  onClose,
  loaded,
}: {
  artifact: ArtifactRef;
  onClose: () => void;
  loaded?: LoadedArtifact;
}) {
  const [data, setData] = useState<LoadedArtifact | null>(loaded ?? null);
  const [version, setVersion] = useState(artifact.version);
  const [latest, setLatest] = useState(artifact.version);
  const [view, setView] = useState<"preview" | "source">("preview");
  const [draft, setDraft] = useState<string | null>(null);

  useEffect(() => {
    setVersion(artifact.version);
    setLatest((current) => Math.max(current, artifact.version));
    setDraft(null);
  }, [artifact.version]);

  useEffect(() => {
    if (loaded) return;
    let current = true;
    api<{ artifact: LoadedArtifact }>(`/api/artifacts/${artifact.id}?version=${version}`)
      .then((response) => current && setData(response.artifact))
      .catch((error) => current && toast.error(message(error)));
    return () => {
      current = false;
    };
  }, [artifact.id, version, loaded]);

  const save = async () => {
    if (draft === null) return;
    try {
      const { artifact: next } = await api<{ artifact: ArtifactRef }>(`/api/artifacts/${artifact.id}`, {
        method: "PUT",
        body: { content: draft },
      });
      setLatest(next.version);
      setVersion(next.version);
      setDraft(null);
      toast.success(`Saved as version ${next.version}`);
    } catch (error) {
      toast.error(message(error));
    }
  };

  const download = () => {
    if (!data) return;
    const url = URL.createObjectURL(new Blob([data.content], { type: "text/plain" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `${data.title.replace(/[^\w -]+/g, "").trim() || "artifact"}.${EXTENSIONS[data.kind]}`;
    link.click();
    URL.revokeObjectURL(url);
  };

  const canPreview = artifact.kind !== "code";
  return (
    <section className="artifact-panel" aria-label={artifact.title}>
      <header>
        <div style={{ minWidth: 0 }}>
          <h2>{data?.title ?? artifact.title}</h2>
          {latest > 1 && !loaded ? (
            <select
              className="meta"
              aria-label="Version"
              value={version}
              onChange={(e) => setVersion(Number(e.target.value))}
              style={{ border: 0, background: "none" }}
            >
              {Array.from({ length: latest }, (_, i) => latest - i).map((n) => (
                <option key={n} value={n}>
                  Version {n}
                </option>
              ))}
            </select>
          ) : null}
        </div>
        <div>
          {draft !== null ? (
            <>
              <button type="button" className="btn btn-small" onClick={() => setDraft(null)}>
                Cancel
              </button>
              <button type="button" className="btn btn-dark btn-small" onClick={save} style={{ margin: "0 0.4rem" }}>
                Save
              </button>
            </>
          ) : (
            <>
              {canPreview && (
                <button
                  type="button"
                  className="icon-btn"
                  aria-label={view === "preview" ? "Show source" : "Show preview"}
                  title={view === "preview" ? "Source" : "Preview"}
                  onClick={() => setView(view === "preview" ? "source" : "preview")}
                >
                  {view === "preview" ? <Code size={17} /> : <Eye size={17} />}
                </button>
              )}
              {!loaded && (
                <button
                  type="button"
                  className="icon-btn"
                  aria-label="Edit"
                  title="Edit"
                  disabled={!data}
                  onClick={() => setDraft(data?.content ?? "")}
                >
                  <Pencil size={16} />
                </button>
              )}
              <CopyButton text={data?.content ?? ""} />
              <button type="button" className="icon-btn" aria-label="Download" title="Download" onClick={download}>
                <Download size={17} />
              </button>
            </>
          )}
          <button type="button" className="icon-btn" aria-label="Close" title="Close" onClick={onClose}>
            <X size={18} />
          </button>
        </div>
      </header>
      <div className="artifact-body">
        {!data ? null : draft !== null ? (
          <textarea
            aria-label="Artifact content"
            spellCheck={false}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
          />
        ) : canPreview && view === "preview" ? (
          data.kind === "markdown" ? (
            <Markdown text={data.content} />
          ) : (
            <iframe title={data.title} sandbox="allow-scripts" srcDoc={frameDocument(data.content)} />
          )
        ) : (
          <pre>{data.content}</pre>
        )}
      </div>
    </section>
  );
}
