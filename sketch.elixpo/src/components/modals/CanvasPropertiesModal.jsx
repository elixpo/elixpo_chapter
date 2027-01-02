"use client"

import { useState, useEffect, useRef } from 'react'
import useUIStore from '@/store/useUIStore'
import useSketchStore from '@/store/useSketchStore'
import useAuthStore from '@/store/useAuthStore'
import useCollabStore from '@/store/useCollabStore'
import { useProfileStore } from '@/hooks/useGuestProfile'
import { getSessionID } from '@/hooks/useSessionID'
import { triggerDocCloudSync, persistLayoutMode } from '@/hooks/useDocAutoSave'
import { showToast } from '@/utils/toast'
import { localSceneBytes } from '@/utils/sceneLocalStore'

function formatBytes(bytes) {
  if (!bytes || bytes === 0) return '0 B'
  const k = 1024
  const sizes = ['B', 'KB', 'MB']
  const i = Math.floor(Math.log(bytes) / Math.log(k))
  return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i]
}

function InfoRow({ label, value, icon, color }) {
  return (
    <div className="flex items-center justify-between py-2 px-1">
      <div className="flex items-center gap-2 text-text-dim text-xs">
        <i className={`bx ${icon} text-sm ${color || 'text-text-muted'}`} aria-hidden="true" />
        {label}
      </div>
      <span className="text-text-secondary text-xs font-medium">{value}</span>
    </div>
  )
}

export default function CanvasPropertiesModal() {
  const isOpen = useUIStore((s) => s.canvasPropertiesOpen)
  const toggle = useUIStore((s) => s.toggleCanvasProperties)
  const workspaceName = useUIStore((s) => s.workspaceName)
  const saveStatus = useUIStore((s) => s.saveStatus)

  const isAuthenticated = useAuthStore((s) => s.isAuthenticated)
  const authUser = useAuthStore((s) => s.user)
  const guestProfile = useProfileStore((s) => s.profile)

  const collabConnected = useCollabStore((s) => s.connected)
  const collabUsers = useCollabStore((s) => s.users)
  const collabIsAdmin = useCollabStore((s) => s.isAdmin)
  const collabConnectionId = useCollabStore((s) => s.connectionId)
  const sharingEnabled = useCollabStore((s) => s.sharingEnabled)
  const defaultRole = useCollabStore((s) => s.defaultRole)
  const inviteToken = useCollabStore((s) => s.inviteToken)
  const maxUsers = useCollabStore((s) => s.maxUsers)
  const ws = useCollabStore((s) => s.ws)

  const layoutMode = useSketchStore((s) => s.layoutMode)
  const setLayoutMode = useSketchStore((s) => s.setLayoutMode)
  const handleSetLayout = (mode) => {
    if (mode === layoutMode) return
    setLayoutMode(mode)
    persistLayoutMode(mode)
  }

  const myUserId = isAuthenticated ? authUser?.id : guestProfile?.id

  const sendCollabControl = (message) => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return
    ws.send(JSON.stringify(message))
  }

  const handleCopyInvite = async () => {
    const roomId = useCollabStore.getState().roomId
    const key = useUIStore.getState().sessionEncryptionKey
      || useUIStore.getState().loadEncryptionKeyForSession(roomId)
    if (!roomId || !inviteToken || !key) return
    const link = `${window.location.origin}/room/${encodeURIComponent(roomId)}?invite=${encodeURIComponent(inviteToken)}#key=${encodeURIComponent(key)}`
    await navigator.clipboard.writeText(link)
    showToast('Live collaboration invite copied', { tone: 'success', duration: 1800 })
  }

  const [stats, setStats] = useState({
    shapeCount: 0,
    canvasSize: '0 x 0',
    zoom: 1,
    dataSize: '0 B',
    sessionId: '',
  })

  useEffect(() => {
    if (!isOpen) return

    const shapes = window.shapes || []
    const vb = window.svg?.viewBox?.baseVal
    const zoom = window.currentZoom || 1
    const sessionId = getSessionID() || ''

    // Estimate canvas data size from localStorage (per-session key, fall
    // back to the legacy single-key entry).
    const sceneSavedKey = sessionId ? `lixsketch-autosave-${sessionId}` : 'lixsketch-autosave'
    // The key holds either the body or an IndexedDB pointer that records
    // the body size (see utils/sceneLocalStore.js).
    const dataSize = localSceneBytes(sceneSavedKey) || localSceneBytes('lixsketch-autosave')

    // Doc stats: pulled from the doc-autosave localStorage buffer.
    const docKey = sessionId ? `lixsketch-doc-autosave-${sessionId}` : 'lixsketch-doc-autosave'
    const docMetaKey = sessionId ? `lixsketch-doc-autosave-meta-${sessionId}` : 'lixsketch-doc-autosave-meta'
    const docSaved = localStorage.getItem(docKey)
    let docBlockCount = 0
    let docSize = 0
    let docSavedAt = null
    if (docSaved) {
      docSize = new Blob([docSaved]).size
      try {
        const parsed = JSON.parse(docSaved)
        if (Array.isArray(parsed?.blocks)) docBlockCount = parsed.blocks.length
        if (parsed?.savedAt) docSavedAt = parsed.savedAt
      } catch {}
    }
    let docCloudUpdatedAt = null
    try {
      const meta = JSON.parse(localStorage.getItem(docMetaKey) || '{}')
      docCloudUpdatedAt = meta?.lastSeenUpdatedAt || null
    } catch {}

    // Count shape types
    const typeCounts = {}
    shapes.forEach(s => {
      const name = s.shapeName || 'unknown'
      typeCounts[name] = (typeCounts[name] || 0) + 1
    })

    setStats({
      shapeCount: shapes.length,
      canvasSize: vb ? `${Math.round(vb.width)} x ${Math.round(vb.height)}` : 'N/A',
      zoom: Math.round(zoom * 100),
      dataSize: formatBytes(dataSize),
      sessionId,
      typeCounts,
      docBlockCount,
      docSize: formatBytes(docSize),
      docSavedAt,
      docCloudUpdatedAt,
    })
  }, [isOpen])

  const closeButtonRef = useRef(null)
  const previousFocusRef = useRef(null)

  useEffect(() => {
    if (!isOpen) return
    previousFocusRef.current = document.activeElement
    closeButtonRef.current?.focus()
    const handleKey = (e) => {
      if (e.key === 'Escape') toggle()
    }
    document.addEventListener('keydown', handleKey)
    return () => {
      document.removeEventListener('keydown', handleKey)
      if (previousFocusRef.current && typeof previousFocusRef.current.focus === 'function') {
        previousFocusRef.current.focus()
      }
      previousFocusRef.current = null
    }
  }, [isOpen, toggle])

  if (!isOpen) return null

  const ownerName = isAuthenticated
    ? (authUser?.displayName || authUser?.email || 'You')
    : (guestProfile?.displayName || 'Guest')

  const ownerType = isAuthenticated ? 'Authenticated' : 'Guest'

  return (
    <div
      className="fixed inset-0 z-[9999] flex items-center justify-center font-[lixFont]"
      onClick={toggle}
    >
      <div className="absolute inset-0 bg-black/60 backdrop-blur-sm" />

      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="canvas-properties-title"
        className="relative bg-surface-card border border-border-light rounded-2xl w-[640px] max-w-[94vw] mx-4 max-h-[85vh] overflow-y-auto docs-scroll"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between px-5 pt-4 pb-2">
          <div className="flex items-center gap-2">
            <i className="bx bx-info-circle text-lg text-accent-blue" aria-hidden="true" />
            <h2 id="canvas-properties-title" className="text-text-primary text-sm font-medium">Canvas Properties</h2>
          </div>
          <button
            ref={closeButtonRef}
            type="button"
            onClick={toggle}
            className="w-7 h-7 flex items-center justify-center rounded-lg text-text-muted hover:text-text-primary hover:bg-surface-hover cursor-pointer transition-all duration-200"
            aria-label="Close">
            <i className="bx bx-x text-xl" aria-hidden="true" />
          </button>
        </div>

        <div className="px-5 pb-5 flex flex-col gap-3">
          {/* Workspace Info */}
          <div className="p-3 rounded-xl border border-border-light bg-surface/50">
            <p className="text-text-dim text-[10px] uppercase tracking-wider mb-2">Workspace</p>
            <InfoRow label="Name" value={workspaceName || 'Untitled'} icon="bx-rename" />
            <InfoRow label="Owner" value={ownerName} icon="bx-user" />
            <InfoRow label="Account" value={ownerType} icon="bx-shield" color={isAuthenticated ? 'text-green-400' : 'text-yellow-400'} />
            <InfoRow
              label="Session ID"
              value={
                <span className="font-mono text-[10px] text-text-dim max-w-[140px] truncate inline-block" title={stats.sessionId}>
                  {stats.sessionId}
                </span>
              }
              icon="bx-hash"
            />
          </div>

          {/* Canvas Stats */}
          <div className="p-3 rounded-xl border border-border-light bg-surface/50">
            <p className="text-text-dim text-[10px] uppercase tracking-wider mb-2">Canvas</p>
            <InfoRow label="Shapes" value={stats.shapeCount} icon="bx-shape-square" color="text-blue-400" />
            <InfoRow label="Viewport" value={stats.canvasSize} icon="bx-expand" />
            <InfoRow label="Zoom" value={`${stats.zoom}%`} icon="bx-zoom-in" />
            <InfoRow label="Local data" value={stats.dataSize} icon="bx-data" />

            {/* Shape breakdown */}
            {stats.typeCounts && Object.keys(stats.typeCounts).length > 0 && (
              <div className="mt-2 pt-2 border-t border-border-light">
                <p className="text-text-dim text-[10px] uppercase tracking-wider mb-1.5">Shape Breakdown</p>
                <div className="flex flex-wrap gap-1.5">
                  {Object.entries(stats.typeCounts).map(([type, count]) => (
                    <span
                      key={type}
                      className="px-2 py-0.5 rounded-md bg-surface text-text-muted text-[10px] border border-border-light"
                    >
                      {type}: {count}
                    </span>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* Document */}
          <div className="p-3 rounded-xl border border-border-light bg-surface/50">
            <div className="flex items-center justify-between mb-2">
              <p className="text-text-dim text-[10px] uppercase tracking-wider">Document</p>
              <button
                type="button"
                onClick={() => triggerDocCloudSync()}
                title="Force sync the doc to cloud"
                className="text-[10px] text-accent-blue hover:text-accent-blue-hover px-1.5 py-0.5 rounded hover:bg-accent-blue/10 cursor-pointer transition-all duration-200"
              >
                Sync now
              </button>
            </div>

            {/* Layout mode pill toggle */}
            <div
              role="group"
              aria-label="Layout mode"
              className="flex items-center gap-1 bg-surface/60 border border-border-light rounded-lg p-0.5 mb-2"
            >
              {[
                { key: 'canvas', icon: 'bx-pen', label: 'Canvas' },
                { key: 'split', icon: 'bx-layout', label: 'Split' },
                { key: 'docs', icon: 'bxs-notepad', label: 'Docs' },
              ].map((m) => {
                const active = layoutMode === m.key
                return (
                  <button
                    key={m.key}
                    type="button"
                    aria-pressed={active}
                    onClick={() => handleSetLayout(m.key)}
                    className={`flex-1 flex items-center justify-center gap-1 h-6 rounded-md text-[10.5px] transition-all duration-150 ${
                      active
                        ? 'bg-accent-blue text-text-primary'
                        : 'text-text-muted hover:text-text-primary hover:bg-surface-hover'
                    }`}
                  >
                    <i className={`bx ${m.icon} text-[11px]`} aria-hidden="true" />
                    {m.label}
                  </button>
                )
              })}
            </div>

            <InfoRow label="Blocks" value={stats.docBlockCount || 0} icon="bx-list-ul" color="text-purple-400" />
            <InfoRow label="Local size" value={stats.docSize || '0 B'} icon="bx-data" />
            <InfoRow
              label="Last local save"
              value={
                stats.docSavedAt
                  ? new Date(stats.docSavedAt).toLocaleTimeString()
                  : '—'
              }
              icon="bx-time"
            />
            <InfoRow
              label="Last cloud sync"
              value={
                stats.docCloudUpdatedAt
                  ? new Date(stats.docCloudUpdatedAt).toLocaleString()
                  : '—'
              }
              icon="bx-cloud"
              color={stats.docCloudUpdatedAt ? 'text-green-400' : 'text-text-muted'}
            />
          </div>

          {/* Save & Sync Status */}
          <div className="p-3 rounded-xl border border-border-light bg-surface/50">
            <p className="text-text-dim text-[10px] uppercase tracking-wider mb-2">Sync Status</p>
            <div className="flex items-center gap-2 py-1.5">
              <span aria-hidden="true" className={`w-2 h-2 rounded-full ${
                saveStatus === 'cloud' ? 'bg-green-400' :
                saveStatus === 'local' ? 'bg-yellow-400' :
                'bg-text-dim'
              }`} />
              <span className="text-text-secondary text-xs">
                {saveStatus === 'cloud' ? 'Synced to cloud' :
                 saveStatus === 'local' ? 'Saved locally (pending cloud sync)' :
                 'Not saved yet'}
              </span>
            </div>
          </div>

          {/* Collaboration Status */}
          <div className="p-3 rounded-xl border border-border-light bg-surface/50">
            <div className="flex items-center justify-between mb-2">
              <p className="text-text-dim text-[10px] uppercase tracking-wider">Collaboration</p>
              {collabConnected && collabUsers && (
                <span className="text-text-dim text-[10px]">
                  {collabUsers.length}/{maxUsers} participant{collabUsers.length !== 1 ? 's' : ''}
                </span>
              )}
            </div>
            {collabConnected ? (
              <>
                <div className="flex items-center gap-2 py-1.5">
                  <span aria-hidden="true" className="w-2 h-2 rounded-full bg-green-400 animate-pulse" />
                  <span className="text-green-400 text-xs">Live session active</span>
                  {collabIsAdmin && (
                    <span className="ml-auto px-1.5 py-0.5 rounded bg-accent-blue/15 text-accent-blue text-[9px]">Admin</span>
                  )}
                </div>
                {collabIsAdmin && (
                  <div className="mb-2 grid grid-cols-3 gap-1.5 border-y border-border-light py-2">
                    <button
                      type="button"
                      onClick={() => sendCollabControl({ type: 'sharing-update', enabled: !sharingEnabled })}
                      className={`flex items-center justify-center gap-1 rounded-lg border px-2 py-1.5 text-[10px] cursor-pointer transition-colors ${sharingEnabled ? 'border-green-500/30 text-green-400 hover:bg-green-500/10' : 'border-border-light text-text-muted hover:bg-surface-hover'}`}
                    >
                      <i className={`bx ${sharingEnabled ? 'bx-broadcast' : 'bx-block'}`} aria-hidden="true"/>
                      {sharingEnabled ? 'Sharing on' : 'Sharing off'}
                    </button>
                    <button
                      type="button"
                      onClick={handleCopyInvite}
                      disabled={!inviteToken || !sharingEnabled}
                      className="flex items-center justify-center gap-1 rounded-lg border border-border-light px-2 py-1.5 text-[10px] text-text-secondary hover:bg-surface-hover cursor-pointer disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      <i className="bx bx-copy" aria-hidden="true" /> Copy invite
                    </button>
                    <button
                      type="button"
                      onClick={() => sendCollabControl({ type: 'rotate-invite' })}
                      className="flex items-center justify-center gap-1 rounded-lg border border-border-light px-2 py-1.5 text-[10px] text-text-secondary hover:bg-surface-hover cursor-pointer"
                      title="Invalidate the old invite immediately"
                    >
                      <i className="bx bx-refresh" aria-hidden="true" /> Rotate link
                    </button>
                    <label className="col-span-3 flex items-center justify-between gap-2 pt-1 text-[10px] text-text-muted">
                      New people join as
                      <select
                        value={defaultRole || 'editor'}
                        onChange={(event) => sendCollabControl({ type: 'sharing-update', defaultRole: event.target.value })}
                        className="rounded border border-border-light bg-surface px-1 py-0.5 text-[9px] text-text-secondary outline-none cursor-pointer"
                      >
                        <option value="editor">Editor</option>
                        <option value="viewer">Viewer</option>
                      </select>
                    </label>
                  </div>
                )}
                {collabUsers && collabUsers.length > 0 && (
                  <div className="mt-2 flex flex-col gap-1">
                    {collabUsers.map((user, i) => {
                      const isMe = (user.connectionId || user.userId) === collabConnectionId
                        || (!collabConnectionId && user.userId === myUserId)
                      const isUserAdmin = !!user.isAdmin
                      return (
                        <div
                          key={user.connectionId || user.userId || i}
                          className="flex items-center gap-2 px-2 py-1.5 rounded-lg bg-surface/80 border border-border-light"
                        >
                          <span
                            className="w-2.5 h-2.5 rounded-full shrink-0"
                            style={{ background: user.color || '#7667a8' }}
                          />
                          <span className="text-text-secondary text-[11px] flex-1 truncate">
                            {user.displayName || user.name || `User ${i + 1}`}
                            {isMe && <span className="text-text-dim ml-1">(you)</span>}
                          </span>
                          {isUserAdmin && (
                            <span className="text-[9px] text-accent-blue px-1 py-0.5 rounded bg-accent-blue/10">admin</span>
                          )}
                          {collabIsAdmin && !isMe && !isUserAdmin && (
                            <>
                              <select
                                value={user.role || 'editor'}
                                onChange={(event) => sendCollabControl({ type: 'access-update', connectionId: user.connectionId, userId: user.userId, role: event.target.value })}
                                className="rounded border border-border-light bg-surface px-1 py-0.5 text-[9px] text-text-secondary outline-none cursor-pointer"
                                aria-label={`Access for ${user.displayName || 'participant'}`}
                              >
                                <option value="editor">Editor</option>
                                <option value="viewer">Viewer</option>
                              </select>
                              <button
                                type="button"
                                onClick={() => sendCollabControl({ type: 'kick', connectionId: user.connectionId, userId: user.userId })}
                                className="text-red-400/60 hover:text-red-400 text-[10px] px-1.5 py-0.5 rounded hover:bg-red-500/10 transition-all duration-200 cursor-pointer"
                                title={`Remove ${user.displayName || 'user'} from session`}
                                aria-label={`Remove ${user.displayName || 'participant'} from session`}
                              >
                                <i className="bx bx-user-x text-sm" aria-hidden="true" />
                              </button>
                            </>
                          )}
                        </div>
                      )
                    })}
                  </div>
                )}
              </>
            ) : (
              <div className="flex items-center gap-2 py-1.5">
                <span aria-hidden="true" className="w-2 h-2 rounded-full bg-text-dim" />
                <span className="text-text-dim text-xs">No active session</span>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
