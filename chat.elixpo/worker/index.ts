// The Worker entry: serves the OpenNext app, runs its scheduled work and owns running turns.
// @ts-expect-error Written by the OpenNext build.
import app from "../.open-next/worker.js";
import { handlePages, isPagesHost } from "../src/lib/publish/pages";
import { turnRoom } from "./turn-room";
import { handleVoice, isVoiceCall } from "./voice";

// @ts-expect-error Durable Object classes OpenNext's cache needs exported.
export * from "../.open-next/worker.js";

export class TurnRoom extends turnRoom((request, env, ctx) => app.fetch(request, env, ctx)) {}

/** Which routes each cron line in wrangler.toml calls. */
const JOBS: Record<string, string[]> = {
  "17 */6 * * *": ["/api/cron/models"],
  "*/5 * * * *": ["/api/cron/sandboxes", "/api/cron/tasks"],
};

export default {
  fetch(request: Request, env: CloudflareEnv, ctx: ExecutionContext) {
    // First, so that nothing of the app can be reached on that host.
    if (isPagesHost(request, env)) return handlePages(request, env);
    if (isVoiceCall(request)) return handleVoice(request, env, ctx, (inner) => app.fetch(inner, env, ctx));
    return app.fetch(request, env, ctx);
  },
  async scheduled(event: ScheduledController, env: CloudflareEnv, ctx: ExecutionContext) {
    const paths = JOBS[event.cron];
    if (!paths) throw new Error(`No job for ${event.cron}`);
    const failed: unknown[] = [];
    for (const path of paths) {
      try {
        // A job with a lot to do says there is more, and is called again.
        for (let calls = 0, more = true; more && calls < 20; calls++) {
          const response: Response = await app.fetch(
            new Request(`${env.APP_URL ?? "https://chat.elixpo.com"}${path}`, {
              method: "POST",
              headers: { Authorization: `Bearer ${env.CRON_SECRET ?? ""}` },
            }),
            env,
            ctx,
          );
          if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
          more = ((await response.json()) as { more?: boolean }).more === true;
        }
      } catch (error) {
        // The other jobs on this line still run.
        failed.push(error);
      }
    }
    if (failed.length) throw failed[0];
  },
};
