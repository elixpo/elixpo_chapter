import type { Source } from "@/lib/agent/events";
import type { Usage } from "@/lib/billing/plans";

/**
 * Sits between the browser and the realtime model during a voice call. The
 * browser can only send sound and say when it was interrupted; the model's
 * instructions, tools and key never leave the server.
 */

/** What the browser may send. */
export type FromBrowser =
  | { type: "audio"; data: string }
  /** The person spoke over the reply after hearing this many milliseconds of it. */
  | { type: "interrupt"; item: string; ms: number }
  /** The person hung up. */
  | { type: "end" };

/** What the browser is told. */
export type ToBrowser =
  | { type: "ready"; left: number }
  | { type: "speaking" }
  | { type: "heard"; text: string }
  | { type: "audio"; item: string; data: string }
  | { type: "said"; item: string; text: string }
  | { type: "searching"; query: string }
  | { type: "saved"; conversationId: string; left: number }
  | { type: "ended"; reason: "credits" | "time" | "idle" | "error"; message: string };

export interface CallSetup {
  model: string;
  voice: string;
  instructions: string;
  /** Credits the person has when the call starts. */
  left: number;
}

export interface Exchange {
  user: string;
  assistant: string;
  sources: Source[];
  usage: Usage;
}

export interface Socket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "message" | "close" | "error", listener: (event: any) => void): void;
}

export interface Hooks {
  /** Charges for a reply and saves it. */
  save(exchange: Exchange): Promise<{ conversationId: string; left: number }>;
  search(query: string): Promise<{ output: string; sources: Source[] }>;
}

const RATE = 24_000;
const MAX_CALL_MS = 20 * 60_000;
const IDLE_MS = 90_000;
const MAX_CHUNK = 64_000;
const SEARCH = {
  type: "function",
  name: "web_search",
  description: "Search the web for current or checkable information. Use one precise query.",
  parameters: {
    type: "object",
    properties: { query: { type: "string" } },
    required: ["query"],
    additionalProperties: false,
  },
};

export const sessionUpdate = (setup: CallSetup) => ({
  type: "session.update",
  session: {
    type: "realtime",
    instructions: setup.instructions,
    output_modalities: ["audio"],
    audio: {
      input: {
        format: { type: "audio/pcm", rate: RATE },
        transcription: { model: "gpt-4o-mini-transcribe" },
        turn_detection: {
          type: "server_vad",
          silence_duration_ms: 600,
          create_response: true,
          interrupt_response: true,
        },
      },
      output: { format: { type: "audio/pcm", rate: RATE }, voice: setup.voice },
    },
    tools: [SEARCH],
    tool_choice: "auto",
    max_output_tokens: 1500,
  },
});

/** Splits the model's token report into text and sound. */
export function usageOf(raw: any): Usage {
  const input = raw?.input_token_details ?? {};
  const output = raw?.output_token_details ?? {};
  const cached = input.cached_tokens_details ?? {};
  return {
    inputTokens: (input.text_tokens ?? 0) + (input.image_tokens ?? 0),
    cachedTokens: cached.text_tokens ?? 0,
    outputTokens: output.text_tokens ?? 0,
    audioInputTokens: input.audio_tokens ?? 0,
    cachedAudioTokens: cached.audio_tokens ?? 0,
    audioOutputTokens: output.audio_tokens ?? 0,
  };
}

function read(event: { data: unknown }): any {
  try {
    return typeof event.data === "string" ? JSON.parse(event.data) : null;
  } catch {
    return null;
  }
}

/** Runs the call. Resolves when it is over and the last reply is saved. */
export function relay(browser: Socket, model: Socket, setup: CallSetup, hooks: Hooks, now = Date.now): Promise<void> {
  return new Promise((resolve) => {
    const started = now();
    let lastSpeech = started;
    let samples = 0;
    let over = false;
    let user: string[] = [];
    let sources: Source[] = [];
    /** The reply being spoken. Its token report only comes at the end, so its sound is counted too. */
    let open: { items: Set<string>; samples: number } | null = null;
    /** Sound received since the last reply, for the same reason. */
    let unpaid = 0;
    const saidBy = new Map<string, string>();
    /** Utterances whose words have not arrived yet. */
    const unheard = new Set<string>();
    let whenHeard: (() => void) | null = null;
    let queue: Promise<unknown> = Promise.resolve();

    const tell = (event: ToBrowser) => {
      if (over) return;
      try {
        browser.send(JSON.stringify(event));
      } catch {
        finish();
      }
    };
    const command = (event: object) => {
      if (!over) model.send(JSON.stringify(event));
    };
    const finish = () => {
      if (over) return;
      over = true;
      clearInterval(clock);
      whenHeard?.();
      saveRest();
      for (const socket of [browser, model]) {
        try {
          socket.close(1000, "done");
        } catch {
          // It has already closed.
        }
      }
      void queue.finally(resolve);
    };
    /** Saves and charges for a reply the hang-up cut short. The model counts 20 tokens a second out, 10 in. */
    const saveRest = () => {
      const cut = open;
      open = null;
      if (!cut) return;
      inOrder(async () => {
        const assistant = [...cut.items]
          .map((item) => saidBy.get(item) ?? "")
          .join(" ")
          .trim();
        const usage = {
          audioInputTokens: Math.round((unpaid / RATE) * 10),
          audioOutputTokens: Math.round((cut.samples / RATE) * 20),
        };
        const saved = await hooks.save({ user: user.join(" ").trim(), assistant, sources, usage });
        user = [];
        if (saved.conversationId) tell({ type: "saved", ...saved });
      });
    };
    const end = (reason: Extract<ToBrowser, { type: "ended" }>["reason"], message: string) => {
      tell({ type: "ended", reason, message });
      finish();
    };
    const inOrder = (work: () => Promise<void>) => {
      queue = queue.then(work).catch((error) => {
        console.error("Voice call", error);
        end("error", "The call stopped because something went wrong.");
      });
    };

    const clock = setInterval(() => {
      if (now() - started > MAX_CALL_MS) end("time", "Calls last up to 20 minutes. Start another one to go on.");
      else if (now() - lastSpeech > IDLE_MS) end("idle", "The call ended because it was quiet.");
    }, 5000);

    /** The words of what was said can arrive after the reply. Waits for them, but not for long. */
    const heardEverything = () =>
      !unheard.size || over
        ? Promise.resolve()
        : new Promise<void>((done) => {
            const timer = setTimeout(done, 3000);
            whenHeard = () => {
              clearTimeout(timer);
              done();
            };
          });
    const settle = (item: string) => {
      unheard.delete(item);
      if (!unheard.size) whenHeard?.();
    };

    const replied = (response: any) => {
      open = null;
      unpaid = 0;
      const output: any[] = response?.output ?? [];
      const calls = output.filter((item) => item.type === "function_call");
      const assistant = output
        .map((item) => saidBy.get(item.id) ?? "")
        .join(" ")
        .trim();
      inOrder(async () => {
        await heardEverything();
        const exchange = { user: user.join(" ").trim(), assistant, sources, usage: usageOf(response?.usage) };
        const silent = !assistant && !Object.values(exchange.usage).some(Boolean);
        if (!silent) {
          // Words said before a search are saved with the answer that follows it.
          const waits = calls.length > 0 && !assistant;
          if (!waits) {
            user = [];
            sources = [];
          }
          const saved = await hooks.save(waits ? { ...exchange, user: "", sources: [] } : exchange);
          if (saved.conversationId) tell({ type: "saved", ...saved });
          if (saved.left <= 0)
            return end(
              "credits",
              "You have used your credits. The daily ones refill at midnight UTC, or you can add extra credits now.",
            );
        }
        if (response?.status === "failed") {
          return end("error", "The voice model could not answer. Try again in a moment.");
        }
        for (const call of calls) {
          let output = "The search failed. Say so, and answer from what you know if you can.";
          let query = "";
          try {
            query = String(JSON.parse(call.arguments).query ?? "").slice(0, 400);
            tell({ type: "searching", query });
            const found = await hooks.search(query);
            output = found.output;
            sources = [...sources, ...found.sources];
          } catch (error) {
            console.error("Voice search", error);
          }
          command({
            type: "conversation.item.create",
            item: { type: "function_call_output", call_id: call.call_id, output },
          });
        }
        if (calls.length) command({ type: "response.create" });
      });
    };

    browser.addEventListener("message", (event) => {
      const message = read(event) as FromBrowser | null;
      if (over || !message) return;
      if (message.type === "audio" && typeof message.data === "string" && message.data.length <= MAX_CHUNK) {
        const added = (message.data.length * 3) / 8;
        samples += added;
        unpaid += added;
        // Sound cannot arrive faster than it is spoken, apart from a short backlog.
        if (samples / RATE > (now() - started) / 1000 + 20) return end("error", "The call sent too much sound.");
        command({ type: "input_audio_buffer.append", audio: message.data });
      } else if (message.type === "interrupt" && typeof message.item === "string" && message.ms >= 0) {
        command({
          type: "conversation.item.truncate",
          item_id: message.item.slice(0, 100),
          content_index: 0,
          audio_end_ms: Math.floor(message.ms),
        });
      } else if (message.type === "end") {
        // Saves first, so the browser learns which chat to open.
        saveRest();
        inOrder(async () => finish());
      }
    });
    browser.addEventListener("close", finish);
    browser.addEventListener("error", finish);

    model.addEventListener("message", (event) => {
      const message = read(event);
      if (over || !message) return;
      switch (message.type) {
        case "session.updated":
          tell({ type: "ready", left: setup.left });
          break;
        case "input_audio_buffer.speech_started":
          lastSpeech = now();
          tell({ type: "speaking" });
          break;
        case "input_audio_buffer.committed":
          lastSpeech = now();
          unheard.add(message.item_id);
          break;
        case "conversation.item.input_audio_transcription.completed": {
          const text = String(message.transcript ?? "").trim();
          if (text) {
            user.push(text);
            tell({ type: "heard", text });
          }
          settle(message.item_id);
          break;
        }
        case "conversation.item.input_audio_transcription.failed":
          settle(message.item_id);
          break;
        case "response.created":
          open = { items: new Set(), samples: 0 };
          break;
        case "response.output_audio.delta":
          lastSpeech = now();
          if (open) open.samples += (message.delta.length * 3) / 8;
          tell({ type: "audio", item: message.item_id, data: message.delta });
          break;
        case "response.output_audio_transcript.delta":
          open?.items.add(message.item_id);
          saidBy.set(message.item_id, (saidBy.get(message.item_id) ?? "") + message.delta);
          tell({ type: "said", item: message.item_id, text: message.delta });
          break;
        case "response.done":
          replied(message.response);
          break;
        case "error":
          // Most are about one event, such as cancelling a reply that has just ended.
          console.error("Realtime model", JSON.stringify(message.error).slice(0, 300));
          if (message.error?.type !== "invalid_request_error") end("error", "The voice model stopped answering.");
          break;
      }
    });
    model.addEventListener("close", () => end("error", "The voice model closed the call."));
    model.addEventListener("error", () => end("error", "The voice model stopped answering."));

    command(sessionUpdate(setup));
  });
}
