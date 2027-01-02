// Workspace ownership for the collaboration Worker's scene and image routes.
// Mirrors src/lib/workspaceAuth.js: owners are the verified signed-in user,
// or a guest proving ownership with the per-browser guest secret (guest ids
// are shared with room members, so the id alone authorizes nothing).

export const GUEST_SECRET_HEADER = 'X-Lixsketch-Guest-Secret';
const MIN_GUEST_SECRET_LENGTH = 32;
const MAX_GUEST_SECRET_LENGTH = 256;

export interface WorkspaceActor {
  type: 'user' | 'guest';
  id: string;
  secretHash: string | null;
}

export interface OwnedScene {
  created_by: string | null;
  guest_secret_hash: string | null;
}

interface AuthEnv {
  KV: KVNamespace;
  ELIXPO_AUTH_URL: string;
}

export function isGuestId(id: unknown): id is string {
  return typeof id === 'string' && /^guest-[A-Za-z0-9_-]{1,80}$/.test(id);
}

export async function hashGuestSecret(secret: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function verifiedUserId(request: Request, env: AuthEnv): Promise<string | null> {
  const auth = request.headers.get('Authorization');
  if (!auth || !auth.startsWith('Bearer ')) return null;
  const token = auth.slice(7);
  if (!token) return null;

  // Worker-issued session (handleAuthCallback).
  const session = await env.KV.get(`session:${token}`, 'json') as { userId?: string } | null;
  if (session?.userId) return String(session.userId);

  // Elixpo accounts access token (what the web app holds).
  try {
    const res = await fetch(`${env.ELIXPO_AUTH_URL}/api/auth/me`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) return null;
    const profile = await res.json() as { id?: string; userId?: string };
    const id = profile.id || profile.userId;
    return id ? String(id) : null;
  } catch {
    return null;
  }
}

/** The verified user, or the claimed guest id plus its secret hash; null otherwise. */
export async function resolveWorkspaceActor(
  request: Request,
  env: AuthEnv,
  claimedGuestId: unknown,
): Promise<WorkspaceActor | null> {
  const userId = await verifiedUserId(request, env);
  if (userId) return { type: 'user', id: userId, secretHash: null };
  if (!isGuestId(claimedGuestId)) return null;
  const secret = request.headers.get(GUEST_SECRET_HEADER) || '';
  if (secret.length < MIN_GUEST_SECRET_LENGTH || secret.length > MAX_GUEST_SECRET_LENGTH) return null;
  return { type: 'guest', id: claimedGuestId, secretHash: await hashGuestSecret(secret) };
}

/** Whether `actor` owns `scene`; `claim` is true for a legacy guest scene with no hash yet. */
export function actorOwnsScene(actor: WorkspaceActor | null, scene: OwnedScene | null): { owns: boolean; claim: boolean } {
  if (!actor || !scene) return { owns: false, claim: false };
  const guestOwned = !scene.created_by || scene.created_by.startsWith('guest-');
  if (!guestOwned) return { owns: actor.type === 'user' && actor.id === scene.created_by, claim: false };
  if (actor.type !== 'guest' || actor.id !== scene.created_by) return { owns: false, claim: false };
  if (!scene.guest_secret_hash) return { owns: true, claim: true };
  return { owns: scene.guest_secret_hash === actor.secretHash, claim: false };
}
