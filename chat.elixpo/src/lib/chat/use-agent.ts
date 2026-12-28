"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { type AgentEvent, type AssetRef, applyEvent, type Part } from "@/lib/agent/events";
import { ApiError, api, failure, message } from "@/lib/client";
import type { Effort, Focus, PackId } from "@/lib/models/packs";
import type { SkillRef } from "@/lib/skills/types";
import type { Conversation, MessageView } from "./db";
import { onNews, tellTabs } from "./news";

export interface SendOptions {
  text: string;
  attachments?: AssetRef[];
  /** Attachments uploaded in the message box, not taken from the library. */
  uploads?: string[];
  pack: PackId;
  model?: string;
  effort?: Effort;
  focus?: Focus;
  skill?: SkillRef;
  projectId?: string;
  editMessageId?: string;
  regenerate?: boolean;
  /** Starts a research plan. No message of the person is added. */
  research?: { id: string; questions: string[]; answer: string };
}

export interface Origin {
  id: string;
  /** Null when the first chat was deleted. */
  title: string | null;
}

interface Loaded {
  chat: Conversation;
  messages: MessageView[];
  run: string | null;
  origin: Origin | null;
}

/** Reads the newline-delimited events of one turn, as many at a time as arrive together. */
export async function* readEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<AgentEvent[]> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  while (true) {
    const { done, value } = await reader.read();
    buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    const events = lines.filter((line) => line.trim()).map((line) => JSON.parse(line) as AgentEvent);
    if (events.length) yield events;
    if (done) return;
  }
}

const draftOf = (role: "user" | "assistant", parts: Part[] = []): MessageView => ({
  id: `${role}-${Date.now()}`,
  role,
  parts,
  model: null,
  status: "complete",
  rating: null,
  createdAt: Date.now(),
});

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** How often a lost connection is tried again before giving up. */
const RETRIES = 8;

/**
 * One chat on the page. A turn runs on the server by itself: this only reads it,
 * so the page can be closed, reloaded or opened twice while an answer is written.
 */
export function useAgent(initialId?: string, temporary = false) {
  const [chat, setChat] = useState<Conversation | null>(null);
  const [origin, setOrigin] = useState<Origin | null>(null);
  const [messages, setMessages] = useState<MessageView[]>([]);
  const [status, setStatus] = useState<"idle" | "loading" | "running">(initialId ? "loading" : "idle");
  const [progress, setProgress] = useState("");
  const [error, setError] = useState<{ message: string; code: string } | null>(null);
  const chatId = useRef(initialId);
  /** Ends reading when the page is left. The turn goes on. */
  const reading = useRef<AbortController | null>(null);
  const run = useRef<string | null>(null);
  const stopping = useRef(false);

  /** Shows the saved chat and returns the turn that is running in it, if any. */
  const load = useCallback(async (id: string) => {
    const data = await api<Loaded>(`/api/chats/${id}`);
    setChat(data.chat);
    setOrigin(data.origin);
    setMessages(data.messages);
    return data.run;
  }, []);

  /** Reads a turn into the draft until its last event, joining again when the connection drops. */
  const follow = useCallback(
    async (draft: string, signal: AbortSignal, first?: ReadableStream<Uint8Array>) => {
      let seen = 0;
      let body: ReadableStream<Uint8Array> | null = first ?? null;
      for (let tries = 0; tries <= RETRIES; ) {
        try {
          if (!body) {
            const response = await fetch(`/api/runs/${run.current}/events?from=${seen}`, { signal });
            // It has ended and the answer is saved.
            if (response.status === 410 || response.status === 404) return;
            if (!response.ok || !response.body) throw await failure(response);
            body = response.body;
          }
          for await (const events of readEvents(body)) {
            seen += events.length;
            tries = 0;
            setMessages((current) =>
              current.map((m) => (m.id === draft ? { ...m, parts: events.reduce(applyEvent, m.parts) } : m)),
            );
            for (const event of events) {
              if (event.type === "started") {
                run.current = event.run_id;
                setMessages((current) => current.map((m) => (m.id === draft ? { ...m, model: event.model } : m)));
                if (!chatId.current) {
                  chatId.current = event.conversation_id;
                  // Changes the address without remounting the page mid-stream. A temporary chat has no address.
                  if (!temporary) window.history.replaceState(null, "", `/chat/${event.conversation_id}`);
                }
                if (stopping.current) void api(`/api/runs/${event.run_id}/stop`, { method: "POST" }).catch(() => {});
                window.dispatchEvent(new Event("chats-changed"));
                if (!temporary) tellTabs({ type: "started", chat: event.conversation_id });
              } else if (event.type === "progress") setProgress(event.label);
              else if (event.type === "text") setProgress("");
              else if (event.type === "failed") setError({ message: event.reason, code: event.code });
              else if (event.type === "result") return;
            }
          }
        } catch (reason) {
          if (signal.aborted) return;
          if (reason instanceof ApiError && reason.status < 500) throw reason;
        }
        if (signal.aborted) return;
        if (!run.current) break;
        body = null;
        await pause(Math.min(8000, 400 * 2 ** tries++));
      }
      throw new ApiError(
        0,
        "The connection was lost. The answer goes on without it: reload the page to see it.",
        "lost",
      );
    },
    [temporary],
  );

  /** Runs `work` as the turn being shown, then shows what was saved. */
  const watch = useCallback(
    async (draft: string, work: (signal: AbortSignal) => Promise<void>) => {
      const controller = new AbortController();
      reading.current = controller;
      stopping.current = false;
      setStatus("running");
      setProgress("");
      let next: string | null = null;
      try {
        await work(controller.signal);
      } catch (reason) {
        if (!controller.signal.aborted) {
          setError({ message: message(reason), code: (reason as { code?: string }).code ?? "error" });
        }
      }
      if (controller.signal.aborted) return;
      // Saved ids replace the draft ones, so editing and rating work next.
      if (chatId.current) {
        next = await load(chatId.current).catch(() => null);
        window.dispatchEvent(new Event("chats-changed"));
        if (!temporary) tellTabs({ type: "ended", chat: chatId.current });
      } else setMessages((current) => current.filter((m) => m.id !== draft));
      const ended = run.current;
      run.current = null;
      setStatus("idle");
      setProgress("");
      return next && next !== ended ? next : null;
    },
    [load, temporary],
  );

  const join = useCallback(
    async (runId: string | null) => {
      for (let id = runId; id; ) {
        const draft = draftOf("assistant");
        run.current = id;
        setMessages((current) => [...current, draft]);
        id = (await watch(draft.id, (signal) => follow(draft.id, signal))) ?? null;
      }
    },
    [watch, follow],
  );

  useEffect(() => {
    if (!initialId) return;
    let left = false;
    load(initialId)
      .then((running) => {
        if (left) return;
        setStatus("idle");
        // The sidebar's mark for a new answer goes away.
        window.dispatchEvent(new Event("chats-changed"));
        return join(running);
      })
      .catch((reason) => {
        if (left) return;
        setStatus("idle");
        setError({ message: message(reason), code: "load" });
      });
    return () => {
      left = true;
    };
  }, [initialId, load, join]);

  useEffect(() => () => reading.current?.abort(), []);

  // Follows a turn that another tab or device started in this chat.
  const idle = useRef(true);
  idle.current = status === "idle";
  const updated = useRef(0);
  updated.current = chat?.updated_at ?? 0;
  useEffect(() => {
    if (temporary) return;
    const look = async () => {
      const id = chatId.current;
      if (!id || !idle.current || document.visibilityState === "hidden") return;
      const data = await api<Loaded>(`/api/chats/${id}`).catch(() => null);
      if (!data || !idle.current || chatId.current !== id) return;
      if (!data.run && data.chat.updated_at === updated.current) return;
      setChat(data.chat);
      setMessages(data.messages);
      await join(data.run);
    };
    const off = onNews((news) => {
      if (news.chat === chatId.current) void look();
    });
    document.addEventListener("visibilitychange", look);
    return () => {
      off();
      document.removeEventListener("visibilitychange", look);
    };
  }, [join, temporary]);

  const send = useCallback(
    async (options: SendOptions) => {
      setError(null);
      const draft = draftOf("assistant");
      const asked = draftOf("user", [
        ...(options.skill ? [{ type: "skill", skill: options.skill } as Part] : []),
        ...(options.attachments ?? []).map((asset): Part => ({ type: "asset", asset })),
        ...(options.text ? [{ type: "text", text: options.text } as Part] : []),
      ]);
      setMessages((current) => {
        if (options.research) return [...current, draft];
        if (options.regenerate) {
          const lastUser = current.map((m) => m.role).lastIndexOf("user");
          return [...current.slice(0, lastUser + 1), draft];
        }
        const cut = options.editMessageId ? current.findIndex((m) => m.id === options.editMessageId) : -1;
        return [...(cut === -1 ? current : current.slice(0, cut)), asked, draft];
      });
      const next = await watch(draft.id, async (signal) => {
        const response = await fetch("/api/chat", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal,
          body: JSON.stringify({
            text: options.text,
            pack: options.pack,
            model: options.model || undefined,
            effort: options.effort,
            focus: options.focus,
            skill: options.skill?.id,
            attachments: options.attachments?.map((a) => a.id),
            uploads: temporary ? options.uploads : undefined,
            temporary: temporary && !chatId.current ? true : undefined,
            conversation_id: chatId.current,
            project_id: chatId.current ? undefined : options.projectId,
            edit_message_id: options.editMessageId,
            regenerate: options.regenerate,
            research: options.research,
            time_zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          }),
        });
        if (!response.ok || !response.body) throw await failure(response);
        await follow(draft.id, signal, response.body);
      });
      // The chat was busy with a turn from another tab.
      await join(next ?? null);
    },
    [watch, follow, join, temporary],
  );

  /** Shows a chat that changed on the server, such as after a voice call. */
  const open = useCallback(
    async (id: string) => {
      if (chatId.current !== id && !temporary) window.history.replaceState(null, "", `/chat/${id}`);
      chatId.current = id;
      await load(id).catch((reason) => setError({ message: message(reason), code: "error" }));
      window.dispatchEvent(new Event("chats-changed"));
    },
    [load, temporary],
  );

  /** Moves to another version of a message, with the replies that followed it. */
  const showVersion = useCallback(async (messageId: string) => {
    const data = await api<{ messages: MessageView[] }>(`/api/chats/${chatId.current}/version`, {
      body: { message_id: messageId },
    });
    setError(null);
    setMessages(data.messages);
  }, []);

  /** Asks the server to stop. What was written is kept, and arrives as the end of the turn. */
  const stop = useCallback(async () => {
    stopping.current = true;
    if (run.current) await api(`/api/runs/${run.current}/stop`, { method: "POST" });
  }, []);

  return { chat, origin, setChat, messages, status, progress, error, send, open, stop, showVersion, chatId };
}
