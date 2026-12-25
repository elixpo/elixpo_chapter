import { getCloudflareContext } from "@opennextjs/cloudflare";
import { nanoid } from "nanoid";
import { buildHistory, systemPrompt } from "@/lib/agent/context";
import { type AgentEvent, applyEvent, type FinishReason, type Part, partsToText } from "@/lib/agent/events";
import { runTurn } from "@/lib/agent/harness";
import { complete, ProviderError, withFallback } from "@/lib/agent/pollinations";
import { learnUrls, type ToolContext } from "@/lib/agent/tools";
import type { SessionUser } from "@/lib/auth/session";
import { getPlan, recordUsage, requireCredits } from "@/lib/billing/usage";
import { connectorPrompt, connectorTools } from "@/lib/connectors";
import { viewFiles } from "@/lib/documents/store";
import { documentTools } from "@/lib/documents/tools";
import { CHAT_MODELS, type Effort, type Focus, PACKS, type PackId } from "@/lib/models/packs";
import { modelsForPack } from "@/lib/models/registry";
import { type AcceptedRun, acceptPlan, openRun, type StartRequest } from "@/lib/research/plan";
import { endResearch } from "@/lib/research/settle";
import { researchTurn } from "@/lib/research/turn";
import { sandboxesOn } from "@/lib/sandbox/client";
import { getDb } from "@/lib/server/env";
import { HttpError } from "@/lib/server/http";
import { type AssetRow, assetRef, getAssets, readMedia, toDataUri } from "@/lib/server/storage";
import { activeSkills } from "@/lib/skills/store";
import { skillsForTurn } from "@/lib/skills/tools";
import type { SkillRef } from "@/lib/skills/types";
import { settleRun } from "@/lib/tasks/settle";
import { createTaskTool } from "@/lib/tasks/tool";
import {
  type Conversation,
  createConversation,
  getMessages,
  parseParts,
  requireConversation,
  requireProject,
  saveMessage,
  setAside,
} from "./db";
import { controllers } from "./live";
import { type RunRequest, settleParts } from "./lost";
import { parsePreferences } from "./preferences";
import { showPath, showUpTo } from "./versions";

export interface TurnRequest {
  conversationId?: string;
  projectId?: string;
  pack: PackId;
  /** A model picked by name. It must be in CHAT_MODELS. */
  model?: string;
  effort?: Effort;
  focus?: Focus;
  text: string;
  attachments: string[];
  /** The id of a skill to follow for this message. It must be switched on. */
  skill?: string;
  /** Write a new version of this user message. The old one and its answers are kept. */
  editMessageId?: string;
  /** Answer the last user message again. The old answer is kept. */
  regenerate?: boolean;
  /** Starts a research plan that was shown in this chat. */
  research?: StartRequest;
  /** Start a chat that is deleted when it ends. */
  temporary?: boolean;
  /** Attachments uploaded for this message. In a temporary chat they are deleted with it. */
  uploads?: string[];
  timeZone?: string;
  /** Set for scheduled tasks. */
  runId?: string;
  title?: string;
  unattended?: boolean;
  creditLimit?: number;
}

export const shorten = (value: string) => {
  const line = value.replace(/\s+/g, " ").trim();
  return line.length > 60 ? `${line.slice(0, 57)}...` : line || "New chat";
};

export async function writeTitle(userId: string, question: string, signal: AbortSignal): Promise<string> {
  try {
    const { model, value } = await withFallback(await modelsForPack("quick"), (m) =>
      complete(
        m,
        [
          {
            role: "system",
            content:
              "Write a title of 2 to 6 words for a chat that starts with this message. Reply with the title only.",
          },
          { role: "user", content: question.slice(0, 2000) },
        ],
        signal,
      ),
    );
    await recordUsage({ userId, kind: "text", model, usage: value.usage });
    return shorten(value.text.replace(/^["'\s]+|["'.\s]+$/g, "")) || shorten(question);
  } catch {
    return shorten(question);
  }
}

/**
 * Checks the request and saves the user's message. The turn itself is started by
 * `rooms.ts`, which keeps it going whether or not anyone is watching. `isAlive`
 * tells a turn that is running from one whose work died.
 */
export async function prepareTurn(
  user: SessionUser,
  request: TurnRequest,
  isAlive: (runId: string) => Promise<boolean>,
): Promise<{ runId: string; conversationId: string }> {
  const pack = PACKS[request.pack];
  const plan = await getPlan(user.id);
  if (!plan.packs.includes(pack.id)) {
    throw new HttpError(402, `The ${pack.name} pack needs a higher plan.`, "upgrade_required");
  }
  await requireCredits(user.id, plan);
  const choice = request.model ? CHAT_MODELS.find((m) => m.id === request.model) : undefined;
  if (request.model && !choice) throw new HttpError(400, "Choose a model from the list.", "bad_model");
  if (choice && !plan.packs.includes(choice.pack)) {
    throw new HttpError(402, `${choice.name} needs a higher plan.`, "upgrade_required");
  }
  const models = await modelsForPack(pack.id, choice?.id);
  if (!models.length) throw new HttpError(503, "No model in this pack is available right now.");

  const attachments = await getAssets(user.id, request.attachments);
  // What was given to a temporary chat stays in it.
  if (attachments.some((row) => row.temporary && row.conversation_id !== request.conversationId)) {
    throw new HttpError(404, "That file does not exist.", "not_found");
  }
  if (request.research && !request.conversationId) {
    throw new HttpError(404, "That plan does not exist.", "not_found");
  }
  let skill: SkillRef | undefined;
  if (request.skill) {
    const projectId = request.conversationId
      ? (await requireConversation(user.id, request.conversationId)).project_id
      : (request.projectId ?? null);
    const found = (await activeSkills(user.id, projectId)).find((s) => s.id === request.skill);
    // An edited message may name a skill that has been switched off since. It is then sent without it.
    if (!found && !request.editMessageId) {
      throw new HttpError(400, "That skill is not switched on here.", "skill_off");
    }
    if (found) skill = { id: found.id, name: found.name };
  }
  const isNew = !request.conversationId;
  const conversation: Conversation = request.conversationId
    ? await requireConversation(user.id, request.conversationId)
    : await createConversation({
        userId: user.id,
        title: request.title ?? shorten(request.text || attachments[0]?.name || ""),
        model: pack.id,
        projectId: request.temporary ? undefined : request.projectId,
        temporary: request.temporary,
      });

  let focus = request.focus;
  if (request.regenerate) {
    // Trying a research plan again makes a new plan, not a plain answer.
    const shown = await getMessages(conversation.id);
    const answers = shown.slice(shown.map((row) => row.role).lastIndexOf("user") + 1);
    if (answers.some((row) => parseParts(row).some((part) => part.type === "plan"))) focus = "research";
  }

  const db = await getDb();
  const runId = request.runId ?? nanoid();
  const open = () =>
    db
      .prepare(
        `INSERT INTO runs (id, conversation_id, user_id, pack, model, status, started_at)
         VALUES (?, ?, ?, ?, ?, 'running', ?) ON CONFLICT DO NOTHING`,
      )
      .bind(runId, conversation.id, user.id, pack.id, models[0].id, Date.now())
      .run()
      .then(({ meta }) => meta.changes > 0);
  // The index on running turns allows one for each chat.
  if (!(await open())) {
    const other = await db
      .prepare("SELECT id FROM runs WHERE conversation_id = ? AND status = 'running'")
      .bind(conversation.id)
      .first<{ id: string }>();
    if ((other && (await isAlive(other.id))) || !(await open())) {
      throw new HttpError(409, "This chat is still answering. Wait for it to finish, or stop it.", "running");
    }
  }

  try {
    let questionId: string;
    let research: AcceptedRun | undefined;
    if (request.research) {
      research = await acceptPlan(user.id, runId, request.research, { plan, pack: pack.id, model: choice?.id });
      // The report follows the plan. The person wrote nothing new.
      questionId = (await getMessages(conversation.id)).at(-1)?.id ?? "";
    } else if (request.regenerate) {
      const last = (await getMessages(conversation.id)).findLast((row) => row.role === "user");
      if (!last) throw new HttpError(400, "There is no message to answer again.");
      questionId = last.id;
      await showUpTo(db, conversation.id, last.id);
    } else {
      const parentId = request.editMessageId ? await setAside(conversation.id, request.editMessageId) : undefined;
      const parts: Part[] = [
        ...(skill ? [{ type: "skill" as const, skill }] : []),
        ...attachments.map((row) => ({ type: "asset" as const, asset: assetRef(row) })),
        ...(request.text ? [{ type: "text" as const, text: request.text }] : []),
      ];
      questionId = await saveMessage({
        conversationId: conversation.id,
        role: "user",
        content: request.text,
        parts,
        parentId,
      });
    }
    if (conversation.temporary && request.uploads?.length) {
      const mine = JSON.stringify(request.uploads.filter((id) => request.attachments.includes(id)));
      await db
        .prepare(
          `UPDATE assets SET temporary = 1, conversation_id = ?1 WHERE user_id = ?2 AND origin = 'upload'
             AND conversation_id IS NULL AND project_id IS NULL AND id IN (SELECT value FROM json_each(?3))`,
        )
        .bind(conversation.id, user.id, mine)
        .run();
    }
    const kept: RunRequest = {
      answerId: nanoid(),
      questionId,
      model: choice?.id,
      effort: request.effort,
      focus,
      research,
      timeZone: request.timeZone,
      title: isNew && !request.title && !conversation.temporary,
      unattended: request.unattended,
      creditLimit: request.creditLimit,
    };
    await db.prepare("UPDATE runs SET request = ? WHERE id = ?").bind(JSON.stringify(kept), runId).run();
  } catch (error) {
    await endResearch(db, runId, "failed");
    await db.prepare("DELETE FROM runs WHERE id = ?").bind(runId).run();
    throw error;
  }
  return { runId, conversationId: conversation.id };
}

/**
 * Does the work of a prepared turn and streams its events. A run can be claimed
 * once, and its id is not given out before that, so the id is all this needs.
 * Dropping the stream does not stop the turn: its controller does (`controllers`).
 */
export async function runPrepared(runId: string): Promise<Response> {
  const db = await getDb();
  const { meta } = await db
    .prepare(
      `UPDATE runs SET claimed_at = ? WHERE id = ? AND status = 'running' AND claimed_at IS NULL AND request IS NOT NULL`,
    )
    .bind(Date.now(), runId)
    .run();
  if (!meta.changes) throw new HttpError(404, "That turn does not exist.", "not_found");
  const run = (await db
    .prepare(
      `SELECT r.conversation_id, r.pack, r.request, m.content AS question, m.parts AS question_parts,
              u.id, u.email, u.username, u.display_name, u.avatar_url
         FROM runs r JOIN users u ON u.id = r.user_id
         LEFT JOIN messages m ON m.id = json_extract(r.request, '$.questionId') WHERE r.id = ?`,
    )
    .bind(runId)
    .first<{
      conversation_id: string;
      pack: PackId;
      request: string;
      question: string | null;
      question_parts: string | null;
      id: string;
      email: string;
      username: string | null;
      display_name: string | null;
      avatar_url: string | null;
    }>())!;
  const user: SessionUser = {
    id: run.id,
    email: run.email,
    username: run.username,
    displayName: run.display_name || run.email.split("@")[0],
    avatarUrl: run.avatar_url,
  };
  const request = JSON.parse(run.request) as RunRequest;
  // Kept with the message, so a second answer follows the same skill.
  const asked = (JSON.parse(run.question_parts ?? "[]") as Part[]).find((part) => part.type === "skill");
  const pack = PACKS[run.pack];
  const plan = await getPlan(user.id);
  const models = await modelsForPack(pack.id, request.model);
  if (!models.length) throw new HttpError(503, "No model in this pack is available right now.");
  const conversation = await requireConversation(user.id, run.conversation_id);
  const research = request.research
    ? await openRun(user.id, request.research, { plan, pack: pack.id, model: request.model })
    : null;
  const controller = new AbortController();
  controllers().set(runId, controller);

  const encoder = new TextEncoder();
  let parts: Part[] = [];
  let credits = 0;
  let push: (event: AgentEvent) => void = () => {};
  const emit = (event: AgentEvent) => {
    parts = applyEvent(parts, event);
    push(event);
  };

  const work = async () => {
    emit({ type: "started", conversation_id: conversation.id, run_id: runId, model: models[0].id, pack: pack.id });
    const title = request.title ? writeTitle(user.id, run.question ?? "", controller.signal) : null;
    const messageId = request.answerId;
    let finish: FinishReason = "failed";
    let model = models[0].id;
    let failure: { reason: string; code: string } | null = null;
    let totals = { steps: 0, toolCalls: 0, inputTokens: 0, outputTokens: 0 };
    try {
      const [{ messages, knownUrls, memoryEnabled, files }, connected, skills] = await Promise.all([
        gather(user, conversation, request.focus as Focus),
        connectorTools(user.id),
        skillsForTurn(
          user.id,
          conversation.project_id,
          asked?.type === "skill" ? asked.skill : undefined,
          !request.unattended && !conversation.temporary,
        ),
      ]);
      if (skills.prompt) messages[0] = { role: "system", content: `${messages[0].content}\n\n${skills.prompt}` };
      if (connected.names.length) {
        messages[0] = { role: "system", content: `${messages[0].content}\n\n${connectorPrompt(connected.names)}` };
      }
      const clock = localClock(request.timeZone);
      if (clock) messages[0] = { role: "system", content: `${messages[0].content}\n\n${clock}` };
      if (request.unattended) {
        messages[0] = { role: "system", content: `${messages[0].content}\n\n${UNATTENDED}` };
      }
      const context: ToolContext = {
        userId: user.id,
        plan,
        conversationId: conversation.id,
        projectId: conversation.project_id,
        runId,
        signal: controller.signal,
        memoryEnabled,
        knownUrls,
        connected: [
          ...connected.tools,
          ...documentTools(files),
          ...skills.tools,
          ...(request.unattended || conversation.temporary ? [] : [createTaskTool]),
        ],
        timeZone: request.timeZone,
        unattended: request.unattended,
        temporary: Boolean(conversation.temporary),
        creditsLeft: () => (request.creditLimit ? request.creditLimit - credits : Number.POSITIVE_INFINITY),
        sandboxes: await sandboxesOn(),
        addCredits: (n) => {
          credits += n;
        },
      };
      const summary =
        research || request.focus === "research"
          ? await researchTurn({ context, emit, messages, pack: pack.id, model: request.model, run: research })
          : await runTurn({ pack, models, effort: request.effort as Effort, messages, context, emit });
      ({ finish, model } = summary);
      totals = summary;
    } catch (error) {
      if (controller.signal.aborted) finish = "cancelled";
      else {
        const known = error instanceof HttpError || error instanceof ProviderError;
        if (!known) console.error("Turn failed", error);
        failure = {
          reason: known ? (error as Error).message : "Something went wrong. Try again.",
          code: error instanceof HttpError ? error.code : "failed",
        };
      }
    }

    parts = settleParts(parts);
    const status = failure ? "failed" : finish === "cancelled" ? "cancelled" : "completed";
    if (parts.length) {
      await saveMessage({
        id: messageId,
        conversationId: conversation.id,
        role: "assistant",
        content: partsToText(parts),
        parts,
        model,
        status: status === "completed" ? "complete" : status,
        parentId: request.questionId,
      });
    } else {
      // Nothing new to show, so an earlier answer comes back.
      await showPath(db, conversation.id, request.questionId);
    }
    await db
      .prepare(
        `UPDATE runs SET status = ?, model = ?, steps = ?, tool_calls = ?, input_tokens = ?,
           output_tokens = ?, error = ?, finished_at = ? WHERE id = ?`,
      )
      .bind(
        status,
        model,
        totals.steps,
        totals.toolCalls,
        totals.inputTokens,
        totals.outputTokens,
        failure?.reason ?? null,
        Date.now(),
        runId,
      )
      .run();
    if (request.unattended) await settleRun(runId);
    // Opening the chat clears it.
    await db.prepare("UPDATE conversations SET unread = 1 WHERE id = ?").bind(conversation.id).run();
    const newTitle = title ? await title : undefined;
    if (newTitle) {
      await db
        // A name the person gave the chat meanwhile is kept.
        .prepare("UPDATE conversations SET title = ? WHERE id = ? AND title = ?")
        .bind(newTitle, conversation.id, conversation.title)
        .run();
    }
    emit({ type: "usage", input_tokens: totals.inputTokens, output_tokens: totals.outputTokens, credits });
    if (failure) emit({ type: "failed", ...failure });
    emit({ type: "result", message_id: messageId, title: newTitle, finish_reason: finish });
  };

  const stream = new ReadableStream<Uint8Array>({
    start(sink) {
      push = (event) => sink.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
      const done = work()
        .catch((error) => console.error("Could not save the turn", error))
        .finally(() => {
          push = () => {};
          controllers().delete(runId);
          try {
            sink.close();
          } catch {
            // The reader has already gone.
          }
        });
      void getCloudflareContext({ async: true }).then(({ ctx }) => ctx.waitUntil(done));
    },
    cancel() {
      push = () => {};
    },
  });
  return new Response(stream, {
    headers: { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store" },
  });
}

/** Room for the text of files in one prompt. What does not fit is searched instead. */
const MAX_ATTACHED_CHARS = 160_000;
const MAX_PROJECT_CHARS = 80_000;

const UNATTENDED =
  "This is a scheduled task. The user is not here and will read the result later, so do not ask questions. Do the whole task now and give the finished result.";

/** The person's own date and time, which "tomorrow at 8" depends on. */
function localClock(timeZone?: string): string {
  if (!timeZone) return "";
  const now = new Date().toLocaleString("en-GB", { timeZone, dateStyle: "full", timeStyle: "short" });
  return `The user's time zone is ${timeZone}. It is ${now} there.`;
}

export async function gather(user: SessionUser, conversation: Conversation, focus?: Focus) {
  const db = await getDb();
  const profile = await db
    .prepare("SELECT custom_instructions, memory_enabled, preferences FROM users WHERE id = ?")
    .bind(user.id)
    .first<{ custom_instructions: string | null; memory_enabled: number; preferences: string | null }>();
  const memoryEnabled = Boolean(profile?.memory_enabled ?? 1) && !conversation.temporary;
  const preferences = parsePreferences(profile?.preferences);
  const memories = memoryEnabled
    ? (
        await db
          .prepare("SELECT content FROM memories WHERE user_id = ? ORDER BY created_at DESC LIMIT 60")
          .bind(user.id)
          .all<{ content: string }>()
      ).results.map((row) => row.content)
    : [];
  const project = conversation.project_id ? await requireProject(user.id, conversation.project_id) : null;
  const projectFiles = project
    ? (
        await db
          .prepare(
            "SELECT * FROM assets WHERE project_id = ? AND user_id = ? AND origin = 'upload' ORDER BY created_at LIMIT 40",
          )
          .bind(project.id, user.id)
          .all<AssetRow>()
      ).results
    : [];

  const rows = await getMessages(conversation.id);
  const ids = new Set(
    rows.flatMap((row) =>
      row.role === "user" && row.parts
        ? (JSON.parse(row.parts) as Part[]).flatMap((p) => (p.type === "asset" ? [p.asset.id] : []))
        : [],
    ),
  );
  const assets = new Map<string, AssetRow>();
  // An attachment deleted from the library since is skipped, not an error.
  for (const id of ids) {
    const [row] = await getAssets(user.id, [id]).catch(() => []);
    if (row) assets.set(id, row);
  }
  // The newest files are the likeliest to be asked about, so they get the room first.
  const attached = [...assets.values()].filter((row) => row.kind === "file").reverse();
  const views = await viewFiles(attached, MAX_ATTACHED_CHARS);
  const projectViews = await viewFiles(
    projectFiles.filter((row) => row.kind === "file"),
    MAX_PROJECT_CHARS,
    MAX_PROJECT_CHARS / 2,
  );
  const history = await buildHistory(rows, assets, async (row) => toDataUri(await readMedia(row)), views);

  const knownUrls = new Set<string>();
  // A reply that used a connected app may repeat an address from it, so those are not trusted.
  const usedApp = (parts: string | null) => /"name":"[a-z0-9_]+__/.test(parts ?? "");
  for (const row of rows) if (row.role === "user" || !usedApp(row.parts)) learnUrls(row.content, knownUrls);
  for (const row of rows) {
    if (!row.parts) continue;
    for (const part of JSON.parse(row.parts) as Part[]) {
      if (part.type === "tool") for (const source of part.sources ?? []) knownUrls.add(source.url);
    }
  }
  if (project) learnUrls(project.instructions, knownUrls);

  const system = systemPrompt({
    name: user.displayName,
    now: new Date(),
    preferences: { ...preferences, autoMemory: preferences.autoMemory && memoryEnabled },
    focus,
    customInstructions: profile?.custom_instructions ?? null,
    memories,
    project,
    projectFiles: [...projectViews.values()],
    hasFiles: views.size + projectViews.size > 0,
  });
  const known = [...projectViews.values(), ...views.values()];
  return {
    messages: [{ role: "system" as const, content: system }, ...history],
    knownUrls,
    memoryEnabled,
    // Files that are in the prompt whole need no search, unless they are beside one that is not.
    files: known.some((view) => view.text === null) ? known.map(({ id, name }) => ({ id, name })) : [],
  };
}
