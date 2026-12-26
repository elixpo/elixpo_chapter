"use client";

import { ExternalLink } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { confirm } from "@/components/ui/confirm";
import { Dialog } from "@/components/ui/dialog";
import type { ArtifactRef } from "@/lib/agent/events";
import { api, message } from "@/lib/client";
import type { PublishedState } from "@/lib/publish/types";
import { CopyButton } from "./markdown";

export async function askUnpublish(page: Pick<PublishedState, "title" | "artifactId">): Promise<boolean> {
  const yes = await confirm({
    title: "Unpublish this page?",
    text: `The address of “${page.title}” stops working at once. If you publish it again, it gets a new address.`,
    action: "Unpublish",
    danger: true,
  });
  if (!yes) return false;
  try {
    await api(`/api/artifacts/${page.artifactId}/publish`, { method: "DELETE" });
    toast.success("Unpublished");
    return true;
  } catch (error) {
    toast.error(message(error));
    return false;
  }
}

export function PublishDialog({
  artifact,
  version,
  onClose,
}: {
  artifact: ArtifactRef;
  /** The version being looked at. It is the one that is published first. */
  version: number;
  onClose: () => void;
}) {
  const [page, setPage] = useState<PublishedState | null | undefined>(undefined);
  const [listed, setListed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const path = `/api/artifacts/${artifact.id}/publish`;
  useEffect(() => {
    api<{ published: PublishedState | null }>(path)
      .then(({ published }) => setPage(published))
      .catch((reason) => setError(message(reason)));
  }, [path]);

  const save = async (body: { version?: number; indexed?: boolean }, done: string) => {
    setBusy(true);
    try {
      const { published } = await api<{ published: PublishedState }>(path, { method: "PUT", body });
      setPage(published);
      toast.success(done);
    } catch (reason) {
      toast.error(message(reason));
    }
    setBusy(false);
  };
  const searchRow = (checked: boolean, change: (on: boolean) => void) => (
    <label className="switch-row">
      <span>
        <strong>Let search engines list it</strong>
        <p>Off means only people with the link find it.</p>
      </span>
      <input
        type="checkbox"
        className="switch"
        checked={checked}
        disabled={busy}
        onChange={(event) => change(event.target.checked)}
      />
    </label>
  );

  return (
    <Dialog title={page ? "Published" : "Publish"} onClose={onClose}>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {page === undefined && !error && (
        <p className="muted" role="status">
          Loading
        </p>
      )}
      {page === null && (
        <>
          <p className="muted publish-text">
            “{artifact.title}” gets its own public address. Anyone with the link can open version {version} and make a
            copy of it. The chat stays private, and later changes are not shown until you update the page.
          </p>
          {searchRow(listed, setListed)}
          <div className="dialog-actions">
            <button type="button" className="btn" onClick={onClose}>
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-dark"
              disabled={busy}
              onClick={() => save({ version, indexed: listed }, "Published")}
            >
              Publish
            </button>
          </div>
        </>
      )}
      {page?.takenDownFor && (
        <p className="skill-note" role="status">
          This page was taken down: {page.takenDownFor} It cannot be published again. If you think this is a mistake,
          write to hello@elixpo.com.
        </p>
      )}
      {page && !page.takenDownFor && (
        <>
          <div className="publish-link">
            <input
              className="input"
              readOnly
              aria-label="Public address"
              value={page.url}
              onFocus={(event) => event.target.select()}
            />
            <CopyButton text={page.url} label="Copy the link" />
            <a className="icon-btn" href={page.url} target="_blank" rel="noopener" aria-label="Open the page">
              <ExternalLink size={17} />
            </a>
          </div>
          <div className="switch-row">
            <span>
              <strong>
                Showing version {page.version}
                {page.version === page.latest ? ", the latest" : ""}
              </strong>
              <p>
                {page.views === 1 ? "Opened once" : `Opened ${page.views.toLocaleString()} times`}. Visitors are not
                tracked.
              </p>
            </span>
            {page.version !== page.latest && (
              <button
                type="button"
                className="btn btn-dark btn-small"
                disabled={busy}
                onClick={() => save({ version: page.latest }, `Now showing version ${page.latest}`)}
              >
                Update to version {page.latest}
              </button>
            )}
          </div>
          {searchRow(page.indexed, (indexed) =>
            save({ indexed }, indexed ? "Search engines may list it" : "Hidden from search engines"),
          )}
          <div className="dialog-actions">
            <button
              type="button"
              className="btn btn-danger"
              onClick={async () => {
                if (await askUnpublish(page)) setPage(null);
              }}
            >
              Unpublish
            </button>
            <button type="button" className="btn btn-dark" onClick={onClose}>
              Done
            </button>
          </div>
        </>
      )}
    </Dialog>
  );
}
