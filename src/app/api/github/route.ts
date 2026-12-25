import { getCached, setCache } from "@/lib/kv";
import { json } from "@/lib/server/http";

const KEY = "github:stars:v1";
const HOUR = 3600;

/** The repository's star count. It is only decoration, so a failure answers null. */
export async function GET() {
  const headers = { "Cache-Control": `public, max-age=${HOUR}` };
  try {
    const cached = await getCached<{ stars: number | null }>(KEY);
    if (cached) return json(cached, { headers });
    const response = await fetch("https://api.github.com/repos/elixpo/chat.elixpo", {
      headers: { "User-Agent": "ElixpoChat/3.0", Accept: "application/vnd.github+json" },
      signal: AbortSignal.timeout(4000),
    });
    const stars = response.ok ? ((await response.json()) as { stargazers_count: number }).stargazers_count : null;
    // GitHub limits requests by address, so a refusal is remembered for a while too.
    await setCache(KEY, { stars }, stars === null ? 600 : HOUR);
    return json({ stars }, { headers: stars === null ? {} : headers });
  } catch (error) {
    console.error("GitHub star count unavailable", error);
    return json({ stars: null });
  }
}
