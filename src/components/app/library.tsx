"use client";

import { AudioLines, Download, FileText, MessageSquare, Trash2 } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { assetUrl } from "@/components/chat/asset";
import type { AssetRef } from "@/lib/agent/events";
import { api, message } from "@/lib/client";

interface Item extends AssetRef {
  origin: "upload" | "generated";
  conversationId: string | null;
  createdAt: number;
}
const KINDS = [
  ["", "All"],
  ["image", "Images"],
  ["video", "Videos"],
  ["audio", "Audio"],
  ["file", "Files"],
] as const;
const PAGE = 60;

export function Library() {
  const [kind, setKind] = useState("");
  const [items, setItems] = useState<Item[] | null>(null);
  const [more, setMore] = useState(false);

  const load = useCallback(async (filter: string, before?: number) => {
    const query = new URLSearchParams();
    if (filter) query.set("kind", filter);
    if (before) query.set("before", String(before));
    const { assets } = await api<{ assets: Item[] }>(`/api/assets?${query}`);
    setMore(assets.length === PAGE);
    return assets;
  }, []);

  useEffect(() => {
    let current = true;
    setItems(null);
    load(kind)
      .then((assets) => current && setItems(assets))
      .catch((error) => current && toast.error(message(error)));
    return () => {
      current = false;
    };
  }, [kind, load]);

  const remove = async (item: Item) => {
    if (!window.confirm(`Delete "${item.name}"? It will also disappear from chats that use it.`)) return;
    try {
      await api(`/api/assets/${item.id}`, { method: "DELETE" });
      setItems((all) => all?.filter((a) => a.id !== item.id) ?? null);
    } catch (error) {
      toast.error(message(error));
    }
  };

  return (
    <div className="app-page">
      <header>
        <h1>Library</h1>
        <p>Everything you have made or attached.</p>
      </header>
      <div className="toolbar">
        <div className="segmented" role="group" aria-label="File type">
          {KINDS.map(([value, label]) => (
            <button type="button" key={label} aria-pressed={kind === value} onClick={() => setKind(value)}>
              {label}
            </button>
          ))}
        </div>
      </div>
      {items?.length === 0 && (
        <p className="empty">
          Nothing here yet.{" "}
          <Link href="/studio" style={{ textDecoration: "underline" }}>
            Make something in Studio
          </Link>
        </p>
      )}
      <div className="card-grid">
        {items?.map((item) => (
          <article className="card" key={item.id}>
            {item.kind === "image" ? (
              <a href={assetUrl(item.id)} target="_blank" rel="noreferrer">
                <img className="card-media" src={assetUrl(item.id)} alt={item.prompt || item.name} loading="lazy" />
              </a>
            ) : item.kind === "video" ? (
              // biome-ignore lint/a11y/useMediaCaption: generated media has no caption track
              <video className="card-media" src={assetUrl(item.id)} controls preload="metadata" />
            ) : (
              <div className="card-media" style={{ display: "grid", placeItems: "center", padding: "1rem" }}>
                {item.kind === "audio" ? (
                  <div style={{ width: "100%", display: "grid", justifyItems: "center", gap: "1rem" }}>
                    <AudioLines size={34} />
                    {/* biome-ignore lint/a11y/useMediaCaption: the prompt is shown below */}
                    <audio controls preload="none" src={assetUrl(item.id)} style={{ width: "100%" }} />
                  </div>
                ) : (
                  <FileText size={34} />
                )}
              </div>
            )}
            <div className="card-body">
              <p className="clamp">{item.prompt || item.name}</p>
            </div>
            <div className="card-actions">
              <span className="meta">{new Date(item.createdAt).toLocaleDateString()}</span>
              <span>
                {item.conversationId && (
                  <Link
                    className="icon-btn"
                    aria-label="Open chat"
                    title="Open chat"
                    href={`/chat/${item.conversationId}`}
                  >
                    <MessageSquare size={16} />
                  </Link>
                )}
                <a className="icon-btn" aria-label="Download" title="Download" href={`${assetUrl(item.id)}?download`}>
                  <Download size={16} />
                </a>
                <button
                  type="button"
                  className="icon-btn"
                  aria-label="Delete"
                  title="Delete"
                  onClick={() => remove(item)}
                >
                  <Trash2 size={16} />
                </button>
              </span>
            </div>
          </article>
        ))}
      </div>
      {more && items?.length ? (
        <p style={{ marginTop: "2rem", textAlign: "center" }}>
          <button
            type="button"
            className="btn"
            onClick={() =>
              load(kind, items[items.length - 1].createdAt)
                .then((next) => setItems([...items, ...next]))
                .catch((error) => toast.error(message(error)))
            }
          >
            Show more
          </button>
        </p>
      ) : null}
    </div>
  );
}
