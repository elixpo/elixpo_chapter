import { beforeEach, vi } from "vitest";
import { sha256Hex } from "@/lib/server/crypto";
import { d1, migratedDatabase } from "./d1";
import { RELEASE_PATH, RELEASE_SHA256 } from "./mock-sandbox.mjs";

/** Bindings the code under test sees. Rebuilt for every test. */
export const world: {
  env: Record<string, any>;
  sql: ReturnType<typeof migratedDatabase>;
  waiting: Promise<unknown>[];
} = {} as any;

vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: async () => ({
    env: world.env,
    ctx: { waitUntil: (work: Promise<unknown>) => world.waiting.push(work) },
  }),
}));

beforeEach(() => {
  world.sql = migratedDatabase();
  world.waiting = [];
  world.env = { DB: d1(world.sql), APP_URL: "https://chat.test", POLLINATIONS_API_KEY: "k" };
});

/** Points the Cloudinary and Pollinations clients at a running mock. */
export function useMock(url: string) {
  Object.assign(world.env, {
    POLLINATIONS_BASE_URL: url,
    CLOUDINARY_BASE_URL: url,
    PAGES_BASE_URL: url,
    CLOUDINARY_CLOUD_NAME: "platform",
    CLOUDINARY_API_KEY: "key",
    CLOUDINARY_API_SECRET: "platform-secret",
    CLOUDINARY_OAUTH_CLIENT_ID: "client",
    CLOUDINARY_OAUTH_CLIENT_SECRET: "client-secret",
    CLOUDINARY_CONNECTION_ENCRYPTION_KEY: "encryption-key",
  });
}

/** Switches sandboxes on, and points them, Crumb's release and GitHub at the mock. */
export function useSandboxes(url: string) {
  Object.assign(world.env, {
    SANDBOXES: "on",
    SANDBOX_BASE_URL: url,
    CRUMB_RELEASE_URL: `${url}${RELEASE_PATH}`,
    CRUMB_RELEASE_SHA256: RELEASE_SHA256,
    GITHUB_API_URL: `${url}/github`,
  });
}

/** Adds a user with a session. Their cookie is `elixpo_session=token-<id>`. */
export async function signIn(id: string) {
  const user = addUser(id);
  world.sql
    .prepare("INSERT INTO auth_sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, 0, ?)")
    .run(await sha256Hex(`token-${id}`), id, Date.now() + 60_000);
  return user;
}

export function addUser(id = "u1") {
  world.sql
    .prepare("INSERT INTO users (id, email, display_name, created_at, last_seen_at) VALUES (?, ?, ?, 0, 0)")
    .run(id, `${id}@example.com`, id);
  return { id, email: `${id}@example.com`, username: null, displayName: id, avatarUrl: null };
}
