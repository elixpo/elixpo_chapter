"use client";

import {
  Code,
  Eye,
  FileDown,
  FileText,
  Globe,
  History,
  MoreHorizontal,
  NotebookPen,
  Pencil,
  Printer,
  X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { Menu, MenuItem, MenuLine, Select } from "@/components/ui/menu";
import type { ArtifactRef } from "@/lib/agent/events";
import { ApiError, api, message } from "@/lib/client";
import { printDocument } from "@/lib/export/print";
import { ArtifactFrame } from "./artifact-frame";
import { CopyButton, Markdown } from "./markdown";
import { PublishDialog } from "./publish-dialog";
import { VersionsDialog } from "./versions-dialog";

const EXTENSIONS = { html: "html", svg: "svg", markdown: "md", code: "txt", mermaid: "mmd", react: "jsx" } as const;

export interface LoadedArtifact extends ArtifactRef {
  content: string;
}

export function ArtifactPanel({
  artifact,
  onClose,
  loaded,
  canPublish = true,
}: {
  artifact: ArtifactRef;
  onClose: () => void;
  loaded?: LoadedArtifact;
  /** Off in a temporary chat. */
  canPublish?: boolean;
}) {
  const [data, setData] = useState<LoadedArtifact | null>(loaded ?? null);
  const [version, setVersion] = useState(artifact.version);
  const [latest, setLatest] = useState(artifact.version);
  const [view, setView] = useState<"preview" | "source">("preview");
  const [draft, setDraft] = useState<string | null>(null);
  const [dialog, setDialog] = useState<"versions" | "publish" | "print" | null>(null);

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

  const keep = (part: BlobPart, extension: string, type = "text/plain") => {
    const url = URL.createObjectURL(new Blob([part], { type }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `${(data?.title ?? "").replace(/[^\p{L}\p{N}_ -]+/gu, "").trim() || "artifact"}.${extension}`;
    link.click();
    URL.revokeObjectURL(url);
  };
  const word = async () => {
    if (!data) return;
    try {
      const { markdownToDocx } = await import("@/lib/export/docx");
      keep(
        markdownToDocx(data.content, data.title),
        "docx",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      );
    } catch (error) {
      console.error(error);
      toast.error("The Word file could not be made. Download it as Markdown instead.");
    }
  };

  const draftPost = async () => {
    const waiting = toast.loading("Saving a draft on LixBlogs");
    const open = (label: string, url: string) => ({ label, onClick: () => window.open(url, "_blank", "noopener") });
    try {
      const { url } = await api<{ url: string }>("/api/connectors/draft", { body: { artifact_id: artifact.id } });
      toast.success("Saved as a private draft", { id: waiting, action: open("Open", url), duration: 10_000 });
    } catch (error) {
      const connect = error instanceof ApiError && error.code === "not_connected";
      toast.error(message(error), {
        id: waiting,
        action: connect ? open("Connect", "/settings?section=connectors") : undefined,
      });
    }
  };

  const canPreview = artifact.kind !== "code";
  return (
    <section className="artifact-panel" aria-label={artifact.title}>
      <header>
        <div style={{ minWidth: 0 }}>
          <h2>{data?.title ?? artifact.title}</h2>
          {latest > 1 && !loaded ? (
            <Select
              label="Version"
              className="select select-plain"
              value={String(version)}
              onChange={(next) => setVersion(Number(next))}
              options={Array.from({ length: latest }, (_, i) => ({
                value: String(latest - i),
                label: `Version ${latest - i}`,
                note: i ? undefined : "Latest",
              }))}
            />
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
              {!loaded && canPublish && (
                <button
                  type="button"
                  className="icon-btn"
                  aria-label="Publish"
                  title="Publish"
                  onClick={() => setDialog("publish")}
                >
                  <Globe size={17} />
                </button>
              )}
              <Menu
                className="icon-btn"
                label="More"
                align="end"
                disabled={!data}
                trigger={<MoreHorizontal size={18} />}
              >
                <MenuItem
                  icon={<FileDown size={17} />}
                  onSelect={() => data && keep(data.content, EXTENSIONS[data.kind])}
                >
                  Download
                </MenuItem>
                {artifact.kind === "markdown" && (
                  <>
                    <MenuItem
                      icon={<Printer size={17} />}
                      note="Choose “Save as PDF”"
                      onSelect={() => setDialog("print")}
                    >
                      Print or PDF
                    </MenuItem>
                    <MenuItem icon={<FileText size={17} />} onSelect={word}>
                      Word document
                    </MenuItem>
                  </>
                )}
                {!loaded && (latest > 1 || artifact.kind === "markdown") && <MenuLine />}
                {!loaded && latest > 1 && (
                  <MenuItem icon={<History size={17} />} onSelect={() => setDialog("versions")}>
                    Compare versions
                  </MenuItem>
                )}
                {!loaded && artifact.kind === "markdown" && (
                  <MenuItem icon={<NotebookPen size={17} />} onSelect={draftPost}>
                    Save as a LixBlogs draft
                  </MenuItem>
                )}
              </Menu>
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
            <ArtifactFrame title={data.title} kind={data.kind} content={data.content} />
          )
        ) : (
          <pre>{data.content}</pre>
        )}
      </div>
      {dialog === "print" && data && <Printout title={data.title} text={data.content} onDone={() => setDialog(null)} />}
      {dialog === "versions" && (
        <VersionsDialog
          id={artifact.id}
          title={data?.title ?? artifact.title}
          onClose={() => setDialog(null)}
          onRestored={(next) => {
            setLatest(next.version);
            setVersion(next.version);
            setDialog(null);
          }}
        />
      )}
      {dialog === "publish" && <PublishDialog artifact={artifact} version={version} onClose={() => setDialog(null)} />}
    </section>
  );
}

/** Renders a document out of sight and hands it to the browser's print window. */
function Printout({ title, text, onDone }: { title: string; text: string; onDone: () => void }) {
  const page = useRef<HTMLDivElement>(null);
  const printed = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: it prints once
  useEffect(() => {
    // React runs effects twice in development.
    if (page.current && !printed.current) printDocument(title, page.current);
    printed.current = true;
    onDone();
  }, []);
  return (
    <div ref={page} hidden>
      <Markdown text={text} />
    </div>
  );
}
