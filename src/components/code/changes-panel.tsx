"use client";

import { ChevronRight, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { api, message } from "@/lib/client";
import { type DiffFile, parsePatch } from "@/lib/code/diff";
import type { ChangedFile, SessionView } from "@/lib/code/sessions";
import { Counts, totals } from "./parts";

/** Files with more lines than this start closed, and lines past the second number are left out. */
const LONG = 400;
const MAX_LINES = 3000;
const SIGNS = { add: "+", remove: "-", same: " ", hunk: "" };

function Diff({ file }: { file: DiffFile }) {
  // A mark for left out lines says nothing above the first line.
  const lines = file.lines
    .slice(0, MAX_LINES)
    .filter((line, i, all) => i > 0 || line.kind !== "hunk" || line.text || (all[1]?.before ?? all[1]?.after ?? 1) > 1);
  return (
    // biome-ignore lint/a11y/noNoninteractiveTabindex: long lines are scrolled with the keyboard
    <section className="diff" aria-label={`Changes in ${file.path}`} tabIndex={0}>
      <table>
        <tbody>
          {lines.map((line, index) => (
            <tr key={index} data-kind={line.kind}>
              <td className="diff-number">{line.before}</td>
              <td className="diff-number">{line.after}</td>
              <td className="diff-line">
                {line.kind === "hunk" ? (
                  <span>{line.text || "···"}</span>
                ) : (
                  <>
                    <span className="diff-sign">{SIGNS[line.kind]}</span>
                    {line.text}
                  </>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {file.lines.length > MAX_LINES && <p className="diff-note">The rest of this file is in the patch.</p>}
    </section>
  );
}

function FileChange({ file, diff, open }: { file: ChangedFile; diff?: DiffFile; open: boolean }) {
  const slash = file.path.lastIndexOf("/") + 1;
  return (
    <details className="diff-file" open={open}>
      <summary>
        <ChevronRight size={15} />
        <span className="diff-path" title={file.path}>
          <span>{file.path.slice(0, slash)}</span>
          <strong>{file.path.slice(slash)}</strong>
        </span>
        {file.status !== "changed" && (
          <span className="diff-status">{file.status === "added" ? "New" : "Deleted"}</span>
        )}
        {file.added !== null && <Counts added={file.added} removed={file.removed ?? 0} />}
      </summary>
      {!diff ? (
        <p className="diff-note">This change is too large to show here. Download the project to see it.</p>
      ) : diff.binary ? (
        <p className="diff-note">This is not a text file.</p>
      ) : diff.lines.length ? (
        <Diff file={diff} />
      ) : (
        <p className="diff-note">No lines to show. The file is empty, or only its permissions changed.</p>
      )}
    </details>
  );
}

export function ChangesPanel({ session, onClose }: { session: SessionView; onClose: () => void }) {
  const [patch, setPatch] = useState<{ patch: string; cut: boolean } | null>(null);
  const [failed, setFailed] = useState("");
  const [tries, setTries] = useState(0);
  // The files are a new list with every load, so what they say decides when to fetch.
  const version = `${session.files.map((f) => `${f.path}:${f.added}:${f.removed}`).join("|")}${session.updatedAt}`;

  // biome-ignore lint/correctness/useExhaustiveDependencies: fetched again when the changes are others, or by hand
  useEffect(() => {
    const controller = new AbortController();
    setFailed("");
    api<{ patch: string; cut: boolean }>(`/api/code/${session.id}/diff`, { signal: controller.signal })
      .then(setPatch)
      .catch((error) => controller.signal.aborted || setFailed(message(error)));
    return () => controller.abort();
  }, [session.id, version, tries]);

  const diffs = useMemo(() => {
    const files = parsePatch(patch?.patch ?? "");
    // The last file of a patch that was cut is not whole.
    if (patch?.cut) files.pop();
    return new Map(files.map((file) => [file.path, file]));
  }, [patch]);

  const { files } = session;
  return (
    <section className="artifact-panel" aria-label="Changes">
      <header>
        <div className="diff-title">
          <h2>
            {files.length} changed {files.length === 1 ? "file" : "files"}
          </h2>
          {files.length > 0 && <Counts {...totals(files)} />}
        </div>
        <div>
          <button type="button" className="icon-btn" aria-label="Close" title="Close" onClick={onClose}>
            <X size={18} />
          </button>
        </div>
      </header>
      <div className="artifact-body">
        {session.status === "working" && files.length > 0 && (
          <p className="diff-note">These are the changes up to the last finished request.</p>
        )}
        {failed ? (
          <div className="notice diff-failed" role="alert">
            <span>{failed}</span>
            <button type="button" className="btn btn-small" onClick={() => setTries((n) => n + 1)}>
              Try again
            </button>
          </div>
        ) : !files.length ? (
          <p className="diff-note">
            {session.status === "working" || session.status === "starting"
              ? "Changes are shown here when Crumb has finished."
              : "Nothing has changed yet."}
          </p>
        ) : (
          patch &&
          files.map((file) => {
            const diff = diffs.get(file.path);
            return (
              <FileChange
                key={file.path}
                file={file}
                diff={diff}
                open={(diff?.lines.length ?? 0) <= LONG && files.length <= 12 && file.status !== "deleted"}
              />
            );
          })
        )}
      </div>
    </section>
  );
}
