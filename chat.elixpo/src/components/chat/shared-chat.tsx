"use client";

import Link from "next/link";
import { useRef, useState } from "react";
import type { MessageView } from "@/lib/chat/db";
import { ArtifactPanel, type LoadedArtifact } from "./artifact-panel";
import { Message } from "./message";

export function SharedChat({
  title,
  messages,
  artifacts,
}: {
  title: string;
  messages: MessageView[];
  artifacts: LoadedArtifact[];
}) {
  const [open, setOpen] = useState<LoadedArtifact | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  return (
    <main className="thread" style={{ paddingTop: "4rem" }}>
      <p className="meta">Shared chat</p>
      <h1
        style={{
          marginBottom: "2.5rem",
          fontSize: "clamp(2rem, 4vw, 3.2rem)",
          fontWeight: 510,
          letterSpacing: "-0.055em",
          lineHeight: 1.02,
        }}
      >
        {title}
      </h1>
      {messages.map((message) => (
        <Message
          key={message.id}
          message={message}
          readOnly
          onOpenArtifact={(ref) => {
            setOpen(artifacts.find((a) => a.id === ref.id) ?? null);
            dialog.current?.showModal();
          }}
        />
      ))}
      <p style={{ textAlign: "center", paddingTop: "1rem" }}>
        <Link className="btn btn-dark" href="/chat/new">
          Start your own chat
        </Link>
      </p>
      <dialog
        ref={dialog}
        style={{ width: "min(100% - 2rem, 1100px)", height: "86vh" }}
        aria-label="Artifact"
        onClose={() => setOpen(null)}
      >
        {open && (
          <div style={{ display: "grid", height: "100%" }}>
            <ArtifactPanel key={open.id} artifact={open} loaded={open} onClose={() => dialog.current?.close()} />
          </div>
        )}
      </dialog>
    </main>
  );
}
