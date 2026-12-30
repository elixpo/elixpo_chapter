import { TOOLS } from "@/lib/agent/tools";
import type { SessionUser } from "@/lib/auth/session";
import { getBalance, getPlan, recordUsage, requireCredits } from "@/lib/billing/usage";
import { type Conversation, createConversation, getMessages, requireConversation, saveMessage } from "@/lib/chat/db";
import { type PersonaId, parsePreferences } from "@/lib/chat/preferences";
import { gather, shorten } from "@/lib/chat/turn";
import { findModel } from "@/lib/models/catalog";
import { VOICE_MODEL } from "@/lib/models/packs";
import { getModels } from "@/lib/models/registry";
import { getDb } from "@/lib/server/env";
import { HttpError, rateLimit } from "@/lib/server/http";
import type { CallSetup, Exchange } from "./relay";

const VOICES: Record<PersonaId, string> = { lumi: "coral", straight: "cedar", teacher: "marin", editor: "ash" };
const EARLIER_CHARS = 12_000;

const RULES = [
  "This is a live voice call. The person hears you and does not see text.",
  "- Speak the way people talk: short sentences, no lists, no headings, no Markdown, no web addresses.",
  "- Answer in one to three sentences, then stop. Give more when they ask for it.",
  "- Answer in the language the person speaks.",
  "- The only tool in a call is web_search. Say a few words such as “let me look” before you use it, and name the source in the answer.",
  "- You cannot make images, video, documents or files in a call. Offer to do it in the chat afterwards.",
  "- If you did not hear something clearly, ask.",
].join("\n");

async function voiceModel() {
  const model = findModel(await getModels(), VOICE_MODEL);
  if (!model || model.health === "down") {
    throw new HttpError(503, "Voice calls are not available right now.", "no_model");
  }
  return model;
}

const left = async (userId: string) => {
  const { daily, extra } = await getBalance(userId, await getPlan(userId));
  return daily + extra;
};

/** Checks that a call may start and prepares what the model is told. */
export async function startCall(user: SessionUser, chatId?: string, projectId?: string): Promise<CallSetup> {
  await rateLimit(`voice:${user.id}`, 12, 600);
  await requireCredits(user.id, await getPlan(user.id), 5);
  const model = await voiceModel();
  const conversation = chatId
    ? await requireConversation(user.id, chatId)
    : ({ id: "", project_id: projectId ?? null } as Conversation);
  const { messages } = await gather(user, conversation);
  const profile = await (await getDb())
    .prepare("SELECT preferences FROM users WHERE id = ?")
    .bind(user.id)
    .first<{ preferences: string | null }>();

  // Files are left out here: every token of the instructions is paid for again on each reply.
  const earlier = (chatId ? await getMessages(chatId) : [])
    .map((row) => `${row.role === "user" ? "Person" : "You"}: ${row.content}`)
    .join("\n")
    .slice(-EARLIER_CHARS);
  return {
    model: model.id,
    voice: VOICES[parsePreferences(profile?.preferences).persona],
    instructions: [String(messages[0].content), RULES, earlier && `Earlier in this chat, for context only:\n${earlier}`]
      .filter(Boolean)
      .join("\n\n"),
    left: await left(user.id),
  };
}

/** Charges for one reply and adds it to the chat, which is created by the first one. */
export async function saveExchange(
  user: SessionUser,
  exchange: Exchange & { chatId?: string; projectId?: string },
): Promise<{ conversationId: string; left: number }> {
  const model = findModel(await getModels(), VOICE_MODEL);
  if (model) await recordUsage({ userId: user.id, kind: "audio", model, usage: exchange.usage });
  let id = exchange.chatId ?? "";
  if (exchange.user || exchange.assistant) {
    if (id) await requireConversation(user.id, id);
    else {
      const title = shorten(exchange.user || exchange.assistant);
      id = (await createConversation({ userId: user.id, title, model: "voice", projectId: exchange.projectId })).id;
    }
    if (exchange.user) {
      const parts = [{ type: "text" as const, text: exchange.user }];
      await saveMessage({ conversationId: id, role: "user", content: exchange.user, parts });
    }
    if (exchange.assistant) {
      const cited = exchange.sources.slice(0, 5).map((s) => `[${s.title}](${s.url})`);
      const text = cited.length ? `${exchange.assistant}\n\nSources: ${cited.join(", ")}` : exchange.assistant;
      await saveMessage({
        conversationId: id,
        role: "assistant",
        content: text,
        parts: [{ type: "text", text }],
        model: VOICE_MODEL,
      });
    }
  }
  return { conversationId: id, left: await left(user.id) };
}

export async function searchForCall(user: SessionUser, query: string) {
  const search = TOOLS.find((tool) => tool.name === "web_search");
  if (!search || !query.trim()) throw new HttpError(400, "There is nothing to search for.", "bad_request");
  const { output, sources = [] } = await search.run(
    { query },
    {
      userId: user.id,
      plan: await getPlan(user.id),
      conversationId: "",
      projectId: null,
      runId: "",
      signal: AbortSignal.timeout(25_000),
      memoryEnabled: false,
      knownUrls: new Set(),
      addCredits: () => {},
    },
  );
  return { output: output.slice(0, 6000), sources };
}
