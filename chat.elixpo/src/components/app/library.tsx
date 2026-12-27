"use client";

import { AudioLines, Globe, Search } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { assetUrl } from "@/components/chat/asset";
import { Select } from "@/components/ui/menu";
import { api, message } from "@/lib/client";
import { AssetViewer, type LibraryItem, Thumb } from "./asset-viewer";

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
  const [origin, setOrigin] = useState("");
  const [sort, setSort] = useState("new");
  const [query, setQuery] = useState("");
  const [items, setItems] = useState<LibraryItem[] | null>(null);
  const [more, setMore] = useState(false);
  const [open, setOpen] = useState<LibraryItem | null>(null);

  const load = useCallback(
    async (offset = 0) => {
      const search = new URLSearchParams({ sort, offset: String(offset) });
      if (kind) search.set("kind", kind);
      if (origin) search.set("origin", origin);
      if (query.trim()) search.set("q", query.trim());
      const { assets } = await api<{ assets: LibraryItem[] }>(`/api/assets?${search}`);
      return assets;
    },
    [kind, origin, query, sort],
  );

  useEffect(() => {
    let current = true;
    const timer = setTimeout(
      () =>
        load()
          .then((assets) => {
            if (!current) return;
            setItems(assets);
            setMore(assets.length === PAGE);
          })
          .catch((error) => current && toast.error(message(error))),
      query ? 250 : 0,
    );
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [load, query]);

  const filtered = Boolean(kind || origin || query.trim());
  return (
    <div className="app-page">
      <header className="toolbar">
        <h1>Library</h1>
        <Link className="btn library-published" href="/library/published">
          <Globe size={16} /> Published pages
        </Link>
        <label className="search-field">
          <Search size={16} />
          <input
            type="search"
            placeholder="Find by name or description"
            aria-label="Find in your library"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
      </header>
      <div className="toolbar">
        <div className="segmented" role="group" aria-label="File type">
          {KINDS.map(([value, label]) => (
            <button type="button" key={label} aria-pressed={kind === value} onClick={() => setKind(value)}>
              {label}
            </button>
          ))}
        </div>
        <div className="toolbar-group">
          <Select
            label="Sort"
            align="end"
            value={sort}
            onChange={setSort}
            options={[
              { value: "new", label: "Newest first" },
              { value: "old", label: "Oldest first" },
              { value: "name", label: "By name" },
              { value: "size", label: "Largest first" },
            ]}
          />
          <Select
            label="Source"
            align="end"
            value={origin}
            onChange={setOrigin}
            options={[
              { value: "", label: "Made and attached" },
              { value: "generated", label: "Made here" },
              { value: "upload", label: "Attached by me" },
            ]}
          />
        </div>
      </div>
      {items?.length === 0 && (
        <div className="empty">
          {filtered ? (
            <p>Nothing matches.</p>
          ) : (
            <>
              <p>Pictures, videos and files you make or attach are kept here.</p>
              <Link className="btn btn-dark" href="/studio">
                Make something in Studio
              </Link>
            </>
          )}
        </div>
      )}
      <div className="gallery">
        {items?.map((item) => (
          <article key={item.id}>
            {item.kind === "audio" ? (
              <div className="gallery-audio">
                <AudioLines size={26} />
                {/* biome-ignore lint/a11y/useMediaCaption: the text is shown below */}
                <audio controls preload="none" src={assetUrl(item.id)} />
              </div>
            ) : (
              <button
                type="button"
                className="gallery-open"
                aria-label={`Open ${item.prompt || item.name}`}
                onClick={() => setOpen(item)}
              >
                <Thumb item={item} />
              </button>
            )}
            <button type="button" className="gallery-name" onClick={() => setOpen(item)}>
              <span>{item.prompt || item.name}</span>
              <small>{new Date(item.createdAt).toLocaleDateString()}</small>
            </button>
          </article>
        ))}
      </div>
      {more && items?.length ? (
        <p className="more">
          <button
            type="button"
            className="btn"
            onClick={() =>
              load(items.length)
                .then((next) => {
                  setItems([...items, ...next]);
                  setMore(next.length === PAGE);
                })
                .catch((error) => toast.error(message(error)))
            }
          >
            Show more
          </button>
        </p>
      ) : null}
      {open && (
        <AssetViewer
          key={open.id}
          item={open}
          onClose={() => setOpen(null)}
          onDeleted={(id) => setItems((all) => all?.filter((a) => a.id !== id) ?? null)}
        />
      )}
    </div>
  );
}
