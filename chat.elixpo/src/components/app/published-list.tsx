"use client";

import { ExternalLink } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { CopyButton } from "@/components/chat/markdown";
import { askUnpublish } from "@/components/chat/publish-dialog";
import { api, message } from "@/lib/client";
import type { PublishedState } from "@/lib/publish/types";

const KINDS: Record<PublishedState["kind"], string> = {
  markdown: "Document",
  html: "App",
  react: "App",
  mermaid: "Diagram",
  svg: "Drawing",
  code: "Code",
};

/** Everything of the person's that is public, and the way to take it back. */
export function PublishedList() {
  const [pages, setPages] = useState<PublishedState[] | null>(null);
  const [error, setError] = useState("");
  const load = useCallback(
    () =>
      api<{ published: PublishedState[] }>("/api/published")
        .then((data) => {
          setPages(data.published);
          setError("");
        })
        .catch((reason) => setError(message(reason))),
    [],
  );
  useEffect(() => {
    load();
  }, [load]);
  const update = async (page: PublishedState) => {
    try {
      await api(`/api/artifacts/${page.artifactId}/publish`, { method: "PUT", body: { version: page.latest } });
      toast.success(`Now showing version ${page.latest}`);
      await load();
    } catch (reason) {
      toast.error(message(reason));
    }
  };

  return (
    <div className="app-page">
      <header className="toolbar">
        <div>
          <Link className="back-link" href="/library">
            Library
          </Link>
          <h1>Published pages</h1>
          <p>What you made public. Anyone with a link can open it until you unpublish it.</p>
        </div>
      </header>
      {error && (
        <div className="empty" role="alert">
          <p>{error}</p>
          <button type="button" className="btn" onClick={load}>
            Try again
          </button>
        </div>
      )}
      {!pages && !error && (
        <p className="muted" role="status">
          Loading
        </p>
      )}
      {pages?.length === 0 && (
        <div className="empty">
          <p>Nothing of yours is public. Open a document or app in a chat and press the globe to publish it.</p>
          <Link className="btn btn-dark" href="/chat/new">
            Start a chat
          </Link>
        </div>
      )}
      {pages && pages.length > 0 && (
        <ul className="published-list">
          {pages.map((page) => (
            <li key={page.slug}>
              <div>
                <h2>{page.title}</h2>
                {page.takenDownFor ? (
                  <p className="error">Taken down: {page.takenDownFor}</p>
                ) : (
                  <p>
                    {KINDS[page.kind]}, version {page.version}
                    {page.version === page.latest ? "" : ` of ${page.latest}`}. Opened{" "}
                    {page.views === 1 ? "once" : `${page.views.toLocaleString()} times`}.{" "}
                    {page.indexed ? "Listed in search engines." : "Not in search engines."}
                  </p>
                )}
              </div>
              {!page.takenDownFor && (
                <div className="published-buttons">
                  {page.version !== page.latest && (
                    <button type="button" className="btn btn-small" onClick={() => update(page)}>
                      Update to version {page.latest}
                    </button>
                  )}
                  <CopyButton text={page.url} label={`Copy the link to ${page.title}`} />
                  <a
                    className="icon-btn"
                    href={page.url}
                    target="_blank"
                    rel="noopener"
                    title="Open"
                    aria-label={`Open ${page.title}`}
                  >
                    <ExternalLink size={16} />
                  </a>
                  <button
                    type="button"
                    className="btn btn-small btn-danger"
                    onClick={async () => {
                      if (await askUnpublish(page)) load();
                    }}
                  >
                    Unpublish
                  </button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
