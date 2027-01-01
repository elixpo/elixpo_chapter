'use client'

import { useEffect } from 'react'
import useSketchStore from '@/store/useSketchStore'

const EDIT_KEYS = new Set(['delete', 'backspace', 'enter', 'arrowup', 'arrowdown', 'arrowleft', 'arrowright'])
// Select all is included because it opens the multi-selection edit bar.
const EDIT_CTRL_KEYS = new Set(['a', 'v', 'x', 'd', 'z', 'y', 'g', '[', ']', '{', '}'])

function isTyping(target) {
  const tag = (target?.tagName || '').toLowerCase()
  return tag === 'input' || tag === 'textarea' || tag === 'select' || !!target?.isContentEditable
}

/** True for a canvas shortcut that would change the drawing. */
export function isEditingShortcut(e) {
  if (isTyping(e.target)) return false
  const key = (e.key || '').toLowerCase()
  if (e.ctrlKey || e.metaKey) return EDIT_CTRL_KEYS.has(key)
  if (!EDIT_KEYS.has(key)) return false
  // Enter and arrows still belong to focused buttons, menus and dialogs.
  return !e.target?.closest?.('button, a, [role="menu"], [role="menuitem"], [role="tablist"], [role="dialog"]')
}

/**
 * Keeps the canvas read-only in View mode. The engine and its tools each
 * listen for keys on their own, so this stops editing keys before any of
 * them run.
 */
export default function useViewModeGuard() {
  useEffect(() => {
    const block = (e) => {
      e.preventDefault()
      e.stopImmediatePropagation()
    }
    const onKeyDown = (e) => {
      if (useSketchStore.getState().viewMode && isEditingShortcut(e)) block(e)
    }
    const onPaste = (e) => {
      if (useSketchStore.getState().viewMode && !isTyping(e.target)) block(e)
    }
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('paste', onPaste, true)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('paste', onPaste, true)
    }
  }, [])
}
