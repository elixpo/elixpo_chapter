import { currentUser, type User } from '@/lib/auth'
import { bindings } from '@/lib/cloudflare'

/**
 * How far an account has come through setup. A website cannot see programs
 * installed on the visitor's computer, so "installed" means the account has
 * signed in from the Crumb CLI at least once (`crumb auth login`).
 */
export interface SetupState {
  user: User | null
  terminalLastSeen: number | null
  pollinations: { expiresAt: number; scope: string } | null
}

export type SetupStage = 'install' | 'connect' | 'ready'

export function setupStage(state: SetupState): SetupStage {
  if (!state.user || !state.terminalLastSeen) return 'install'
  return state.pollinations ? 'ready' : 'connect'
}

export async function setupState(): Promise<SetupState> {
  const user = await currentUser().catch(() => null)
  if (!user) return { user: null, terminalLastSeen: null, pollinations: null }
  try {
    const db = (await bindings()).DB
    const [terminal, connection] = await Promise.all([
      db.prepare('SELECT last_seen_at FROM terminal_devices WHERE user_id = ?')
        .bind(user.id).first<{ last_seen_at: number }>(),
      db.prepare(`
        SELECT token_expires_at, oauth_scope FROM pollinations_connections
        WHERE user_id = ? AND token_expires_at > unixepoch()
      `).bind(user.id).first<{ token_expires_at: number; oauth_scope: string }>(),
    ])
    return {
      user,
      terminalLastSeen: terminal?.last_seen_at ?? null,
      pollinations: connection ? { expiresAt: connection.token_expires_at, scope: connection.oauth_scope } : null,
    }
  } catch {
    // Before migration 0004 runs, or if D1 is briefly unavailable, fall back
    // to the signed-in view without setup progress.
    return { user, terminalLastSeen: null, pollinations: null }
  }
}

/** Notes that this account signed in from the CLI. Never fails the caller. */
export async function recordTerminalSignIn(userId: string): Promise<void> {
  try {
    await (await bindings()).DB.prepare(`
      INSERT INTO terminal_devices (user_id, first_seen_at, last_seen_at)
      VALUES (?, unixepoch(), unixepoch())
      ON CONFLICT(user_id) DO UPDATE SET last_seen_at = excluded.last_seen_at
    `).bind(userId).run()
  } catch (error) {
    console.warn('[crumb/terminal] could not record CLI sign-in', error instanceof Error ? error.message : 'unknown error')
  }
}
