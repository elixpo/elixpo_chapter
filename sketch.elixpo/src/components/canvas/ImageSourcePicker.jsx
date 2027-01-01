"use client"

import { useEffect, useCallback, useRef } from 'react'
import useUIStore, { hasBlockingModalOpen, hasBlockingStoreModal } from '@/store/useUIStore'
import useSketchStore from '@/store/useSketchStore'
import { restoreFocus } from '@/utils/dialogFocus'
import { getImagePickerKeyAction } from '@elixpo/lixsketch/src/react/components/canvas/imageSourcePickerKey.js'

export default function ImageSourcePicker() {
  const ref = useRef(null)
  const itemRefs = useRef([])
  const blockingModalOpen = useUIStore(hasBlockingStoreModal)
  const toggleImageGenerateModal = useUIStore((s) => s.toggleImageGenerateModal)
  const activeTool = useSketchStore((s) => s.activeTool)
  const setActiveTool = useSketchStore((s) => s.setActiveTool)

  // Derive visibility directly from Zustand — never show while a blocking modal is open
  const visible = activeTool === 'image' && !blockingModalOpen

  const handleGenerateAI = useCallback(() => {
    setActiveTool('select')
    toggleImageGenerateModal()
  }, [setActiveTool, toggleImageGenerateModal])

  const handleUpload = useCallback(() => {
    setActiveTool('select')
    if (window.openImageFilePicker) {
      window.openImageFilePicker()
    }
  }, [setActiveTool])

  // Keep the global bridge for engine calls
  useEffect(() => {
    window.__showImageSourcePicker = () => {
      // The picker now shows automatically via Zustand activeTool,
      // but keep this bridge so the engine call doesn't error
    }
    return () => {
      delete window.__showImageSourcePicker
    }
  }, [])

  // Close on outside click & keybinds
  useEffect(() => {
    if (!visible) return

    const handleClick = (e) => {
      if (e.target?.closest?.('[data-image-picker-trigger]')) return
      if (ref.current && !ref.current.contains(e.target)) {
        setActiveTool('select')
      }
    }

    const handleKeyDown = (e) => {
      if (hasBlockingModalOpen(useUIStore.getState())) return
      const tag = e.target?.tagName?.toLowerCase()
      if (tag === 'input' || tag === 'textarea' || e.target?.isContentEditable) return
      if (e.target?.closest?.('[role="dialog"], [role="alertdialog"], [aria-modal="true"]')) return

      const action = getImagePickerKeyAction(e)
      if (!action) return

      if (action === 'space') {
        if (ref.current?.contains(e.target)) {
          e.stopPropagation()
        }
        return
      }

      if (action === 'tab') {
        const imageBtn = document.querySelector('button[title="Image (9)"]')
        if (imageBtn && imageBtn.isConnected !== false && typeof imageBtn.focus === 'function') {
          imageBtn.focus()
        }
        setActiveTool('select')
        return
      }

      if (action === 'close') {
        e.preventDefault()
        e.stopPropagation()
        setActiveTool('select')
        requestAnimationFrame(() => {
          restoreFocus(document.querySelector('button[title="Image (9)"]'))
        })
        return
      }

      if (action === 'generate') {
        e.preventDefault()
        e.stopPropagation()
        handleGenerateAI()
        return
      }

      if (action === 'upload') {
        e.preventDefault()
        e.stopPropagation()
        handleUpload()
      }
    }

    document.addEventListener('keydown', handleKeyDown, true)

    // Delay outside-click registration to avoid catching the click that opened it
    const timer = setTimeout(() => {
      document.addEventListener('mousedown', handleClick)
    }, 100)
    return () => {
      clearTimeout(timer)
      document.removeEventListener('mousedown', handleClick)
      document.removeEventListener('keydown', handleKeyDown, true)
    }
  }, [visible, setActiveTool, handleGenerateAI, handleUpload])

  // Move keyboard focus to the first option when the picker opens
  useEffect(() => {
    if (!visible) return
    const frame = requestAnimationFrame(() => {
      itemRefs.current[0]?.focus()
    })
    return () => cancelAnimationFrame(frame)
  }, [visible])

  const handleMenuKeyDown = (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
    const items = itemRefs.current.filter(Boolean)
    if (items.length === 0) return
    const currentIndex = items.indexOf(document.activeElement)
    const nextIndex = e.key === 'ArrowDown'
      ? (currentIndex + 1) % items.length
      : (currentIndex <= 0 ? items.length - 1 : currentIndex - 1)
    e.preventDefault()
    e.stopPropagation()
    items[nextIndex]?.focus()
  }

  if (!visible) return null

  // Compute position on each render when visible
  let posX = 65
  let posY = typeof window !== 'undefined' ? window.innerHeight / 2 - 50 : 300
  if (typeof document !== 'undefined') {
    const imageBtn = document.querySelector('button[title="Image (9)"]')
    if (imageBtn) {
      const rect = imageBtn.getBoundingClientRect()
      posX = rect.right + 10
      posY = rect.top - 10
    }
  }

  return (
    <div
      ref={ref}
      className="fixed z-[1100] font-[lixFont]"
      style={{ left: posX, top: posY }}
    >
      <div
        id="image-source-picker-menu"
        role="menu"
        aria-label="Image source"
        onKeyDown={handleMenuKeyDown}
        className="bg-surface-card border border-border-light rounded-xl p-1.5 shadow-2xl shadow-black/40 flex flex-col gap-1 min-w-[200px]"
      >
        <button
          ref={(el) => { itemRefs.current[0] = el }}
          type="button"
          role="menuitem"
          onClick={handleGenerateAI}
          title="Generate an image with your Pollinations account"
          className="flex cursor-pointer items-center gap-3 px-3 py-2.5 rounded-lg text-text-muted hover:text-text-primary hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent transition-all group"
        >
          <div className="w-8 h-8 rounded-lg bg-accent-blue/10 flex items-center justify-center">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="text-accent-blue/60" aria-hidden="true">
              <path d="M12 3l1.5 4.5L18 9l-4.5 1.5L12 15l-1.5-4.5L6 9l4.5-1.5L12 3z" />
              <path d="M18 14l1 3 3 1-3 1-1 3-1-3-3-1 3-1 1-3z" />
            </svg>
          </div>
          <div className="flex-1 text-left">
            <div className="text-sm font-medium">Generate with AI</div>
            <div className="text-[10px] text-text-dim">Flux or Klein · personal Pollen</div>
          </div>
          <kbd className="text-[10px] text-text-dim bg-surface-dark px-1.5 py-0.5 rounded">G</kbd>
        </button>

        <div className="h-px bg-white/[0.06] mx-2" />

        <button
          ref={(el) => { itemRefs.current[1] = el }}
          type="button"
          role="menuitem"
          onClick={handleUpload}
          className="flex cursor-pointer items-center gap-3 px-3 py-2.5 rounded-lg text-text-muted hover:text-text-primary hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent transition-all group"
        >
          <div className="w-8 h-8 rounded-lg bg-surface-hover flex items-center justify-center group-hover:bg-surface-active transition-all">
            <i className="bx bx-upload text-lg" aria-hidden="true" />
          </div>
          <div className="flex-1 text-left">
            <div className="text-sm font-medium">Upload from device</div>
            <div className="text-[10px] text-text-dim">PNG, JPG, SVG, WebP</div>
          </div>
          <kbd className="text-[10px] text-text-dim bg-surface-dark px-1.5 py-0.5 rounded">U</kbd>
        </button>
      </div>
    </div>
  )
}
