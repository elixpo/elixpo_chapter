"use client";

import { ChevronLeft, ChevronRight, Download, FileText, LoaderCircle, Image as Picture, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { AssetRef } from "@/lib/agent/events";
import { api, message } from "@/lib/client";
import type { PdfDocument } from "@/lib/documents/pdf";
import { type DocumentPage, documentType, locate, type Unit } from "@/lib/documents/shared";
import { assetUrl } from "./asset";
import { Markdown } from "./markdown";

interface Loaded {
  unit: Unit;
  pages: number;
  note: string;
  page: DocumentPage;
  labels?: string[];
}

const NAMES: Record<Unit, string> = { page: "Page", slide: "Slide", sheet: "Block", part: "Part", lines: "Block" };

/** A file page by page. A PDF is drawn as it looks; every file can be read as text. */
export function DocumentView({ asset, at }: { asset: AssetRef; at?: string }) {
  const isPdf = documentType(asset.mime) === "pdf";
  const [info, setInfo] = useState<Loaded | null>(null);
  const [labels, setLabels] = useState<string[]>([]);
  const [number, setNumber] = useState(at ? 0 : 1);
  const [typed, setTyped] = useState("");
  const [look, setLook] = useState<"page" | "text">(isPdf ? "page" : "text");
  const [error, setError] = useState("");
  const body = useRef<HTMLDivElement>(null);

  // A citation names a place. Its number is known once the names of the pages are here.
  useEffect(() => {
    let current = true;
    api<Loaded>(`/api/documents/${asset.id}?labels`)
      .then((loaded) => {
        if (!current) return;
        const all = loaded.labels ?? [];
        setLabels(all);
        setInfo(loaded);
        setNumber(at ? locate(all, at) : 1);
      })
      .catch((reason) => current && setError(message(reason)));
    return () => {
      current = false;
    };
  }, [asset.id, at]);

  useEffect(() => {
    if (!number || !labels.length) return;
    let current = true;
    setTyped(String(number));
    body.current?.scrollTo({ top: 0 });
    api<Loaded>(`/api/documents/${asset.id}?page=${number}`)
      .then((loaded) => current && setInfo(loaded))
      .catch((reason) => current && setError(message(reason)));
    return () => {
      current = false;
    };
  }, [asset.id, number, labels.length]);

  if (error) {
    return (
      <div className="doc-view">
        <p className="empty">{error}</p>
      </div>
    );
  }
  const pages = info?.pages ?? 0;
  const go = (next: number) => setNumber(Math.min(Math.max(next, 1), pages || 1));
  const shown = info && info.page?.page === number ? info.page : null;
  const name = info ? NAMES[info.unit] : "Page";
  const label = labels[number - 1] ?? "";
  return (
    <section
      className="doc-view"
      aria-label={`Contents of ${asset.name}`}
      onKeyDown={(event) => {
        if ((event.target as HTMLElement).tagName === "INPUT") return;
        if (event.key === "ArrowLeft" || event.key === "PageUp") go(number - 1);
        else if (event.key === "ArrowRight" || event.key === "PageDown") go(number + 1);
        else return;
        event.preventDefault();
      }}
    >
      <div className="doc-bar">
        <button
          type="button"
          className="icon-btn"
          aria-label={`Previous ${name.toLowerCase()}`}
          disabled={number <= 1}
          onClick={() => go(number - 1)}
        >
          <ChevronLeft size={18} />
        </button>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            const wanted = Math.trunc(Number(typed));
            if (wanted) go(wanted);
            else setTyped(String(number));
          }}
        >
          <label>
            {name}{" "}
            <input
              className="input"
              inputMode="numeric"
              value={typed}
              onChange={(event) => setTyped(event.target.value.replace(/\D/g, "").slice(0, 5))}
              onBlur={(event) => event.currentTarget.form?.requestSubmit()}
            />
          </label>{" "}
          of {pages || "…"}
        </form>
        <button
          type="button"
          className="icon-btn"
          aria-label={`Next ${name.toLowerCase()}`}
          disabled={!pages || number >= pages}
          onClick={() => go(number + 1)}
        >
          <ChevronRight size={18} />
        </button>
        {isPdf && (
          <div className="segmented" role="group" aria-label="Show as">
            <button type="button" aria-pressed={look === "page"} title="As it looks" onClick={() => setLook("page")}>
              <Picture size={14} /> Page
            </button>
            <button type="button" aria-pressed={look === "text"} title="As text" onClick={() => setLook("text")}>
              <FileText size={14} /> Text
            </button>
          </div>
        )}
      </div>
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: a region that scrolls must be reachable by keyboard */}
      <div className="doc-body" ref={body} tabIndex={0} role="region" aria-label={label || name}>
        {info?.note && <p className="meta">{info.note}</p>}
        {isPdf && number > 0 && look === "page" ? (
          <PdfPage id={asset.id} number={number} label={label} onFail={() => setLook("text")} />
        ) : !shown ? (
          <Loading />
        ) : (
          <>
            {!/^(p\.|slide|part) /.test(shown.label) && <p className="meta">{shown.label}</p>}
            {shown.text ? (
              info?.unit === "sheet" ? (
                <Markdown text={shown.text} />
              ) : (
                <div className="doc-text">{shown.text}</div>
              )
            ) : (
              <p className="muted">There is no text here.</p>
            )}
          </>
        )}
      </div>
    </section>
  );
}

const Loading = () => (
  <p className="working" role="status">
    <LoaderCircle className="spin" size={16} /> Opening
  </p>
);

function PdfPage({ id, number, label, onFail }: { id: string; number: number; label: string; onFail: () => void }) {
  const [pdf, setPdf] = useState<PdfDocument | null>(null);
  const [drawn, setDrawn] = useState(0);
  const canvas = useRef<HTMLCanvasElement>(null);
  const fail = useRef(onFail);
  fail.current = onFail;

  useEffect(() => {
    let opened: PdfDocument | null = null;
    let current = true;
    (async () => {
      const response = await fetch(assetUrl(id));
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const { openPdfHere } = await import("@/lib/documents/browser");
      opened = await openPdfHere(new Uint8Array(await response.arrayBuffer()));
      if (current) setPdf(opened);
      else void opened.loadingTask.destroy();
    })().catch((error) => {
      console.error("Drawing a PDF failed", error);
      if (current) fail.current();
    });
    return () => {
      current = false;
      void opened?.loadingTask.destroy();
    };
  }, [id]);

  useEffect(() => {
    const target = canvas.current;
    if (!pdf || !target) return;
    let stop = () => {};
    let current = true;
    void import("@/lib/documents/browser").then(({ drawPage }) => {
      if (!current) return;
      const width = Math.min(target.parentElement?.clientWidth ?? 800, 1100) * Math.min(window.devicePixelRatio, 2);
      const drawing = drawPage(pdf, number, target, width);
      stop = drawing.stop;
      drawing.done
        .then(() => current && setDrawn(number))
        // A drawing that was stopped for the next page also ends here.
        .catch(() => current && fail.current());
    });
    return () => {
      current = false;
      stop();
    };
  }, [pdf, number]);

  return (
    <div className="doc-page">
      {!drawn && <Loading />}
      {/* A canvas takes one drawing at a time, so each page gets its own. */}
      <canvas key={number} ref={canvas} role="img" aria-label={label} hidden={!drawn} />
    </div>
  );
}

/** A file opened beside the chat, at the place a reply named. */
export function DocumentPanel({ asset, at, onClose }: { asset: AssetRef; at?: string; onClose: () => void }) {
  return (
    <section className="artifact-panel" aria-label={asset.name}>
      <header>
        <div style={{ minWidth: 0 }}>
          <h2>{asset.name}</h2>
        </div>
        <div>
          <a className="icon-btn" aria-label="Download" title="Download" href={`${assetUrl(asset.id)}?download`}>
            <Download size={17} />
          </a>
          <button type="button" className="icon-btn" aria-label="Close" title="Close" onClick={onClose}>
            <X size={18} />
          </button>
        </div>
      </header>
      <DocumentView key={asset.id} asset={asset} at={at} />
    </section>
  );
}
