'use client'

import { useState } from 'react'
import useUIStore from '@/store/useUIStore'
import { keepLocalSceneVersion, loadCloudSceneVersion } from '@/hooks/useAutoSave'
import { showToast } from '@/utils/toast'

export default function SceneConflictBanner() {
  const conflict = useUIStore((s) => s.sceneConflict)
  const [busy, setBusy] = useState(false)

  if (!conflict) return null

  const onLoadOther = async () => {
    setBusy(true)
    try {
      await loadCloudSceneVersion()
    } catch {
      showToast('Could not load the other version', { tone: 'warn', duration: 2200 })
    } finally {
      setBusy(false)
    }
  }

  const onKeepLocal = async () => {
    setBusy(true)
    try {
      const ok = await keepLocalSceneVersion()
      if (!ok) {
        showToast('Could not save this version yet', { tone: 'warn', duration: 2200 })
      }
    } catch {
      showToast('Could not save this version yet', { tone: 'warn', duration: 2200 })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      role="alert"
      className="fixed top-12 left-0 right-0 z-[1002] flex flex-wrap items-center gap-2 border-b border-border-light bg-surface-card px-4 py-2 text-sm text-text-primary font-[lixFont]"
    >
      <span className="flex-1">
        This canvas was changed in another tab or device. Autosave is paused until you choose a version.
      </span>
      <button
        type="button"
        disabled={busy}
        className="px-3 py-1 rounded-lg border border-border-light hover:bg-surface-hover cursor-pointer disabled:opacity-50"
        onClick={onLoadOther}
      >
        Load other version
      </button>
      <button
        type="button"
        disabled={busy}
        className="px-3 py-1 rounded-lg border border-border-light hover:bg-surface-hover cursor-pointer disabled:opacity-50"
        onClick={onKeepLocal}
      >
        Keep this version
      </button>
    </div>
  )
}
