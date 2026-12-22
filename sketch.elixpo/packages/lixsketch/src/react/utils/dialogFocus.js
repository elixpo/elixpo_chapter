// Focus-management helpers for modal dialogs. Kept dependency-free so the
// app and package copies share the same behaviour and the logic can be
// exercised by the node unit tests with lightweight element stubs.

export const FOCUSABLE_SELECTOR = [
  'a[href]',
  'area[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  'iframe',
  'object',
  'embed',
  '[contenteditable="true"]',
  '[tabindex]:not([tabindex="-1"])',
].join(', ')

export function getFocusableElements(container) {
  if (!container || typeof container.querySelectorAll !== 'function') return []
  return Array.from(container.querySelectorAll(FOCUSABLE_SELECTOR)).filter(
    (element) =>
      element.getAttribute?.('aria-hidden') !== 'true' &&
      element.getAttribute?.('aria-disabled') !== 'true' &&
      !element.hasAttribute?.('hidden') &&
      !element.hasAttribute?.('disabled')
  )
}

// Element that Tab / Shift+Tab should move focus to inside `container`, or
// null when the browser's default tab order already stays within the dialog.
export function getTabFocusTarget(container, activeElement, shiftKey) {
  const focusables = getFocusableElements(container)
  if (focusables.length === 0) return container || null
  const first = focusables[0]
  const last = focusables[focusables.length - 1]
  const index = focusables.indexOf(activeElement)
  if (index === -1) return shiftKey ? last : first
  if (shiftKey) return index === 0 ? last : null
  return index === focusables.length - 1 ? first : null
}

// Fallback targets when the opener unmounted while the dialog was open, e.g.
// it was triggered from a menu item or command palette entry that closed on
// click.
export const FOCUS_FALLBACK_SELECTORS = ['#freehand-canvas', 'main', '[role="main"]']

export function resolveFocusFallback(doc) {
  if (!doc || typeof doc.querySelector !== 'function') return null
  for (const selector of FOCUS_FALLBACK_SELECTORS) {
    const candidate = doc.querySelector(selector)
    if (candidate && typeof candidate.focus === 'function') return candidate
  }
  return null
}

export function restoreFocus(previous, doc = typeof document !== 'undefined' ? document : null) {
  if (previous && previous.isConnected !== false && typeof previous.focus === 'function') {
    previous.focus()
    return previous
  }
  const fallback = resolveFocusFallback(doc)
  fallback?.focus?.()
  return fallback
}
