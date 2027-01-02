import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'

const source = readFileSync(new URL('../../src/tools/imageTool.js', import.meta.url), 'utf8')
const body = source.slice(source.indexOf('function deleteCurrentImage()'), source.indexOf("document.addEventListener('keydown'", source.indexOf('function deleteCurrentImage()')))

// deleteCurrentImage is private to the tool module, so run its real source
// with stand-ins for the module's own variables.
function deleteImage(href) {
  const parent = { removeChild: vi.fn() }
  const element = { getAttribute: (name) => (name === 'href' ? href : null), getAttributeNS: () => null, __fileSize: 100 }
  const shape = { shapeName: 'image', element, group: { parentNode: parent } }
  const shapes = [shape]
  const fetch = vi.fn(async () => ({ ok: true }))
  const pushDeleteAction = vi.fn()
  new Function('selectedImage', 'shapes', 'fetch', 'pushDeleteAction', 'window', 'cleanupAttachments', 'removeSelectionOutline',
    `${body}\ndeleteCurrentImage()`)(element, shapes, fetch, pushDeleteAction, { __WORKER_URL: 'https://worker.test', __roomImageBytesUsed: 100 }, () => {}, () => {})
  return { shape, shapes, fetch, pushDeleteAction }
}

describe('deleting an image (#449)', () => {
  it('removes the shape undoably but keeps the uploaded file', () => {
    const { shape, shapes, fetch, pushDeleteAction } = deleteImage('https://res.cloudinary.com/elixpo/image/upload/v1/lixsketch/session/img_1.png')
    expect(shapes).toEqual([])
    expect(pushDeleteAction).toHaveBeenCalledWith(shape, { shapeIndex: 0 })
    expect(fetch).not.toHaveBeenCalled()
  })
})
