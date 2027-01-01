const REMOTE_CURSOR_SELECTOR = '.remote-cursor'

function isRemoteCursorNode(node) {
  return Boolean(node?.closest?.(REMOTE_CURSOR_SELECTOR))
}

function isRemoteCursorRecord(record) {
  if (isRemoteCursorNode(record.target)) return true
  if (record.type !== 'childList') return false
  const nodes = [...record.addedNodes, ...record.removedNodes]
  return nodes.length > 0 && nodes.every(isRemoteCursorNode)
}

/**
 * True when every mutation comes from a collaborator's live cursor. Cursors
 * are drawn inside the canvas SVG but are not part of the scene, so moving
 * one must not count as an edit.
 */
export function isRemoteCursorOnly(records) {
  return records.length > 0 && records.every(isRemoteCursorRecord)
}
