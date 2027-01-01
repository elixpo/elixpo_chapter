/**
 * Classify a keydown event for the Image Source Picker.
 * Returns 'close', 'tab', 'generate', 'upload', 'space', or null when the
 * picker must leave the event untouched (e.g. Ctrl/Cmd/Alt shortcuts).
 */
export function getImagePickerKeyAction(event) {
  if (!event || event.isComposing || event.defaultPrevented) return null
  if (event.ctrlKey || event.metaKey || event.altKey) return null

  if (event.key === 'Escape') return 'close'
  if (event.key === 'Tab') return 'tab'
  if (event.key === 'g' || event.key === 'G') return 'generate'
  if (event.key === 'u' || event.key === 'U') return 'upload'
  if (event.key === ' ' || event.code === 'Space') return 'space'
  return null
}
