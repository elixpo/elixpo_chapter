"use client";

import { useEffect, useState } from "react";
import type { ArtifactRef } from "@/lib/agent/events";
import { frameDocument, RUNTIMES, SANDBOX } from "@/lib/publish/frame";

const loaded = new Map<string, Promise<string>>();

/** Diagrams and components need a large file, so it is fetched on first use and kept. */
function runtime(file: string): Promise<string> {
  let text = loaded.get(file);
  if (!text) {
    text = fetch(file).then((response) => {
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return response.text();
    });
    text.catch(() => loaded.delete(file));
    loaded.set(file, text);
  }
  return text;
}

/**
 * Artifact code is untrusted. It runs in a frame with an opaque origin, so it
 * cannot reach the page, cookies or storage, and the policy blocks the network.
 */
export function ArtifactFrame({ title, kind, content }: { title: string; kind: ArtifactRef["kind"]; content: string }) {
  const file = RUNTIMES[kind];
  const [code, setCode] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!file) return;
    let current = true;
    setFailed(false);
    runtime(file)
      .then((text) => current && setCode(text))
      .catch(() => current && setFailed(true));
    return () => {
      current = false;
    };
  }, [file]);
  if (file && code === null) {
    return (
      <p className="frame-wait" role="status">
        {failed ? "The preview could not be loaded. Check your connection and open it again." : "Preparing the preview"}
      </p>
    );
  }
  return <iframe title={title} sandbox={SANDBOX} srcDoc={frameDocument(kind, content, code ?? "")} />;
}
