"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { applyEvent, type Part } from "@/lib/agent/events";
import { readEvents } from "@/lib/chat/use-agent";
import { ApiError, api, failure, message } from "@/lib/client";
import type { SessionView, TurnView } from "@/lib/code/sessions";
import type { ModelChoice } from "../chat/model-picker";

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** One code session on the page. Its turns run on the server, and this only reads them. */
export function useCode(id: string) {
  const [session, setSession] = useState<SessionView | null>(null);
  const [turns, setTurns] = useState<TurnView[]>([]);
  const [progress, setProgress] = useState("");
  const [error, setError] = useState<{ message: string; code: string } | null>(null);
  const following = useRef<string | null>(null);
  const left = useRef(new AbortController());

  const load = useCallback(async () => {
    const data = await api<{ session: SessionView; turns: TurnView[] }>(`/api/code/${id}`);
    if (left.current.signal.aborted) return null;
    setSession(data.session);
    setTurns(data.turns);
    return data.turns.find((turn) => !turn.done) ?? null;
  }, [id]);

  /** Reads one turn until it ends. Every new connection opens with everything so far. */
  const follow = useCallback(
    async (turnId: string) => {
      if (following.current === turnId) return;
      following.current = turnId;
      const { signal } = left.current;
      const patch = (change: Partial<TurnView> | ((parts: Part[]) => Part[])) =>
        setTurns((all) =>
          all.map((turn) =>
            turn.id !== turnId
              ? turn
              : typeof change === "function"
                ? { ...turn, parts: change(turn.parts) }
                : { ...turn, ...change },
          ),
        );
      try {
        for (let tries = 0; !signal.aborted; ) {
          let ended = false;
          try {
            const response = await fetch(`/api/code/${id}/events?turn=${turnId}`, { signal });
            if (response.status === 410 || response.status === 404) break;
            if (!response.ok || !response.body) throw await failure(response);
            for await (const events of readEvents(response.body)) {
              tries = 0;
              patch((parts) => events.reduce(applyEvent, parts));
              for (const event of events) {
                if (event.type === "progress") setProgress(event.label);
                else if (event.type === "text" || event.type === "tool_started") setProgress("");
                else if (event.type === "usage") patch({ credits: event.credits });
                else if (event.type === "result") ended = true;
              }
              if (events.some((event) => event.type === "tool_started" || event.type === "text")) {
                setSession((now) => now && { ...now, status: "working" });
              }
            }
          } catch (reason) {
            if (reason instanceof ApiError && reason.status < 500 && reason.status !== 429) throw reason;
          }
          if (ended || signal.aborted) break;
          await pause(Math.min(10_000, 500 * 2 ** tries++));
          if (tries > 10)
            throw new ApiError(0, "The connection was lost. Crumb goes on without it: reload the page.", "lost");
        }
      } catch (reason) {
        setError({ message: message(reason), code: (reason as { code?: string }).code ?? "error" });
      }
      following.current = null;
      if (signal.aborted) return;
      setProgress("");
      const next = await load().catch(() => null);
      window.dispatchEvent(new Event("chats-changed"));
      if (next && next.id !== turnId) void follow(next.id);
    },
    [id, load],
  );

  useEffect(() => {
    left.current = new AbortController();
    const { signal } = left.current;
    load()
      .then((open) => {
        if (open && !signal.aborted) void follow(open.id);
      })
      .catch((reason) => {
        if (!signal.aborted) setError({ message: message(reason), code: "load" });
      });
    // Another tab may have sent something, or the sandbox may have gone to sleep.
    const look = () => {
      if (document.visibilityState === "hidden" || following.current) return;
      load()
        .then((open) => {
          if (open) void follow(open.id);
        })
        .catch(() => {});
    };
    document.addEventListener("visibilitychange", look);
    const timer = setInterval(look, 60_000);
    return () => {
      left.current.abort();
      following.current = null;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", look);
    };
  }, [load, follow]);

  const send = useCallback(
    async (text: string, choice: Pick<ModelChoice, "pack" | "model">): Promise<boolean> => {
      setError(null);
      try {
        const { turn } = await api<{ turn: string }>(`/api/code/${id}/messages`, { body: { text, ...choice } });
        await load();
        void follow(turn);
        return true;
      } catch (reason) {
        setError({ message: message(reason), code: (reason as { code?: string }).code ?? "error" });
        return false;
      }
    },
    [id, load, follow],
  );

  const stop = useCallback(async () => {
    setProgress("Stopping");
    try {
      await api(`/api/code/${id}/stop`, { method: "POST" });
    } catch (reason) {
      setProgress("");
      setError({ message: message(reason), code: "error" });
    }
  }, [id]);

  return { session, setSession, turns, progress, error, send, stop, load };
}
