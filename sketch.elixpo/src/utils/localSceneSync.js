/**
 * Tracks which locally stored canvases are safely in the cloud, so cleanup
 * never deletes the only copy of one.
 *
 * The mark lives in the canvas's autosave meta entry and holds a hash of the
 * stored value, so any later local save makes it stale by itself.
 */
import { sceneFingerprint } from '@elixpo/lixsketch/src/core/ScenePersistence.js'

const LEGACY_KEY = 'lixsketch-autosave'
const LEGACY_META_KEY = 'lixsketch-autosave-meta'
const SCENE_PREFIX = `${LEGACY_KEY}-`
const META_PREFIX = `${LEGACY_META_KEY}-`
// The worker deletes cloud scenes unused for a month; stop trusting a mark
// before that can have happened.
const MARK_MAX_AGE = 21 * 24 * 60 * 60_000

function readMeta(sessionId) {
  try {
    return JSON.parse(localStorage.getItem(META_PREFIX + sessionId)) || {}
  } catch {
    return {}
  }
}

/** The stored value for a canvas; pass it to markSceneSynced() after an upload. */
export function getStoredScene(sessionId) {
  try {
    return localStorage.getItem(SCENE_PREFIX + sessionId)
  } catch {
    return null
  }
}

/** Record that the cloud holds the scene that `stored` refers to. */
export function markSceneSynced(sessionId, stored = getStoredScene(sessionId)) {
  if (!stored) return
  try {
    localStorage.setItem(META_PREFIX + sessionId, JSON.stringify({
      ...readMeta(sessionId),
      synced: sceneFingerprint(stored),
      syncedAt: Date.now(),
    }))
  } catch {}
}

/** The cloud no longer has this canvas. */
export function clearSceneSynced(sessionId) {
  const { synced, syncedAt, ...meta } = readMeta(sessionId)
  if (!synced) return
  try {
    localStorage.setItem(META_PREFIX + sessionId, JSON.stringify(meta))
  } catch {}
}

export function isSceneSynced(sessionId) {
  const stored = getStoredScene(sessionId)
  const { synced, syncedAt } = readMeta(sessionId)
  return Boolean(stored && synced)
    && Date.now() - syncedAt < MARK_MAX_AGE
    && synced === sceneFingerprint(stored)
}

/**
 * Remove the local copies of other canvases whose latest version is in the
 * cloud. Canvases that exist only in this browser are kept.
 */
export function removeSyncedScenes(currentSessionId = null) {
  try {
    const keys = []
    for (let i = 0; i < localStorage.length; i++) keys.push(localStorage.key(i))
    const removable = keys.filter((key) => {
      // Sessionless entries from old versions; nothing restores them.
      if (key === LEGACY_KEY || key === LEGACY_META_KEY) return true
      if (!key?.startsWith(SCENE_PREFIX)) return false
      const isMeta = key.startsWith(META_PREFIX)
      const sessionId = key.slice((isMeta ? META_PREFIX : SCENE_PREFIX).length)
      if (sessionId === currentSessionId) return false
      return isSceneSynced(sessionId) || (isMeta && !getStoredScene(sessionId))
    })
    for (const key of removable) localStorage.removeItem(key)
  } catch {}
}
