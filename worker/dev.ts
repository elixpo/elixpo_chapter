// Local development with voice calls: passes pages to `npm run dev` and runs the relay itself.
import { handleVoice, isVoiceCall } from "./voice";

export default {
  async fetch(request: Request, env: CloudflareEnv & { NEXT_URL?: string }, ctx: ExecutionContext) {
    const next = env.NEXT_URL || "http://localhost:3000";
    const app = (inner: Request) => {
      const { host, pathname, search } = new URL(inner.url);
      const passed = new Request(next + pathname + search, inner);
      passed.headers.set("X-Forwarded-Host", host);
      return fetch(passed, { redirect: "manual" });
    };
    return isVoiceCall(request) ? handleVoice(request, env, ctx, app) : app(request);
  },
};
