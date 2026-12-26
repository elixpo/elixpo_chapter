import { getCloudflareContext } from "@opennextjs/cloudflare";

/** Worker bindings plus any value that only exists in process.env (local dev). */
export async function getEnv(): Promise<CloudflareEnv> {
  const { env } = await getCloudflareContext({ async: true });
  const bound = env as unknown as Record<string, unknown>;
  if (process.env.NODE_ENV !== "development") {
    return new Proxy(env as CloudflareEnv, { get: (_, key: string) => bound[key] ?? process.env[key] });
  }
  // On a developer's machine and in browser tests, local values win over wrangler.toml,
  // which names the live site. Nothing here may call that by accident.
  const site = `http://localhost:${process.env.PORT ?? 3000}`;
  return new Proxy(env as CloudflareEnv, {
    get: (_, key: string) => process.env[key] ?? (key === "APP_URL" ? site : bound[key]),
  });
}

export async function getDb(): Promise<D1Database> {
  return (await getEnv()).DB;
}
