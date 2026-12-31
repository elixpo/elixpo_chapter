import type { AgentEvent, FinishReason, Part } from "@/lib/agent/events";
import { getPlan } from "@/lib/billing/usage";
import { connectSandbox, type Machine, type Network, run, SandboxError, textOf, writeFile } from "@/lib/sandbox/client";
import { discard, openSandbox, rest, settle } from "@/lib/sandbox/lifecycle";
import { getDb, getEnv } from "@/lib/server/env";
import { HttpError } from "@/lib/server/http";
import { readChanges } from "./changes";
import { type Outcome, type Progress, readEvents, redact, settleParts } from "./crumb-events";
import { GATEWAY_PATH, issueToken, revokeTokens } from "./gateway";
import { fetchArchive } from "./github";
import * as scripts from "./scripts";
import { type CodeSession, type CodeTurn, getTurn, sandboxOf } from "./sessions";

/**
 * One request to Crumb, from start to end, as this app's events. Everything
 * needed to go on is in the database and in the sandbox, so any number of
 * callers can follow a turn, each can leave at any time, and the next one picks
 * up where the saved state ends. Whoever gets there first starts it and whoever
 * sees the end first finishes it.
 */

/** Someone who took on starting or finishing and went silent this long is replaced. */
const CLAIM_MS = 150_000;
const CHUNK = 1_000_000;
const WAIT_SECONDS = 20;
const SAVE_MS = 3000;
/** Pollinations sells sandbox time up to an hour ahead. */
const MAX_LEASE = 3600;
const LEASE_MARGIN = 150;

type Emit = (event: AgentEvent) => void;
export interface FollowOptions {
  /** Ends the following. The turn itself goes on. */
  signal?: AbortSignal;
  /** How many times to look at the sandbox before returning, so one request does not last for ever. */
  looks?: number;
  /** Seconds one look may wait for news. */
  wait?: number;
  /** The time to return at, for the same reason. */
  until?: number;
}

/** Hosts that Crumb and the commands it runs may reach. */
export function allowedHosts(appUrl: string): Network {
  return {
    allow: [
      new URL(appUrl).hostname,
      "github.com",
      "*.github.com",
      "*.githubusercontent.com",
      "registry.npmjs.org",
      "registry.yarnpkg.com",
      "pypi.org",
      "files.pythonhosted.org",
      "crates.io",
      "*.crates.io",
      "static.rust-lang.org",
      "proxy.golang.org",
      "sum.golang.org",
      "go.dev",
      "dl.google.com",
      "rubygems.org",
      "*.rubygems.org",
      "repo.maven.apache.org",
      "repo1.maven.org",
      "nodejs.org",
      "deb.debian.org",
      "security.debian.org",
    ],
  };
}

const sleepFor = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const loadSession = async (id: string) =>
  (await getDb()).prepare("SELECT * FROM code_sessions WHERE id = ?").bind(id).first<CodeSession>();

const spentOn = async (turnId: string) =>
  (
    await (
      await getDb()
    )
      .prepare("SELECT COALESCE(SUM(credits), 0) AS n FROM usage_ledger WHERE run_id = ?")
      .bind(turnId)
      .first<{ n: number }>()
  )?.n ?? 0;

/** Takes on a step of the turn. Only one caller gets true. */
async function claim(turn: CodeTurn, from: CodeTurn["state"], to: CodeTurn["state"]): Promise<boolean> {
  const now = Date.now();
  const { meta } = await (await getDb())
    .prepare(
      "UPDATE code_turns SET state = ?1, claimed_at = ?2 WHERE id = ?3 AND (state = ?4 OR (state = ?1 AND claimed_at < ?5))",
    )
    .bind(to, now, turn.id, from, now - CLAIM_MS)
    .run();
  return meta.changes > 0;
}

const progressOf = (turn: CodeTurn): Progress => ({
  parts: JSON.parse(turn.parts) as Part[],
  readTo: turn.read_to,
  outcome: JSON.parse(turn.outcome) as Outcome,
});

/**
 * Follows a turn and emits its events, doing whatever it needs next on the way.
 * The first events are the state so far. `result` is the last event of a turn
 * that ended; without it there is more to follow.
 */
export async function codeTurn(turnId: string, emit: Emit, options: FollowOptions = {}): Promise<void> {
  const { signal, looks = 200, until = Number.POSITIVE_INFINITY } = options;
  let turn = await getTurn(turnId);
  if (!turn) return;
  const session = await loadSession(turn.session_id);
  if (!session) return;
  emit({ type: "started", conversation_id: session.id, run_id: turn.id, model: turn.model, pack: session.pack });
  emit({ type: "resumed", parts: JSON.parse(turn.parts) as Part[] });

  for (let look = 0; look < looks && !signal?.aborted && Date.now() < until; ) {
    if (turn.state === "done") {
      emit({ type: "resumed", parts: JSON.parse(turn.parts) as Part[] });
      emit({ type: "usage", input_tokens: 0, output_tokens: 0, credits: turn.credits });
      if (turn.error) {
        emit({ type: "failed", reason: turn.error, code: (JSON.parse(turn.outcome) as Outcome).code ?? "failed" });
      }
      emit({ type: "result", message_id: turn.id, finish_reason: turn.finish ?? "failed" });
      return;
    }
    if (turn.state === "running") look += await follow(turn, emit, looks - look, options);
    else if ((turn.state === "queued" || turn.state === "starting") && (await claim(turn, "queued", "starting"))) {
      await start(turn, emit);
    } else if (turn.state === "finishing" && (await claim(turn, "finishing", "finishing"))) {
      await finish(turn, progressOf(turn), null);
    } else {
      // Someone else is on it.
      emit({ type: "progress", label: turn.state === "finishing" ? "Collecting the changes" : "Starting" });
      await sleepFor(1000);
      look++;
    }
    turn = await getTurn(turnId);
    if (!turn) return;
  }
}

/** Runs one step of the setup and says so. */
async function command(machine: Machine, turn: CodeTurn, text: string, failed: string): Promise<string> {
  await (await getDb())
    .prepare("UPDATE code_turns SET claimed_at = ? WHERE id = ? AND state = 'starting'")
    .bind(Date.now(), turn.id)
    .run();
  const ran = await run(machine, text, { timeoutMs: 120_000 });
  if (ran.exitCode === 0) return textOf(ran.stdout);
  console.error("Code session setup failed", ran.exitCode, redact(ran.stderr).slice(0, 300));
  throw new HttpError(502, failed, "setup_failed");
}

async function start(turn: CodeTurn, emit: Emit): Promise<void> {
  const session = await loadSession(turn.session_id);
  if (!session) return;
  const db = await getDb();
  const env = await getEnv();
  try {
    if (await stopped(turn)) return await finish(turn, progressOf(turn), null);
    if (session.state === "ended") throw ended();
    const plan = await getPlan(turn.user_id);
    const lease = Math.min(plan.sandbox.turnMinutes * 60 + LEASE_MARGIN, MAX_LEASE);
    const seconds = lease - LEASE_MARGIN;
    const appUrl = env.APP_URL || "https://chat.elixpo.com";
    emit({ type: "progress", label: session.state === "new" ? "Starting a sandbox" : "Waking the sandbox" });
    const { machine, fresh } = await openSandbox({
      userId: turn.user_id,
      plan,
      purpose: "code",
      ownerId: session.id,
      template: env.SANDBOX_CODE_TEMPLATE || "code-interpreter-v1",
      network: allowedHosts(appUrl),
      seconds: lease,
      runId: turn.id,
    });
    if (fresh && (session.state === "ready" || session.source === "zip")) throw ended();
    if (session.state === "new") await prepare(session, turn, machine, emit);
    emit({ type: "progress", label: "Getting Crumb ready" });
    await command(machine, turn, scripts.installCrumb(env), "Crumb could not be installed. Try again.");

    if (await stopped(turn)) return await finish(turn, progressOf(turn), null);
    const token = await issueToken({
      userId: turn.user_id,
      sessionId: session.id,
      runId: turn.id,
      model: turn.model,
      pack: session.pack,
      maxCredits: plan.sandbox.turnCredits,
      expiresAt: Date.now() + (lease + 60) * 1000,
    });
    await writeFile(machine, scripts.requestFile(turn.id), turn.request);
    const launched = await run(
      machine,
      scripts.launch(turn.id, { model: turn.model, resume: session.crumb_session, seconds }),
      // The key is in the environment of this one process, and on no disk.
      {
        timeoutMs: 30_000,
        envs: {
          CRUMB_EXEC_BASE_URL: `${appUrl}${GATEWAY_PATH}`,
          CRUMB_EXEC_API_KEY: token,
          CRUMB_EXEC_PROTOCOL: "openai_completions",
        },
      },
    );
    if (launched.exitCode !== 0) throw new HttpError(502, "Crumb could not be started. Try again.", "setup_failed");
    const now = Date.now();
    const { meta } = await db
      .prepare(
        "UPDATE code_turns SET state = 'running', started_at = ?1, followed_at = ?1, deadline = ?2 WHERE id = ?3 AND state = 'starting'",
      )
      .bind(now, now + (seconds + 30) * 1000, turn.id)
      .run();
    if (!meta.changes && !(await loadSession(session.id))) {
      // The session was deleted meanwhile, and nothing else knows of its sandbox.
      const row = await sandboxOf(session);
      if (row) await discard(row, turn.id);
      return;
    }
    // Asked to stop while it was being started.
    if (await stopped(turn)) await run(machine, scripts.stop(turn.id), { timeoutMs: 20_000 });
  } catch (error) {
    await finish(turn, progressOf(turn), null, problemOf(error));
  }
}

export const ended = () =>
  new HttpError(
    410,
    "The sandbox of this session is gone. Its changes are still here to download. Start a new session to go on.",
    "session_ended",
  );

const stopped = async (turn: CodeTurn) => (await getTurn(turn.id))?.stop === 1;

/** Puts the code in the sandbox and remembers where it started. */
async function prepare(session: CodeSession, turn: CodeTurn, machine: Machine, emit: Emit): Promise<void> {
  emit({ type: "progress", label: session.source === "github" ? `Getting ${session.repo}` : "Setting up the project" });
  let printed: string;
  let branch = session.branch;
  let sha: string | null = null;
  if (session.source === "github" && session.private) {
    const archive = await fetchArchive(session.user_id, session.repo ?? "", session.branch);
    ({ branch, sha } = archive);
    await writeFile(machine, scripts.UPLOAD, archive.bytes);
    printed = await command(machine, turn, scripts.setup.tarball, "The code could not be unpacked.");
  } else if (session.source === "github") {
    printed = await command(
      machine,
      turn,
      scripts.setup.clone(session.repo ?? "", session.branch),
      "The repository could not be opened. Check its name and branch. A private one needs your GitHub account.",
    );
  } else {
    printed = await command(
      machine,
      turn,
      session.source === "zip" ? scripts.setup.zip : scripts.setup.empty,
      "The zip file could not be unpacked. It can hold up to 20,000 files and 300 MB.",
    );
  }
  const [commit, current] = printed.trim().split("\n").slice(-2);
  if (!/^[0-9a-f]{40}$/.test(commit ?? "")) throw new SandboxError(0);
  session.local_base = commit;
  session.branch = branch ?? (session.source === "github" ? (current?.slice(0, 200) ?? null) : null);
  session.base_sha = session.source === "github" ? (sha ?? commit) : null;
  session.state = "ready";
  await (await getDb())
    .prepare("UPDATE code_sessions SET state = 'ready', local_base = ?, branch = ?, base_sha = ? WHERE id = ?")
    .bind(session.local_base, session.branch, session.base_sha, session.id)
    .run();
}

/** Reads events until Crumb ends or the caller leaves. Returns how often it looked. */
async function follow(turn: CodeTurn, emit: Emit, looks: number, options: FollowOptions): Promise<number> {
  const { signal, wait = WAIT_SECONDS, until = Number.POSITIVE_INFINITY } = options;
  const db = await getDb();
  const sandbox = await sandboxOf({ id: turn.session_id });
  let progress = progressOf(turn);
  let machine: Machine | null = null;
  let saved = 0;
  let charged = Date.now();
  let failures = 0;
  let looked = 0;
  let killed = false;

  const save = async () => {
    saved = Date.now();
    await db.batch([
      // Another caller may be further along. Its state is the same, only later.
      db
        .prepare(
          "UPDATE code_turns SET parts = ?, read_to = ?, outcome = ? WHERE id = ? AND state = 'running' AND read_to <= ?",
        )
        .bind(
          JSON.stringify(progress.parts),
          progress.readTo,
          JSON.stringify(progress.outcome),
          turn.id,
          progress.readTo,
        ),
      db.prepare("UPDATE code_turns SET followed_at = ? WHERE id = ?").bind(saved, turn.id),
    ]);
    emit({ type: "usage", input_tokens: 0, output_tokens: 0, credits: await spentOn(turn.id) });
  };

  while (looked < looks && !signal?.aborted && Date.now() < until) {
    looked++;
    try {
      if (!sandbox?.remote_id) throw new SandboxError(404);
      machine ??= await connectSandbox(sandbox.remote_id, 60);
      if (Date.now() > turn.deadline && !killed) {
        killed = true;
        progress.outcome.exit = 124;
        await run(machine, scripts.stop(turn.id), { timeoutMs: 20_000 });
      }
      const ran = await run(machine, scripts.readOn(turn.id, progress.readTo, wait, CHUNK), {
        timeoutMs: (wait + 15) * 1000,
        maxOutput: CHUNK + 100,
        signal,
      });
      const line = ran.stdout.indexOf(10);
      if (ran.exitCode !== 0 || line === -1) throw new SandboxError(0);
      failures = 0;
      const state = textOf(ran.stdout.subarray(0, line)).trim();
      const bytes = ran.stdout.subarray(line + 1);
      const read = readEvents(progress, bytes);
      progress = read.progress;
      for (const event of read.events) emit(event);
      // All of the file has been read once the exit code was there first and nothing was held back.
      if (state !== "-" && bytes.length < CHUNK) {
        progress.outcome.exit ??= /^\d+$/.test(state) ? Number(state) : -1;
        await save();
        if (await claim(turn, "running", "finishing")) {
          emit({ type: "progress", label: "Collecting the changes" });
          await finish(turn, progress, machine);
        }
        return looked;
      }
      if (Date.now() - saved > SAVE_MS) await save();
      if (Date.now() - charged > 60_000) {
        charged = Date.now();
        await settle(sandbox, turn.id);
      }
      await sleepFor(300);
    } catch (error) {
      if (signal?.aborted) break;
      machine = null;
      const gone = error instanceof SandboxError && error.gone;
      if (!(error instanceof HttpError)) console.error("Reading a code turn failed", error);
      if (!gone && ++failures < 6) {
        await sleepFor(500 * failures);
        continue;
      }
      if (await claim(turn, "running", "finishing")) {
        await finish(turn, progress, null, {
          reason: "The sandbox stopped answering, so this request ended early.",
          code: "sandbox_failed",
          lost: true,
        });
      }
      return looked;
    }
  }
  await save();
  return looked;
}

interface Problem {
  reason: string;
  code: string;
  /** The sandbox cannot be used again. */
  lost?: boolean;
}

function problemOf(error: unknown): Problem {
  if (error instanceof HttpError)
    return { reason: error.message, code: error.code, lost: error.code === "session_ended" };
  console.error("A code turn failed", error);
  return { reason: "Something went wrong. Try again.", code: "failed" };
}

/** Why a turn ended, from what Crumb said, its exit code and its key. */
function verdict(
  outcome: Outcome,
  wasStopped: boolean,
  spent: boolean,
  errors: string,
): [FinishReason, Problem | null] {
  if (wasStopped) return ["cancelled", null];
  if (outcome.exit === 124 || outcome.exit === 137) {
    return ["limit", { reason: "This request reached its time limit. Ask to continue.", code: "time_limit" }];
  }
  if (spent) {
    return [
      "limit",
      { reason: "This request used all the credits one request may use. Ask to continue.", code: "credit_limit" },
    ];
  }
  if (outcome.failed || outcome.exit !== 0) {
    const text = outcome.failed || errors || "It ended without a reason.";
    return ["failed", { reason: `Crumb stopped: ${text}`.slice(0, 400), code: "crumb_failed" }];
  }
  return [outcome.reason === "limit" ? "limit" : "completed", null];
}

/** Collects what changed, gives the sandbox and the key back, and closes the turn. */
async function finish(turn: CodeTurn, progress: Progress, open: Machine | null, problem?: Problem): Promise<void> {
  const db = await getDb();
  const session = await loadSession(turn.session_id);
  const sandbox = await sandboxOf({ id: turn.session_id });
  const { outcome } = progress;
  const { spent } = await revokeTokens(turn.id);
  let machine = open;
  let errors = "";
  let trouble = problem;
  let lost = problem?.lost ?? false;
  try {
    const ran = outcome.exit !== undefined;
    if (ran && !lost && !machine && sandbox?.remote_id) machine = await connectSandbox(sandbox.remote_id, 120);
    if (machine && session?.local_base) {
      if (outcome.exit !== 0) {
        const said = redact(textOf((await run(machine, scripts.lastErrors(turn.id))).stdout)).trim();
        errors = (said.split("\n").pop() ?? "").replace(/^Error: /, "").slice(0, 300);
      }
      const changes = await readChanges(machine, session.local_base);
      outcome.tree = changes.tree;
      await db
        .prepare("UPDATE code_sessions SET files = ?, patch = ?, patch_cut = ? WHERE id = ?")
        .bind(JSON.stringify(changes.files), changes.patch, changes.cut ? 1 : 0, session.id)
        .run();
    }
  } catch (error) {
    console.error("Could not collect the changes of a code turn", error);
    if (error instanceof SandboxError && error.gone) lost = true;
    trouble ??= { reason: "The changes of this request could not be read.", code: "sandbox_failed" };
  }

  // A sandbox that never got its project, or cannot be reached, is of no use to keep.
  const useless = lost || session?.state !== "ready";
  if (sandbox) {
    const over = useless ? discard(sandbox, turn.id) : rest(sandbox, turn.id);
    await over.catch(async (error) => {
      console.error("Could not put a sandbox to sleep", error);
      await discard(sandbox, turn.id).catch((reason) => console.error("Could not stop a sandbox", reason));
    });
  }

  const [reason, said] = verdict(outcome, await stopped(turn), spent, errors);
  const failure = reason === "cancelled" ? null : (trouble ?? said);
  outcome.code = failure?.code;
  const now = Date.now();
  await db.batch([
    db
      .prepare(
        `UPDATE code_turns SET state = 'done', finish = ?, error = ?, parts = ?, read_to = ?, outcome = ?, credits = ?,
           finished_at = ? WHERE id = ? AND state <> 'done'`,
      )
      .bind(
        reason === "cancelled" ? reason : trouble ? "failed" : reason,
        failure?.reason ?? null,
        JSON.stringify(settleParts(progress.parts)),
        progress.readTo,
        JSON.stringify(outcome),
        await spentOn(turn.id),
        now,
        turn.id,
      ),
    db
      .prepare(
        `UPDATE code_sessions SET crumb_session = COALESCE(?1, crumb_session), updated_at = ?2,
           state = CASE WHEN ?3 = 1 THEN 'ended' ELSE state END WHERE id = ?4`,
      )
      .bind(outcome.session ?? null, now, lost || (useless && session?.source === "zip") ? 1 : 0, turn.session_id),
  ]);
}

/** Asks a turn to end. Whoever follows it sees the end, so this returns at once. */
export async function stopTurn(turn: CodeTurn): Promise<void> {
  await (await getDb()).prepare("UPDATE code_turns SET stop = 1 WHERE id = ?").bind(turn.id).run();
  const now = await getTurn(turn.id);
  const sandbox = await sandboxOf({ id: turn.session_id });
  if (now?.state !== "running" || !sandbox?.remote_id) return;
  const machine = await connectSandbox(sandbox.remote_id, 60);
  await run(machine, scripts.stop(turn.id), { timeoutMs: 20_000 });
}

/** Goes on with turns that nobody follows, so none is left running or unfinished. */
export async function driveTurns(): Promise<number> {
  const quiet = Date.now() - 2 * 60_000;
  const { results } = await (await getDb())
    .prepare(
      `SELECT id FROM code_turns WHERE state <> 'done' AND MAX(followed_at, claimed_at, created_at) < ?
       ORDER BY created_at LIMIT 8`,
    )
    .bind(quiet)
    .all<{ id: string }>();
  await Promise.all(
    results.map(({ id }) =>
      codeTurn(id, () => {}, { looks: 3, wait: 1 }).catch((error) =>
        console.error("Could not go on with a turn", error),
      ),
    ),
  );
  return results.length;
}
