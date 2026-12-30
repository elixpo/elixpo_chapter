import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

import {
  MAX_DIMENSION,
  MIN_QUALITY,
  canvasToBlob,
  clampQuality,
  fitDimensions,
  nextQuality,
} from '../../src/utils/imageCompressor.js'

describe('fitDimensions', () => {
  it('keeps dimensions within limits unchanged', () => {
    expect(fitDimensions(800, 600)).toEqual({ width: 800, height: 600 })
    expect(fitDimensions(MAX_DIMENSION, MAX_DIMENSION)).toEqual({
      width: MAX_DIMENSION,
      height: MAX_DIMENSION,
    })
  })

  it('caps wide images to maxWidth while keeping aspect ratio', () => {
    expect(fitDimensions(3840, 2160)).toEqual({ width: 1920, height: 1080 })
  })

  it('caps tall images to the dimension limit while keeping aspect ratio', () => {
    expect(fitDimensions(1000, 8000)).toEqual({ width: 240, height: 1920 })
    expect(fitDimensions(1000, 8000, 1280)).toEqual({ width: 160, height: 1280 })
  })

  it('respects an explicit maxHeight distinct from maxWidth', () => {
    expect(fitDimensions(2000, 1500, 1280, 720)).toEqual({ width: 960, height: 720 })
  })

  it('never rounds non-empty dimensions down to zero', () => {
    expect(fitDimensions(1, 10000)).toEqual({ width: 1, height: 1920 })
    expect(fitDimensions(10000, 1)).toEqual({ width: 1920, height: 1 })
  })
})

describe('quality stepping', () => {
  it('reaches MIN_QUALITY in exact steps from 0.8 without dropping below 0.4', () => {
    const steps = []
    let q = clampQuality(0.8)
    steps.push(q)
    while (q > MIN_QUALITY) {
      q = nextQuality(q)
      steps.push(q)
    }
    expect(steps).toEqual([0.8, 0.7, 0.6, 0.5, 0.4])
    expect(nextQuality(MIN_QUALITY)).toBe(MIN_QUALITY)
  })

  it('stops at MIN_QUALITY from 0.5 and 0.85', () => {
    expect(nextQuality(0.5)).toBe(0.4)
    expect(nextQuality(0.45)).toBe(0.4)
    expect(clampQuality(0.2)).toBe(0.4)
    expect(clampQuality(1.5)).toBe(1)
  })
})

describe('canvasToBlob', () => {
  it('resolves when toBlob returns a blob', async () => {
    const fakeBlob = { size: 123 }
    const fakeCanvas = {
      toBlob: (cb) => cb(fakeBlob),
    }
    await expect(canvasToBlob(fakeCanvas, 'image/jpeg', 0.8)).resolves.toBe(fakeBlob)
  })

  it('rejects with a clear error when toBlob yields null', async () => {
    const fakeCanvas = {
      toBlob: (cb) => cb(null),
    }
    await expect(canvasToBlob(fakeCanvas, 'image/jpeg', 0.8)).rejects.toThrow(
      'Failed to encode image as image/jpeg',
    )
  })
})

function findFilesNamed(dir, pattern) {
  const matches = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name)
    if (entry.isDirectory()) {
      matches.push(...findFilesNamed(fullPath, pattern))
    } else if (pattern.test(entry.name)) {
      matches.push(fullPath)
    }
  }
  return matches
}

describe('single image compressor source of truth', () => {
  it('does not keep a duplicate imageCompressor module under src/', () => {
    const appSrcDir = fileURLToPath(new URL('../../../../src', import.meta.url))
    expect(findFilesNamed(appSrcDir, /^imageCompressor\./)).toEqual([])
  })
})
