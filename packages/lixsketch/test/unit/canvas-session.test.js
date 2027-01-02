import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  LAST_CANVAS_ID_STORAGE_KEY,
  clearRememberedCanvasId,
  createCanvasSessionId,
  getRememberedCanvasId,
  hasLocalSavedWorkspace,
  hasStoredCanvasKey,
  isCanvasSessionId,
  rememberCanvasId,
} from '../../../../src/utils/canvasSession.js'

function createMemoryStorage() {
  const store = new Map()
  return {
    store,
    getItem: vi.fn((key) => (store.has(key) ? store.get(key) : null)),
    setItem: vi.fn((key, value) => {
      store.set(key, String(value))
    }),
    removeItem: vi.fn((key) => {
      store.delete(key)
    }),
  }
}

function createThrowingStorage() {
  const err = new Error('Storage unavailable')
  return {
    getItem: vi.fn(() => { throw err }),
    setItem: vi.fn(() => { throw err }),
    removeItem: vi.fn(() => { throw err }),
  }
}

describe('canvasSession helpers', () => {
  let storage

  beforeEach(() => {
    storage = createMemoryStorage()
    vi.stubGlobal('window', {})
    vi.stubGlobal('localStorage', storage)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  describe('createCanvasSessionId & isCanvasSessionId', () => {
    it('creates an ID accepted by isCanvasSessionId', () => {
      const id = createCanvasSessionId()
      expect(typeof id).toBe('string')
      expect(isCanvasSessionId(id)).toBe(true)
    })

    it('accepts valid canvas session IDs', () => {
      expect(isCanvasSessionId('lx-abc-123')).toBe(true)
      expect(isCanvasSessionId('lx-abc-123-xyz')).toBe(true)
      expect(isCanvasSessionId('LX-ABC-123')).toBe(true)
      expect(isCanvasSessionId(`lx-${'a'.repeat(120)}-1234`)).toBe(true)
    })

    it('rejects non-strings, malformed IDs, and IDs longer than 128 characters', () => {
      expect(isCanvasSessionId(null)).toBe(false)
      expect(isCanvasSessionId(undefined)).toBe(false)
      expect(isCanvasSessionId(123)).toBe(false)
      expect(isCanvasSessionId({})).toBe(false)
      expect(isCanvasSessionId('')).toBe(false)
      expect(isCanvasSessionId('lx-abc')).toBe(false)
      expect(isCanvasSessionId('lx-abc-')).toBe(false)
      expect(isCanvasSessionId('abc-123-456')).toBe(false)
      expect(isCanvasSessionId('lx-abc 123')).toBe(false)
      expect(isCanvasSessionId('lx-abc/123')).toBe(false)
      expect(isCanvasSessionId('lx-abc_123')).toBe(false)
      expect(isCanvasSessionId(`lx-${'a'.repeat(121)}-1234`)).toBe(false)
    })
  })

  describe('rememberCanvasId / getRememberedCanvasId / clearRememberedCanvasId', () => {
    it('stores and retrieves valid canvas IDs', () => {
      expect(rememberCanvasId('lx-abc-123')).toBe(true)
      expect(storage.store.get(LAST_CANVAS_ID_STORAGE_KEY)).toBe('lx-abc-123')
      expect(getRememberedCanvasId()).toBe('lx-abc-123')
    })

    it('refuses to store invalid IDs and returns false without overwriting', () => {
      rememberCanvasId('lx-valid-1')
      expect(rememberCanvasId('lx-bad')).toBe(false)
      expect(rememberCanvasId('lx-bad/id')).toBe(false)
      expect(rememberCanvasId(null)).toBe(false)
      expect(storage.store.get(LAST_CANVAS_ID_STORAGE_KEY)).toBe('lx-valid-1')
    })

    it('returns null when nothing or an invalid value is stored', () => {
      expect(getRememberedCanvasId()).toBe(null)
      storage.store.set(LAST_CANVAS_ID_STORAGE_KEY, 'lx-onlyone')
      expect(getRememberedCanvasId()).toBe(null)
      storage.store.set(LAST_CANVAS_ID_STORAGE_KEY, 'not valid/id')
      expect(getRememberedCanvasId()).toBe(null)
    })

    it('clears the stored ID only when it matches or when no ID is given', () => {
      storage.store.set(LAST_CANVAS_ID_STORAGE_KEY, 'lx-keep-123')
      clearRememberedCanvasId('lx-other-456')
      expect(storage.store.get(LAST_CANVAS_ID_STORAGE_KEY)).toBe('lx-keep-123')

      clearRememberedCanvasId('lx-keep-123')
      expect(storage.store.has(LAST_CANVAS_ID_STORAGE_KEY)).toBe(false)

      storage.store.set(LAST_CANVAS_ID_STORAGE_KEY, 'lx-clear-789')
      clearRememberedCanvasId()
      expect(storage.store.has(LAST_CANVAS_ID_STORAGE_KEY)).toBe(false)
    })
  })

  describe('hasLocalSavedWorkspace & hasStoredCanvasKey', () => {
    it('detects canvas autosave and doc autosave keys', () => {
      const id = 'lx-save-123'
      expect(hasLocalSavedWorkspace(id)).toBe(false)

      storage.store.set(`lixsketch-autosave-${id}`, '{"shapes":[]}')
      expect(hasLocalSavedWorkspace(id)).toBe(true)

      storage.store.delete(`lixsketch-autosave-${id}`)
      storage.store.set(`lixsketch-doc-autosave-${id}`, '{"doc":[]}')
      expect(hasLocalSavedWorkspace(id)).toBe(true)

      storage.store.set(`lixsketch-autosave-${id}`, '{"shapes":[]}')
      expect(hasLocalSavedWorkspace(id)).toBe(true)
    })

    it('detects stored encryption key', () => {
      const id = 'lx-key-123'
      expect(hasStoredCanvasKey(id)).toBe(false)

      storage.store.set(`lixsketch-enc-key-${id}`, 'secret-key')
      expect(hasStoredCanvasKey(id)).toBe(true)
    })

    it('returns false for invalid IDs without reading localStorage', () => {
      expect(hasLocalSavedWorkspace('lx-bad')).toBe(false)
      expect(hasStoredCanvasKey('lx-bad/id')).toBe(false)
      expect(storage.getItem).not.toHaveBeenCalled()
    })
  })

  describe('when localStorage throws', () => {
    it('returns false/null and never throws', () => {
      vi.stubGlobal('localStorage', createThrowingStorage())

      expect(rememberCanvasId('lx-abc-123')).toBe(false)
      expect(getRememberedCanvasId()).toBe(null)
      expect(() => clearRememberedCanvasId('lx-abc-123')).not.toThrow()
      expect(() => clearRememberedCanvasId()).not.toThrow()
      expect(hasLocalSavedWorkspace('lx-abc-123')).toBe(false)
      expect(hasStoredCanvasKey('lx-abc-123')).toBe(false)
    })
  })

  describe('when window is undefined', () => {
    it('returns false/null and never throws', () => {
      vi.stubGlobal('window', undefined)

      expect(rememberCanvasId('lx-abc-123')).toBe(false)
      expect(getRememberedCanvasId()).toBe(null)
      expect(() => clearRememberedCanvasId('lx-abc-123')).not.toThrow()
      expect(() => clearRememberedCanvasId()).not.toThrow()
      expect(hasLocalSavedWorkspace('lx-abc-123')).toBe(false)
      expect(hasStoredCanvasKey('lx-abc-123')).toBe(false)
    })
  })
})
