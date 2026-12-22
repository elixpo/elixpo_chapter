import { describe, expect, it } from 'vitest'

import { parseTemplateCover } from '../../../../src/lib/templateCover.js'

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

describe('parseTemplateCover', () => {
  it('splits a raster data URL into content type and base64', () => {
    expect(parseTemplateCover(`data:image/png;base64,${PNG}`)).toEqual({ contentType: 'image/png', base64: PNG })
  })

  it('accepts jpeg, webp and gif covers', () => {
    for (const type of ['image/jpeg', 'image/jpg', 'image/webp', 'image/gif']) {
      expect(parseTemplateCover(`data:${type};base64,${PNG}`)).toEqual({ contentType: type, base64: PNG })
    }
  })

  it('normalizes the content type and strips embedded whitespace', () => {
    expect(parseTemplateCover(` data:IMAGE/PNG;base64,${PNG.slice(0, 8)}\n${PNG.slice(8)} `)).toEqual({
      contentType: 'image/png',
      base64: PNG,
    })
  })

  it('rejects SVG covers because they would execute script when served', () => {
    expect(parseTemplateCover('data:image/svg+xml;base64,PHN2Zy8+')).toBeNull()
  })

  it('rejects non-image data URLs and remote images', () => {
    expect(parseTemplateCover('data:text/html;base64,PHNjcmlwdD4=')).toBeNull()
    expect(parseTemplateCover('https://cdn.example.com/cover.png')).toBeNull()
  })

  it('rejects empty and non-string values', () => {
    for (const value of [null, undefined, '', 42, {}, 'data:image/png,not-base64']) {
      expect(parseTemplateCover(value)).toBeNull()
    }
  })
})
