"use client";

import { ArrowRight, RotateCcw } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { Dialog } from "@/components/ui/dialog";
import { Select } from "@/components/ui/menu";
import type { ArtifactRef } from "@/lib/agent/events";
import { api, message } from "@/lib/client";
import { countChanges, diffRows, type Row, type Side } from "@/lib/diff";

interface Version {
  version: number;
  createdAt: number;
  size: number;
}
/** Unchanged lines kept around a change. */
const AROUND = 3;

const when = (time: number) => new Date(time).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

export function VersionsDialog({
  id,
  title,
  onClose,
  onRestored,
}: {
  id: string;
  title: string;
  onClose: () => void;
  onRestored: (artifact: ArtifactRef) => void;
}) {
  const [versions, setVersions] = useState<Version[] | null>(null);
  const [texts, setTexts] = useState<Record<number, string>>({});
  const [from, setFrom] = useState(0);
  const [to, setTo] = useState(0);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api<{ versions: Version[] }>(`/api/artifacts/${id}/versions`)
      .then((data) => {
        setVersions(data.versions);
        setTo(data.versions[0]?.version ?? 0);
        setFrom(data.versions[1]?.version ?? data.versions[0]?.version ?? 0);
      })
      .catch((reason) => setError(message(reason)));
  }, [id]);
  useEffect(() => {
    for (const version of new Set([from, to])) {
      if (!version || texts[version] !== undefined) continue;
      api<{ artifact: { content: string } }>(`/api/artifacts/${id}?version=${version}`)
        .then(({ artifact }) => setTexts((all) => ({ ...all, [version]: artifact.content })))
        .catch((reason) => setError(message(reason)));
    }
  }, [id, from, to, texts]);

  const before = texts[from];
  const after = texts[to];
  const rows = useMemo(
    () => (before === undefined || after === undefined ? null : diffRows(before, after)),
    [before, after],
  );
  const latest = versions?.[0]?.version ?? 0;
  const options = versions?.map((v) => ({
    value: String(v.version),
    label: `Version ${v.version}`,
    note: v.version === latest ? `Latest, ${when(v.createdAt)}` : when(v.createdAt),
  }));
  const restore = async () => {
    setBusy(true);
    try {
      const { artifact } = await api<{ artifact: ArtifactRef }>(`/api/artifacts/${id}/versions`, {
        body: { version: from },
      });
      toast.success(`Version ${from} is back, as version ${artifact.version}`);
      onRestored(artifact);
    } catch (reason) {
      toast.error(message(reason));
      setBusy(false);
    }
  };

  const changes = rows && countChanges(rows);
  return (
    <Dialog title={`Versions of ${title}`} className="versions-dialog" onClose={onClose}>
      {error ? (
        <p className="error" role="alert">
          {error}
        </p>
      ) : (
        options && (
          <div className="versions-bar">
            <Select label="Older version" value={String(from)} options={options} onChange={(v) => setFrom(Number(v))} />
            <ArrowRight size={16} aria-label="compared with" />
            <Select label="Newer version" value={String(to)} options={options} onChange={(v) => setTo(Number(v))} />
            {changes && (
              <span className="versions-count">
                <b data-kind="add">+{changes.added}</b> <b data-kind="del">-{changes.removed}</b>{" "}
                <span className="sr-only">lines added and removed</span>
              </span>
            )}
            {from !== latest && from > 0 && (
              <button type="button" className="btn btn-small" disabled={busy} onClick={restore}>
                <RotateCcw size={14} /> Restore version {from}
              </button>
            )}
          </div>
        )
      )}
      {!error &&
        (!rows ? (
          <p className="muted" role="status">
            Loading
          </p>
        ) : changes?.added || changes?.removed ? (
          <Diff key={`${from}-${to}`} rows={rows} />
        ) : (
          <p className="empty">{from === to ? "Choose two different versions." : "These versions are the same."}</p>
        ))}
    </Dialog>
  );
}

type Block = { rows: Row[]; hidden: boolean };

/** Folds long unchanged stretches. */
function fold(rows: Row[]): Block[] {
  const near = new Set<number>();
  rows.forEach((row, index) => {
    if (!row.same) for (let i = index - AROUND; i <= index + AROUND; i++) near.add(i);
  });
  const out: Block[] = [];
  rows.forEach((row, index) => {
    const hidden = !near.has(index);
    const last = out[out.length - 1];
    if (last?.hidden === hidden) last.rows.push(row);
    else out.push({ rows: [row], hidden });
  });
  // Hiding one or two lines saves nothing.
  return out.map((block) => (block.rows.length < 4 ? { ...block, hidden: false } : block));
}

function Diff({ rows }: { rows: Row[] }) {
  const [open, setOpen] = useState<Set<number>>(new Set());
  return (
    <div className="diff">
      {fold(rows).map((block, index) =>
        block.hidden && !open.has(index) ? (
          <button
            type="button"
            className="diff-more"
            key={index}
            onClick={() => setOpen((current) => new Set(current).add(index))}
          >
            Show {block.rows.length} unchanged lines
          </button>
        ) : (
          <Lines key={index} rows={block.rows} />
        ),
      )}
    </div>
  );
}

/**
 * The same markup serves both layouts: CSS puts the halves side by side on a wide
 * screen and one below the other on a phone, with the removed lines first.
 */
function Lines({ rows }: { rows: Row[] }) {
  const groups: Row[][] = [];
  for (const row of rows) {
    const last = groups[groups.length - 1];
    if (last && last[0].same === row.same) last.push(row);
    else groups.push([row]);
  }
  return groups.map((group, index) => (
    <div className="diff-group" data-same={group[0].same} key={index}>
      {group.map((row, at) => (
        <Line key={`l${at}`} side={row.left} kind={row.same ? "same" : "del"} place={at + 1} />
      ))}
      {group.map((row, at) => (
        <Line key={`r${at}`} side={row.right} kind={row.same ? "same" : "add"} place={at + 1} right />
      ))}
    </div>
  ));
}

function Line({
  side,
  kind,
  place,
  right = false,
}: {
  side?: Side;
  kind: "same" | "del" | "add";
  place: number;
  right?: boolean;
}) {
  return (
    <div
      className="diff-line"
      data-kind={side ? kind : "none"}
      data-right={right}
      style={{ "--row": place } as React.CSSProperties}
    >
      <span aria-hidden="true">{side?.line}</span>
      <span aria-hidden="true">{side && kind === "add" ? "+" : side && kind === "del" ? "-" : ""}</span>
      <code>
        {side && kind !== "same" && <span className="sr-only">{kind === "add" ? "Added: " : "Removed: "}</span>}
        {side?.pieces.map((piece, index) =>
          piece.changed ? <mark key={index}>{piece.text}</mark> : <span key={index}>{piece.text}</span>,
        )}
      </code>
    </div>
  );
}
