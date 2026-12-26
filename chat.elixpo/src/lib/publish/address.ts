import { getEnv } from "@/lib/server/env";

/** Where links to published pages point. */
export async function addresses(): Promise<{ PUBLISHED_ORIGIN?: string; APP_URL?: string }> {
  const { PUBLISHED_ORIGIN, APP_URL } = await getEnv();
  return { PUBLISHED_ORIGIN, APP_URL };
}
