import { nanoid } from "nanoid";
import type { Part } from "@/lib/agent/events";
import { type getPlan, requireCredits } from "@/lib/billing/usage";
import { shorten } from "@/lib/chat/turn";
import { CHAT_MODELS, type PackId } from "@/lib/models/packs";
import { modelsForPack } from "@/lib/models/registry";
import { sandboxesOn } from "@/lib/sandbox/client";
import { discard, findSandbox, type SandboxRow } from "@/lib/sandbox/lifecycle";
import { getDb } from "@/lib/server/env";
import { HttpError } from "@/lib/server/http";
import type { Outcome } from "./crumb-events";

export interface ChangedFile {
  path: string;
  status: "added" | "changed" | "deleted";
  /** null for a file that is not text. */
  added: number | null;
  removed: number | null;
}

export interface CodeSession {
  id: string;
  user_id: string;
  title: string;
  source: "github" | "zip" | "empty";
  repo: string | null;
  private: number;
  branch: string | null;
  base_sha: string | null;
  local_base: string | null;
  pack: PackId;
  model: string;
  state: "new" | "ready" | "ended";
  crumb_session: string | null;
  files: string;
  patch: string;
  patch_cut: number;
  pushed_branch: string | null;
  pushed_sha: string | null;
  pushed_tree: string | null;
  pull_url: string | null;
  created_at: number;
  updated_at: number;
}

export interface CodeTurn {
  id: string;
  session_id: string;
  user_id: string;
  request: string;
  model: string;
  state: "queued" | "starting" | "running" | "finishing" | "done";
  finish: "completed" | "cancelled" | "limit" | "failed" | null;
  error: string | null;
  parts: string;
  read_to: number;
  outcome: string;
  stop: number;
  credits: number;
  claimed_at: number;
  followed_at: number;
  deadline: number;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
}

export type Status = "starting" | "working" | "waiting" | "asleep" | "ended";

export interface SessionView {
  id: string;
  title: string;
  source: CodeSession["source"];
  repo: string | null;
  private: boolean;
  branch: string | null;
  pack: PackId;
  model: string;
  status: Status;
  files: ChangedFile[];
  pushedBranch: string | null;
  pullUrl: string | null;
  /** Whether there are changes that were not pushed. */
  ahead: boolean;
  baseSha: string | null;
  credits: number;
  createdAt: number;
  updatedAt: number;
}

export interface TurnView {
  id: string;
  request: string;
  parts: Part[];
  done: boolean;
  finish: CodeTurn["finish"];
  error: string | null;
  code: string | null;
  credits: number;
  model: string;
  startedAt: number;
  finishedAt: number | null;
}

/** A session with what the list shows beside it. */
type Listed = Omit<CodeSession, "patch"> & {
  credits: number;
  open: CodeTurn["state"] | null;
  awake: number | null;
  tree: string | null;
};

const LISTED = `SELECT s.id, s.user_id, s.title, s.source, s.repo, s.private, s.branch, s.pack, s.model, s.state,
    s.files, s.pushed_branch, s.pushed_tree, s.pull_url, s.base_sha, s.created_at, s.updated_at,
    (SELECT COALESCE(SUM(credits), 0) FROM code_turns t WHERE t.session_id = s.id) AS credits,
    (SELECT state FROM code_turns t WHERE t.session_id = s.id AND t.state <> 'done') AS open,
    (SELECT json_extract(outcome, '$.tree') FROM code_turns t WHERE t.session_id = s.id
       AND json_extract(outcome, '$.tree') IS NOT NULL ORDER BY created_at DESC LIMIT 1) AS tree,
    (SELECT 1 FROM sandboxes b WHERE b.purpose = 'code' AND b.owner_id = s.id AND b.state = 'running'
       AND b.lease_until > ?2) AS awake
  FROM code_sessions s WHERE s.user_id = ?1`;

function viewOf(row: Listed): SessionView {
  const status: Status = row.open
    ? row.open === "queued" || row.open === "starting"
      ? "starting"
      : "working"
    : row.state === "ended"
      ? "ended"
      : row.awake
        ? "waiting"
        : "asleep";
  const files = JSON.parse(row.files) as ChangedFile[];
  return {
    id: row.id,
    title: row.title,
    source: row.source,
    repo: row.repo,
    private: row.private === 1,
    branch: row.branch,
    pack: row.pack,
    model: row.model,
    status,
    files,
    pushedBranch: row.pushed_branch,
    pullUrl: row.pull_url,
    ahead: files.length > 0 && row.tree !== row.pushed_tree,
    baseSha: row.base_sha,
    credits: row.credits,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function listSessions(userId: string): Promise<SessionView[]> {
  const { results } = await (await getDb())
    .prepare(`${LISTED} ORDER BY s.updated_at DESC LIMIT 100`)
    .bind(userId, Date.now())
    .all<Listed>();
  return results.map(viewOf);
}

export async function viewSession(userId: string, id: string): Promise<SessionView> {
  const row = await (await getDb()).prepare(`${LISTED} AND s.id = ?3`).bind(userId, Date.now(), id).first<Listed>();
  if (!row) throw missing();
  return viewOf(row);
}

const missing = () => new HttpError(404, "That code session was not found.", "not_found");

/** The session, only if it belongs to this person. */
export async function requireSession(userId: string, id: string): Promise<CodeSession> {
  const row = await (await getDb())
    .prepare("SELECT * FROM code_sessions WHERE id = ? AND user_id = ?")
    .bind(id, userId)
    .first<CodeSession>();
  if (!row) throw missing();
  return row;
}

export const turnView = (turn: CodeTurn): TurnView => ({
  id: turn.id,
  request: turn.request,
  parts: JSON.parse(turn.parts) as Part[],
  done: turn.state === "done",
  finish: turn.finish,
  error: turn.error,
  code: (JSON.parse(turn.outcome) as Outcome).code ?? null,
  credits: turn.credits,
  model: turn.model,
  startedAt: turn.started_at ?? turn.created_at,
  finishedAt: turn.finished_at,
});

export async function listTurns(sessionId: string): Promise<CodeTurn[]> {
  const { results } = await (await getDb())
    .prepare(
      "SELECT * FROM (SELECT * FROM code_turns WHERE session_id = ? ORDER BY created_at DESC LIMIT 60) ORDER BY created_at",
    )
    .bind(sessionId)
    .all<CodeTurn>();
  return results;
}

export const getTurn = async (id: string): Promise<CodeTurn | null> =>
  (await getDb()).prepare("SELECT * FROM code_turns WHERE id = ?").bind(id).first<CodeTurn>();

export async function requireOn(): Promise<void> {
  if (!(await sandboxesOn())) throw new HttpError(503, "Code sessions are not switched on yet.", "not_configured");
}

type Person = Awaited<ReturnType<typeof getPlan>>;

export interface Choice {
  pack: PackId;
  model: string;
}

/** Checks the model a person picked against their plan. */
export function checkChoice(plan: Person, raw: { pack?: unknown; model?: unknown }): Choice {
  const model = raw.model ? CHAT_MODELS.find((item) => item.id === raw.model) : undefined;
  if (raw.model && !model) throw new HttpError(400, "Choose a model from the list.", "bad_model");
  const pack = model?.pack ?? raw.pack ?? "balanced";
  if (typeof pack !== "string" || !["quick", "balanced", "deep", "code"].includes(pack)) {
    throw new HttpError(400, "Choose a model from the list.", "bad_model");
  }
  if (!plan.packs.includes(pack as PackId)) {
    throw new HttpError(402, "That model needs a higher plan.", "upgrade_required");
  }
  return { pack: pack as PackId, model: model?.id ?? "" };
}

/** Refuses a request that the plan or the credits left cannot cover. */
export async function checkRoom(userId: string, plan: Person, starting: boolean): Promise<void> {
  await requireCredits(userId, plan, 5);
  const row = await (await getDb())
    .prepare(
      `SELECT (SELECT COUNT(*) FROM code_turns WHERE user_id = ?1 AND state <> 'done') AS working,
         (SELECT COUNT(*) FROM code_sessions WHERE user_id = ?1) AS kept`,
    )
    .bind(userId)
    .first<{ working: number; kept: number }>();
  const { working, kept } = plan.sandbox;
  if ((row?.working ?? 0) >= working) {
    const text = working === 1 ? "one session at a time" : `${working} sessions at the same time`;
    throw new HttpError(409, `Your plan runs ${text}. Wait for the other to finish, or stop it.`, "too_many_working");
  }
  if (starting && (row?.kept ?? 0) >= kept) {
    throw new HttpError(409, `Your plan keeps ${kept} code sessions. Delete one to start another.`, "too_many_kept");
  }
}

export async function createSession(input: {
  userId: string;
  request: string;
  source: CodeSession["source"];
  repo?: string;
  private?: boolean;
  branch?: string | null;
  choice: Choice;
}): Promise<string> {
  const id = nanoid();
  const now = Date.now();
  await (await getDb())
    .prepare(
      `INSERT INTO code_sessions (id, user_id, title, source, repo, private, branch, pack, model, state, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'new', ?, ?)`,
    )
    .bind(
      id,
      input.userId,
      shorten(input.request),
      input.source,
      input.repo ?? null,
      input.private ? 1 : 0,
      input.branch ?? null,
      input.choice.pack,
      input.choice.model,
      now,
      now,
    )
    .run();
  return id;
}

/** Puts a request in line. It starts when someone follows it, or with the next sweep. */
export async function addTurn(session: Pick<CodeSession, "id" | "user_id">, request: string, choice: Choice) {
  const [model] = await modelsForPack(choice.pack, choice.model || undefined);
  if (!model) throw new HttpError(503, "No model in this pack is available right now.");
  const id = nanoid();
  const now = Date.now();
  const db = await getDb();
  try {
    await db.batch([
      db
        .prepare(
          "INSERT INTO code_turns (id, session_id, user_id, request, model, state, created_at) VALUES (?, ?, ?, ?, ?, 'queued', ?)",
        )
        .bind(id, session.id, session.user_id, request, model.id, now),
      db
        .prepare("UPDATE code_sessions SET pack = ?, model = ?, updated_at = ? WHERE id = ?")
        .bind(choice.pack, choice.model, now, session.id),
    ]);
  } catch (error) {
    if (String(error).includes("UNIQUE")) {
      throw new HttpError(409, "Crumb is still working on the last request.", "working");
    }
    throw error;
  }
  return id;
}

export const sandboxOf = (session: Pick<CodeSession, "id">): Promise<SandboxRow | null> =>
  findSandbox("code", session.id);

export async function deleteSession(session: CodeSession): Promise<void> {
  const row = await sandboxOf(session);
  if (row) await discard(row);
  const db = await getDb();
  await db.batch([
    db
      .prepare("UPDATE gateway_tokens SET revoked_at = ? WHERE session_id = ? AND revoked_at IS NULL")
      .bind(Date.now(), session.id),
    db.prepare("DELETE FROM code_turns WHERE session_id = ?").bind(session.id),
    db.prepare("DELETE FROM code_sessions WHERE id = ?").bind(session.id),
  ]);
}

/** The files as they were when the last request ended. Refused while Crumb is changing them. */
export async function finishedTree(session: CodeSession): Promise<string> {
  const { results } = await (await getDb())
    .prepare("SELECT state, outcome FROM code_turns WHERE session_id = ? ORDER BY created_at DESC LIMIT 60")
    .bind(session.id)
    .all<{ state: string; outcome: string }>();
  if (results.some((turn) => turn.state !== "done")) {
    throw new HttpError(409, "Wait until Crumb has finished, or stop it.", "working");
  }
  const tree = results.map((turn) => (JSON.parse(turn.outcome) as Outcome).tree).find(Boolean);
  if (!tree) throw new HttpError(400, "There is nothing here yet.", "empty");
  return tree;
}
