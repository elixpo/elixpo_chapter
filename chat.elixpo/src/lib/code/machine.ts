import { getPlan, requireCredits } from "@/lib/billing/usage";
import type { Machine } from "@/lib/sandbox/client";
import { discard, type Opened, openSandbox, rest } from "@/lib/sandbox/lifecycle";
import { getDb, getEnv } from "@/lib/server/env";
import type { CodeSession } from "./sessions";
import { allowedHosts, ended } from "./turn";

async function open(session: Pick<CodeSession, "id" | "user_id">, seconds: number): Promise<Opened> {
  const env = await getEnv();
  const plan = await getPlan(session.user_id);
  await requireCredits(session.user_id, plan, 3);
  return openSandbox({
    userId: session.user_id,
    plan,
    purpose: "code",
    ownerId: session.id,
    template: env.SANDBOX_CODE_TEMPLATE || "code-interpreter-v1",
    network: allowedHosts(env.APP_URL || "https://chat.elixpo.com"),
    seconds,
  });
}

/** A new sandbox for a session that brings its own files. */
export const openNew = (session: Pick<CodeSession, "id" | "user_id">) => open(session, 300);

/** Wakes the sandbox of a session for a moment between two requests. */
export async function withMachine<T>(session: CodeSession, work: (machine: Machine) => Promise<T>): Promise<T> {
  if (session.state !== "ready") throw ended();
  const { row, machine, fresh } = await open(session, 180);
  if (fresh) {
    await discard(row);
    await (await getDb()).prepare("UPDATE code_sessions SET state = 'ended' WHERE id = ?").bind(session.id).run();
    throw ended();
  }
  try {
    return await work(machine);
  } finally {
    const busy = await (await getDb())
      .prepare("SELECT 1 FROM code_turns WHERE session_id = ? AND state <> 'done'")
      .bind(session.id)
      .first();
    // A request sent meanwhile needs it for longer.
    if (!busy) await rest(row).catch((error) => console.error("Could not put a sandbox to sleep", error));
  }
}
