import { getCloudflareContext } from "@opennextjs/cloudflare";

/** Worker bindings plus any value that only exists in process.env (local dev). */
export async function getEnv(): Promise<CloudflareEnv> {
  const { env } = await getCloudflareContext({ async: true });
  return new Proxy(env as CloudflareEnv, {
    get: (target, key: string) => (target as unknown as Record<string, unknown>)[key] ?? process.env[key],
  });
}

export async function getDb(): Promise<D1Database> {
  return (await getEnv()).DB;
}
