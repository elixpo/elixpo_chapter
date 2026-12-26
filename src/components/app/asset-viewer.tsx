"use client";

import { Download, FileText, MessageSquare, MessageSquarePlus, Trash2, WandSparkles, X } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { AssetFigure, assetUrl, Player } from "@/components/chat/asset";
import { carryToChat } from "@/components/chat/composer";
import { DocumentView } from "@/components/chat/document-view";
import { CopyButton } from "@/components/chat/markdown";
import { confirm } from "@/components/ui/confirm";
import type { AssetRef } from "@/lib/agent/events";
import { api, message } from "@/lib/client";
import { documentType } from "@/lib/documents/shared";

export interface LibraryItem extends AssetRef {
  origin: "upload" | "generated";
  model: string | null;
  conversationId: string | null;
  createdAt: number;
  size: number;
}

const bytes = (n: number) =>
  n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`;

/** Leaves a picture for Studio to start from. */
export const carryToStudio = (asset: AssetRef) => sessionStorage.setItem("studio-reference", JSON.stringify(asset));

export async function deleteItem(item: LibraryItem): Promise<boolean> {
  const yes = await confirm({
    title: "Delete this file?",
    text: "It will also disappear from chats that use it.",
    action: "Delete",
    danger: true,
  });
  if (!yes) return false;
  try {
    await api(`/api/assets/${item.id}`, { method: "DELETE" });
    return true;
  } catch (error) {
    toast.error(message(error));
    return false;
  }
}

/** A picture or video in a grid. A file that cannot load says so instead of leaving a gap. */
export function Thumb({ item }: { item: AssetRef }) {
  const [failed, setFailed] = useState(false);
  if (failed) return <span className="thumb-missing">This file did not load</span>;
  if (item.kind === "image") {
    return (
      <img src={assetUrl(item.id)} alt={item.prompt || item.name} loading="lazy" onError={() => setFailed(true)} />
    );
  }
  if (item.kind === "video") {
    return <video src={`${assetUrl(item.id)}#t=0.1`} muted preload="metadata" onError={() => setFailed(true)} />;
  }
  return (
    <span className="thumb-file">
      <FileText size={26} />
      {documentType(item.mime) && <small>{documentType(item.mime)?.toUpperCase()}</small>}
    </span>
  );
}

export function AssetViewer({
  item,
  onClose,
  onDeleted,
}: {
  item: LibraryItem;
  onClose: () => void;
  onDeleted: (id: string) => void;
}) {
  const router = useRouter();
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    dialog.current?.showModal();
    // A page number box in focus would open the keyboard on a phone.
    dialog.current?.querySelector<HTMLElement>(".viewer-close")?.focus();
  }, []);
  const attachable = item.kind === "image" || item.kind === "file";

  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: Escape already closes a dialog
    <dialog
      ref={dialog}
      className="viewer"
      aria-label={item.prompt || item.name}
      onClose={onClose}
      onClick={(event) => event.target === dialog.current && dialog.current?.close()}
    >
      <div className="viewer-media" data-document={item.kind === "file" && Boolean(documentType(item.mime))}>
        {item.kind === "file" &&
          (documentType(item.mime) ? <DocumentView asset={item} /> : <AssetFigure asset={item} />)}
        {item.kind === "image" && <Thumb item={item} />}
        {(item.kind === "video" || item.kind === "audio") && <Player asset={item} />}
      </div>
      <div className="viewer-side">
        <button
          type="button"
          className="icon-btn viewer-close"
          aria-label="Close"
          onClick={() => dialog.current?.close()}
        >
          <X size={18} />
        </button>
        {item.prompt ? (
          <>
            <h2>Description</h2>
            <p className="viewer-prompt">{item.prompt}</p>
            <CopyButton text={item.prompt} />
          </>
        ) : (
          <h2>{item.name}</h2>
        )}
        <dl>
          <dt>{item.origin === "upload" ? "Added" : "Made"}</dt>
          <dd>{new Date(item.createdAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}</dd>
          {item.model && (
            <>
              <dt>Model</dt>
              <dd>{item.model.split("/").pop()}</dd>
            </>
          )}
          <dt>Size</dt>
          <dd>{bytes(item.size)}</dd>
        </dl>
        <div className="viewer-actions">
          {attachable && (
            <button
              type="button"
              className="btn btn-dark"
              onClick={() => {
                carryToChat(item);
                router.push("/chat/new");
              }}
            >
              <MessageSquarePlus size={16} /> Use in a chat
            </button>
          )}
          {item.kind === "image" && (
            <button
              type="button"
              className="btn"
              onClick={() => {
                carryToStudio(item);
                dialog.current?.close();
                router.push("/studio?mode=image");
              }}
            >
              <WandSparkles size={16} /> Edit in Studio
            </button>
          )}
          <a className="btn" href={`${assetUrl(item.id)}?download`}>
            <Download size={16} /> Download
          </a>
          {item.conversationId && (
            <button type="button" className="btn" onClick={() => router.push(`/chat/${item.conversationId}`)}>
              <MessageSquare size={16} /> Open its chat
            </button>
          )}
          <button
            type="button"
            className="btn btn-danger"
            onClick={async () => {
              if (await deleteItem(item)) {
                onDeleted(item.id);
                dialog.current?.close();
              }
            }}
          >
            <Trash2 size={16} /> Delete
          </button>
        </div>
      </div>
    </dialog>
  );
}
