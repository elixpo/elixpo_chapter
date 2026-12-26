import { nanoid } from "nanoid";
import { type Plan, POLLEN_PER_CREDIT } from "@/lib/billing/plans";
import { recordCredits, requireCredits } from "@/lib/billing/usage";
import { getDb, getEnv } from "@/lib/server/env";
import { HttpError } from "@/lib/server/http";
import {
  connectSandbox,
  createSandbox,
  killSandbox,
  listSandboxes,
  type Machine,
  type Network,
  pauseSandbox,
  SandboxError,
  setSandboxTimeout,
} from "./client";

/**
 * Who has which sandbox, for how long, and what it cost. A row in `sandboxes`
 * exists for as long as the real one may. Every way out of a piece of work ends
 * in `rest` or `discard`; `sweepSandboxes` catches what a crash left behind.
 */

export type Purpose = "python" | "code";

export interface SandboxRow {
  id: string;
  user_id: string;
  purpose: Purpose;
  owner_id: string;
  remote_id: string | null;
  state: "starting" | "running" | "paused";
  rate: number;
  lease_until: number;
  paid_until: number;
  files: string;
  created_at: number;
  used_at: number;
}

/** How many the Pollinations account may run at once (GET /alpha/e2b/pricing, maxRunning). */
const MAX_RUNNING = 8;
/** Longer leases are paid for in steps of this many seconds. */
const STEP = 600;
const START_LIMIT_MS = 3 * 60_000;
const KEEP_ASLEEP_MS = 7 * 86_400_000;

const creditsForTime = (seconds: number, rate: number) =>
  seconds <= 0 ? 0 : Math.max(1, Math.ceil((seconds * rate) / POLLEN_PER_CREDIT - 1e-9));

export async function findSandbox(purpose: Purpose, ownerId: string): Promise<SandboxRow | null> {
  return (await getDb())
    .prepare("SELECT * FROM sandboxes WHERE purpose = ? AND owner_id = ?")
    .bind(purpose, ownerId)
    .first<SandboxRow>();
}

const forget = async (row: SandboxRow) =>
  (await getDb()).prepare("DELETE FROM sandboxes WHERE id = ?").bind(row.id).run();

/** Moves the paid time forward and charges the difference. Two callers never charge the same time. */
async function payUntil(row: SandboxRow, until: number, runId?: string): Promise<number> {
  const from = Math.max(row.paid_until, 0);
  if (until <= from) return 0;
  const db = await getDb();
  const { meta } = await db
    .prepare("UPDATE sandboxes SET paid_until = ? WHERE id = ? AND paid_until = ?")
    .bind(until, row.id, row.paid_until)
    .run();
  if (!meta.changes) return 0;
  row.paid_until = until;
  const credits = creditsForTime((until - from) / 1000, row.rate);
  await recordCredits({ userId: row.user_id, kind: "sandbox", model: `sandbox/${row.purpose}`, credits, runId });
  return credits;
}

/** Charges the steps a long lease has used since the last time. */
export async function settle(row: SandboxRow, runId?: string): Promise<number> {
  const until = Math.min(Date.now(), row.lease_until);
  if (row.state !== "running" || until <= row.paid_until) return 0;
  const steps = Math.ceil((until - row.paid_until) / (STEP * 1000));
  return payUntil(row, row.paid_until + steps * STEP * 1000, runId);
}

async function extend(row: SandboxRow, machine: Machine, seconds: number, runId?: string): Promise<number> {
  const now = Date.now();
  const db = await getDb();
  let credits = 0;
  if (row.state === "running") credits += await settle(row, runId);
  // Time while it was asleep is not charged. Another request may have extended it meanwhile.
  const lease = await db
    .prepare(
      `UPDATE sandboxes SET state = 'running', rate = ?1, used_at = ?2, paid_until = MAX(paid_until, ?2),
         lease_until = CASE WHEN state = 'running' THEN MAX(lease_until, ?3) ELSE ?3 END
       WHERE id = ?4 RETURNING lease_until, paid_until`,
    )
    .bind(machine.rate, now, now + seconds * 1000, row.id)
    .first<{ lease_until: number; paid_until: number }>();
  if (!lease) throw new SandboxError(0);
  Object.assign(row, lease, { state: "running", rate: machine.rate, used_at: now });
  credits += await payUntil(row, now + Math.min(seconds, STEP) * 1000, runId);
  return credits;
}

export interface Opened {
  row: SandboxRow;
  machine: Machine;
  /** It was made just now, so nothing is in it. */
  fresh: boolean;
  credits: number;
}

export async function openSandbox(input: {
  userId: string;
  plan: Plan;
  purpose: Purpose;
  ownerId: string;
  template: string;
  network: Network | null;
  /** How long it is needed. */
  seconds: number;
  runId?: string;
}): Promise<Opened> {
  const known = await findSandbox(input.purpose, input.ownerId);
  if (known?.remote_id) {
    try {
      const machine = await connectSandbox(known.remote_id, input.seconds);
      return { row: known, machine, fresh: false, credits: await extend(known, machine, input.seconds, input.runId) };
    } catch (error) {
      if (!(error instanceof SandboxError && error.gone)) throw error;
      await forget(known);
    }
  } else if (known) {
    if (known.created_at > Date.now() - START_LIMIT_MS) {
      throw new HttpError(409, "The sandbox is still starting. Try again in a moment.", "sandbox_starting");
    }
    await forget(known);
  }

  await requireCredits(input.userId, input.plan, 5);
  const now = Date.now();
  const row: SandboxRow = {
    id: nanoid(),
    user_id: input.userId,
    purpose: input.purpose,
    owner_id: input.ownerId,
    remote_id: null,
    state: "starting",
    rate: 0,
    lease_until: 0,
    paid_until: 0,
    files: "[]",
    created_at: now,
    used_at: now,
  };
  const db = await getDb();
  // The unique owner makes this the only one starting.
  const claimed = await db
    .prepare(
      `INSERT INTO sandboxes (id, user_id, purpose, owner_id, state, created_at, used_at)
       VALUES (?, ?, ?, ?, 'starting', ?, ?) ON CONFLICT (purpose, owner_id) DO NOTHING`,
    )
    .bind(row.id, row.user_id, row.purpose, row.owner_id, now, now)
    .run();
  if (!claimed.meta.changes) {
    throw new HttpError(409, "The sandbox is still starting. Try again in a moment.", "sandbox_starting");
  }
  let machine: Machine | null = null;
  try {
    machine = await create(input);
    row.remote_id = machine.id;
    await db.prepare("UPDATE sandboxes SET remote_id = ? WHERE id = ?").bind(machine.id, row.id).run();
    return { row, machine, fresh: true, credits: await extend(row, machine, input.seconds, input.runId) };
  } catch (error) {
    if (machine) await killSandbox(machine.id).catch((reason) => console.error("Could not stop a sandbox", reason));
    await forget(row);
    throw error;
  }
}

/** Marks our sandboxes, so a sweep never touches others on the same account. */
async function mark(): Promise<Record<string, string>> {
  const { APP_URL } = await getEnv();
  return { app: "elixpo-chat", site: new URL(APP_URL ?? "http://localhost").host };
}

async function create(input: Parameters<typeof openSandbox>[0]): Promise<Machine> {
  const options = {
    template: input.template,
    timeout: input.seconds,
    network: input.network,
    keep: input.purpose === "code",
    metadata: { ...(await mark()), purpose: input.purpose },
  };
  const { n } = (await (
    await getDb()
  )
    .prepare("SELECT COUNT(*) AS n FROM sandboxes WHERE state = 'starting' OR (state = 'running' AND lease_until > ?)")
    .bind(Date.now())
    .first<{ n: number }>()) ?? { n: 0 };
  // This one's own row is counted already.
  if (n > MAX_RUNNING && !(await makeRoom())) throw busy();
  try {
    return await createSandbox(options);
  } catch (error) {
    if (!(error instanceof SandboxError && error.answered === 429) || !(await makeRoom())) throw error;
    return createSandbox(options);
  }
}

const busy = () =>
  new SandboxError(429, "All sandboxes are in use right now. Try again in a few minutes.", "sandboxes_busy");

/** Frees the place of the sandbox that has been idle longest. */
async function makeRoom(): Promise<boolean> {
  const row = await (await getDb())
    .prepare(
      `SELECT * FROM sandboxes s WHERE state = 'running' AND remote_id IS NOT NULL AND lease_until > ?1 AND used_at < ?2
         AND NOT EXISTS (SELECT 1 FROM code_turns t WHERE t.session_id = s.owner_id AND t.state <> 'done')
       ORDER BY used_at LIMIT 1`,
    )
    .bind(Date.now(), Date.now() - 30_000)
    .first<SandboxRow>();
  if (!row) return false;
  if (row.purpose === "python") await discard(row);
  else await sleep(row);
  return true;
}

/** Puts it to sleep now. Its files stay, and sleeping costs nothing. */
export async function sleep(row: SandboxRow, runId?: string): Promise<void> {
  await settle(row, runId);
  try {
    if (row.remote_id) await pauseSandbox(row.remote_id);
  } catch (error) {
    if (!(error instanceof SandboxError && error.gone)) throw error;
    await forget(row);
    return;
  }
  const now = Date.now();
  await (await getDb())
    .prepare("UPDATE sandboxes SET state = 'paused', lease_until = ?1, paid_until = ?1, used_at = ?1 WHERE id = ?2")
    .bind(now, row.id)
    .run();
  Object.assign(row, { state: "paused", lease_until: now, paid_until: now });
}

/** Ends a piece of work. It stays awake for the time already paid, then sleeps by itself. */
export async function rest(row: SandboxRow, runId?: string): Promise<void> {
  await settle(row, runId);
  const left = Math.floor((row.paid_until - Date.now()) / 1000);
  if (left < 60 || !row.remote_id) return sleep(row, runId);
  try {
    await setSandboxTimeout(row.remote_id, Math.min(left, STEP));
  } catch {
    // Without a shorter time it would run on, so it must stop now.
    return sleep(row, runId);
  }
  await (await getDb())
    .prepare("UPDATE sandboxes SET lease_until = paid_until, used_at = ? WHERE id = ?")
    .bind(Date.now(), row.id)
    .run();
}

/** Deletes it and everything in it. The row stays when that fails, so the sweep tries again. */
export async function discard(row: SandboxRow, runId?: string): Promise<void> {
  if (row.remote_id) {
    await settle(row, runId).catch((error) => console.error("Could not charge sandbox time", error));
    await killSandbox(row.remote_id);
  }
  await forget(row);
}

/** For when an account is erased. */
export async function discardAll(userId: string): Promise<void> {
  const { results } = await (await getDb())
    .prepare("SELECT * FROM sandboxes WHERE user_id = ?")
    .bind(userId)
    .all<SandboxRow>();
  // One that cannot be stopped now has no row afterwards, and the sweep deletes strays.
  for (const row of results) await discard(row).catch((error) => console.error("Could not stop a sandbox", error));
}

/** Removes what nobody uses any more. Returns the code sessions whose files are gone. */
export async function sweepSandboxes(): Promise<{ removed: number; ended: string[] }> {
  const db = await getDb();
  const now = Date.now();
  const { results } = await db.prepare("SELECT * FROM sandboxes").all<SandboxRow>();
  const ended: string[] = [];
  let removed = 0;
  for (const row of results) {
    try {
      const abandoned = !row.remote_id && row.created_at < now - START_LIMIT_MS;
      const over = row.state === "running" && row.lease_until < now;
      const forgotten = row.state === "paused" && row.used_at < now - KEEP_ASLEEP_MS;
      if (abandoned || forgotten || (over && row.purpose === "python")) {
        await discard(row);
        removed++;
        if (row.purpose === "code") ended.push(row.owner_id);
      } else if (over) {
        // It went to sleep by itself when its time was up.
        await settle(row);
        await db
          .prepare("UPDATE sandboxes SET state = 'paused', paid_until = lease_until WHERE id = ? AND lease_until < ?")
          .bind(row.id, now)
          .run();
      }
    } catch (error) {
      console.error("Sandbox sweep", error);
    }
  }
  // Ones made by this site that no row knows, such as after a crash between two steps.
  const known = await db.prepare("SELECT remote_id FROM sandboxes").all<{ remote_id: string | null }>();
  const ours = new Set(known.results.map((row) => row.remote_id));
  for (const { sandboxID, startedAt } of await listSandboxes(await mark())) {
    if (ours.has(sandboxID) || Date.parse(startedAt) > now - 10 * 60_000) continue;
    await killSandbox(sandboxID).catch((error) => console.error("Sandbox sweep", error));
    removed++;
  }
  return { removed, ended };
}
