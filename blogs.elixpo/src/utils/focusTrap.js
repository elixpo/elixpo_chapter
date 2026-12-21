export const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

// Where Tab should move focus inside a dialog, or null to let the browser
// move it. `focusables` is the dialog's tabbable elements in DOM order and
// `active` is the element focused now (possibly outside the dialog, or the
// dialog itself). Focus wraps from the last element to the first and back.
export function nextTrappedFocus(focusables, active, shiftKey) {
  if (!focusables.length) return null;
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  const index = focusables.indexOf(active);
  if (index === -1) return shiftKey ? last : first;
  if (shiftKey && index === 0) return last;
  if (!shiftKey && index === focusables.length - 1) return first;
  return null;
}

// Keydown handler body for Tab inside `container`.
export function trapTabKey(event, container) {
  if (event.key !== 'Tab' || !container) return;
  const focusables = Array.from(container.querySelectorAll(FOCUSABLE_SELECTOR));
  const target = nextTrappedFocus(focusables, document.activeElement, event.shiftKey);
  if (!focusables.length) {
    event.preventDefault();
    container.focus();
  } else if (target) {
    event.preventDefault();
    target.focus();
  }
}
