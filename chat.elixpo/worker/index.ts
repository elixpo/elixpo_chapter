// The Worker entry: serves the OpenNext app and runs its scheduled work.
// @ts-expect-error Written by the OpenNext build.
import app from "../.open-next/worker.js";

// @ts-expect-error Durable Object classes OpenNext's cache needs exported.
export * from "../.open-next/worker.js";

export default {
  fetch: app.fetch,
  async scheduled(_event: ScheduledController, env: CloudflareEnv, ctx: ExecutionContext) {
    const response: Response = await app.fetch(
      new Request(`${env.APP_URL ?? "https://chat.elixpo.com"}/api/cron/models`, {
        method: "POST",
        headers: { Authorization: `Bearer ${env.CRON_SECRET ?? ""}` },
      }),
      env,
      ctx,
    );
    if (!response.ok) throw new Error(`Model refresh: HTTP ${response.status}`);
  },
};
