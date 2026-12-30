"use client";

import { AudioLines, Check, FileText, Film, X } from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import type { AssetRef } from "@/lib/agent/events";
import { api, message } from "@/lib/client";
import { assetUrl } from "./asset";

const ICONS = { video: Film, audio: AudioLines, file: FileText };

/** Attaches files that are already in the library. Videos cannot be read by the chat models. */
export function LibraryPicker({
  chosen,
  room,
  onAdd,
  onClose,
}: {
  chosen: AssetRef[];
  room: number;
  onAdd: (assets: AssetRef[]) => void;
  onClose: () => void;
}) {
  const [items, setItems] = useState<AssetRef[] | null>(null);
  const [picked, setPicked] = useState<AssetRef[]>([]);
  const dialog = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    dialog.current?.showModal();
    api<{ assets: AssetRef[] }>("/api/assets")
      .then(({ assets }) => setItems(assets.filter((a) => a.kind === "image" || a.kind === "file")))
      .catch((error) => toast.error(message(error)));
  }, []);

  const free = items?.filter((item) => !chosen.some((c) => c.id === item.id));
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: Escape already closes a dialog
    <dialog
      ref={dialog}
      className="dialog-wide"
      aria-label="Add from library"
      onClose={onClose}
      onClick={(event) => event.target === dialog.current && dialog.current?.close()}
    >
      <div className="dialog-body">
        <div className="toolbar">
          <h2>Add from library</h2>
          <button type="button" className="icon-btn" aria-label="Close" onClick={() => dialog.current?.close()}>
            <X size={18} />
          </button>
        </div>
        {free?.length === 0 && (
          <p className="empty">
            No pictures or files to add. <Link href="/studio">Make one in Studio</Link>
          </p>
        )}
        <div className="pick-grid">
          {free?.map((item) => {
            const on = picked.some((p) => p.id === item.id);
            const Icon = item.kind === "image" ? null : ICONS[item.kind];
            return (
              <button
                type="button"
                key={item.id}
                aria-pressed={on}
                disabled={!on && picked.length >= room}
                onClick={() => setPicked(on ? picked.filter((p) => p.id !== item.id) : [...picked, item])}
              >
                {Icon ? <Icon size={26} /> : <img src={assetUrl(item.id)} alt="" loading="lazy" />}
                <span className="clamp">{item.prompt || item.name}</span>
                {on && <Check className="pick-mark" size={15} />}
              </button>
            );
          })}
        </div>
        <div className="dialog-actions">
          <button
            type="button"
            className="btn btn-dark"
            disabled={!picked.length}
            onClick={() => {
              onAdd(picked);
              dialog.current?.close();
            }}
          >
            {picked.length ? `Add ${picked.length}` : "Add"}
          </button>
        </div>
      </div>
    </dialog>
  );
}
