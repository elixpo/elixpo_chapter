'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { normalizeWebEmbedUrl } from '../../../packages/lixsketch/src/core/WebEmbedPolicy.js'
import { showToast } from '@/utils/toast'
import useSketchStore, { TOOLS } from '@/store/useSketchStore'
import { getTabFocusTarget, restoreFocus } from '@/utils/dialogFocus'

export default function WebEmbedModal() {
  const [open, setOpen] = useState(false)
  const [url, setUrl] = useState('')
  const [error, setError] = useState('')
  const inputRef = useRef(null)
  const dialogRef = useRef(null)
  const openerRef = useRef(null)
  const openRef = useRef(false)
  openRef.current = open

  const close = useCallback(() => {
    openRef.current = false
    setOpen(false)
    setError('')
    useSketchStore.getState().setActiveTool(TOOLS.SELECT)
  }, [])

  useEffect(() => {
    const show = () => {
      if (openRef.current) return
      openRef.current = true
      const active = document.activeElement
      openerRef.current = active && active !== document.body && typeof active.focus === 'function' ? active : null
      setError('')
      setOpen(true)
    }
    window.__showWebEmbedModal = show
    window.addEventListener('lixsketch:open-web-embed', show)
    return () => { delete window.__showWebEmbedModal; window.removeEventListener('lixsketch:open-web-embed', show) }
  }, [])

  useEffect(() => {
    if (!open) return undefined
    if (inputRef.current && typeof inputRef.current.focus === 'function') {
      inputRef.current.focus()
    } else {
      dialogRef.current?.focus?.()
    }

    const onKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        close()
        return
      }
      if (event.key === 'Tab') {
        const target = getTabFocusTarget(dialogRef.current, document.activeElement, event.shiftKey)
        if (target && typeof target.focus === 'function') {
          event.preventDefault()
          target.focus()
        }
      }
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('keydown', onKeyDown, true)
      const previous = openerRef.current
      openerRef.current = null
      restoreFocus(previous)
    }
  }, [open, close])

  if (!open) return null
  let requestedHostname = ''
  try { requestedHostname = new URL(url).hostname } catch {}
  const whitelistRequestUrl = `https://github.com/elixpo/sketch.elixpo/issues/new?template=web-embed-whitelist.yml&title=${encodeURIComponent(`[Web embed whitelist] ${requestedHostname || 'New hostname'}`)}`
  const submit = (event) => {
    event.preventDefault()
    const normalized = normalizeWebEmbedUrl(url)
    if (!normalized) {
      const message = 'This site is not currently supported for web embeds.'
      setError(message); showToast(message, { tone: 'info', duration: 3500 }); return
    }
    window.__placeWebEmbed?.(normalized)
    openRef.current = false
    setOpen(false); setUrl(''); setError('')
    showToast('Web embed placed. Drag or resize its frame.')
  }

  return (
    <div className="fixed inset-0 z-[12000] flex items-center justify-center bg-black/55 p-4 backdrop-blur-sm" onPointerDown={(e) => { if (e.target === e.currentTarget) close() }}>
      <form
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby="web-embed-dialog-title"
        onSubmit={submit}
        className="w-full max-w-xl rounded-2xl border border-border-light bg-surface-card p-6 font-[lixFont] shadow-2xl outline-none"
      >
        <div className="mb-5 flex items-start justify-between gap-4">
          <div><h2 id="web-embed-dialog-title" className="text-lg text-text-primary">Embed a website</h2><p className="mt-1 text-xs text-text-muted">One secure embed is placed inside a movable, resizable frame.</p></div>
          <button type="button" className="cursor-pointer text-text-muted hover:text-text-primary" onClick={close} aria-label="Close">
            <i className="bx bx-x text-2xl" aria-hidden="true" />
          </button>
        </div>
        <label className="text-xs text-text-muted" htmlFor="web-embed-url">HTTPS URL</label>
        <input
          ref={inputRef}
          id="web-embed-url"
          value={url}
          onChange={(e) => { setUrl(e.target.value); setError('') }}
          placeholder="https://www.youtube.com/watch?v=..."
          aria-invalid={Boolean(error) || undefined}
          aria-describedby={error ? 'web-embed-error' : undefined}
          className="mt-2 w-full rounded-xl border border-border-light bg-surface px-4 py-3 text-sm text-text-primary outline-none focus:border-accent"
        />
        {error && (
          <div className="mt-3 flex items-center justify-between gap-3 rounded-xl border border-border-light bg-surface/60 px-3 py-2.5">
            <p id="web-embed-error" role="alert" className="text-xs text-text-muted"><i className="bx bx-info-circle mr-1" aria-hidden="true" />{error}</p>
            <a href={whitelistRequestUrl} target="_blank" rel="noreferrer" className="shrink-0 cursor-pointer rounded-lg border border-accent/50 px-3 py-1.5 text-xs text-accent hover:bg-accent/10">Request whitelist</a>
          </div>
        )}
        <button type="submit" className="mt-5 w-full cursor-pointer rounded-xl bg-accent px-4 py-3 text-sm text-white hover:brightness-110">Place on canvas</button>
      </form>
    </div>
  )
}
