"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { type AgentEvent, type AssetRef, applyEvent, type Part } from "@/lib/agent/events";
import { api, failure, message } from "@/lib/client";
import type { PackId } from "@/lib/models/packs";
import type { Conversation, MessageView } from "./db";

export interface SendOptions {
  text: string;
  attachments?: AssetRef[];
  pack: PackId;
  projectId?: string;
  editMessageId?: string;
  regenerate?: boolean;
}

/** Reads the newline-delimited events of one turn. */
async function* readEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<AgentEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  while (true) {
    const { done, value } = await reader.read();
    buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) if (line.trim()) yield JSON.parse(line) as AgentEvent;
    if (done) return;
  }
}

export function useAgent(initialId?: string) {
  const [chat, setChat] = useState<Conversation | null>(null);
  const [messages, setMessages] = useState<MessageView[]>([]);
  const [status, setStatus] = useState<"idle" | "loading" | "running">(initialId ? "loading" : "idle");
  const [progress, setProgress] = useState("");
  const [error, setError] = useState<{ message: string; code: string } | null>(null);
  const abort = useRef<AbortController | null>(null);
  const chatId = useRef(initialId);

  const load = useCallback(async (id: string) => {
    const data = await api<{ chat: Conversation; messages: MessageView[] }>(`/api/chats/${id}`);
    setChat(data.chat);
    setMessages(data.messages);
  }, []);

  useEffect(() => {
    if (!initialId) return;
    load(initialId)
      .catch((reason) => setError({ message: message(reason), code: "load" }))
      .finally(() => setStatus("idle"));
  }, [initialId, load]);

  // Leaving the page stops the turn; the server saves what it had.
  useEffect(() => () => abort.current?.abort(), []);

  const send = useCallback(
    async (options: SendOptions) => {
      const controller = new AbortController();
      abort.current = controller;
      setStatus("running");
      setError(null);
      setProgress("");

      const now = Date.now();
      const draft: MessageView = {
        id: `draft-${now}`,
        role: "assistant",
        parts: [],
        model: null,
        status: "complete",
        rating: null,
        createdAt: now,
      };
      const asked: MessageView = {
        ...draft,
        id: `asked-${now}`,
        role: "user",
        parts: [
          ...(options.attachments ?? []).map((asset): Part => ({ type: "asset", asset })),
          ...(options.text ? [{ type: "text", text: options.text } as Part] : []),
        ],
      };
      setMessages((current) => {
        if (options.regenerate) {
          const lastUser = current.map((m) => m.role).lastIndexOf("user");
          return [...current.slice(0, lastUser + 1), draft];
        }
        const cut = options.editMessageId ? current.findIndex((m) => m.id === options.editMessageId) : -1;
        return [...(cut === -1 ? current : current.slice(0, cut)), asked, draft];
      });
      const patch = (change: (m: MessageView) => MessageView) =>
        setMessages((current) => current.map((m) => (m.id === draft.id ? change(m) : m)));

      try {
        const response = await fetch("/api/chat", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: controller.signal,
          body: JSON.stringify({
            text: options.text,
            pack: options.pack,
            attachments: options.attachments?.map((a) => a.id),
            conversation_id: chatId.current,
            project_id: chatId.current ? undefined : options.projectId,
            edit_message_id: options.editMessageId,
            regenerate: options.regenerate,
          }),
        });
        if (!response.ok || !response.body) throw await failure(response);
        for await (const event of readEvents(response.body)) {
          if (event.type === "started") {
            const isNew = !chatId.current;
            chatId.current = event.conversation_id;
            // Changes the address without remounting the page mid-stream.
            if (isNew) window.history.replaceState(null, "", `/chat/${event.conversation_id}`);
            patch((m) => ({ ...m, model: event.model }));
          } else if (event.type === "progress") setProgress(event.label);
          else if (event.type === "failed") setError({ message: event.reason, code: event.code });
          else patch((m) => ({ ...m, parts: applyEvent(m.parts, event) }));
          if (event.type === "text") setProgress("");
        }
      } catch (reason) {
        if (!controller.signal.aborted) {
          setError({ message: message(reason), code: (reason as { code?: string }).code ?? "error" });
        }
      } finally {
        // Saved ids replace the draft ones, so editing and rating work next.
        if (chatId.current) {
          if (controller.signal.aborted) await new Promise((resolve) => setTimeout(resolve, 600));
          await load(chatId.current).catch(() => {});
          window.dispatchEvent(new Event("chats-changed"));
        } else {
          setMessages((current) => current.filter((m) => m.id !== draft.id));
        }
        setStatus("idle");
        setProgress("");
      }
    },
    [load],
  );

  const stop = useCallback(() => abort.current?.abort(), []);
  return { chat, setChat, messages, setMessages, status, progress, error, setError, send, stop, chatId };
}
