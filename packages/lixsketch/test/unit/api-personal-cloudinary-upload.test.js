import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  db: null,
  deleteFromPersonalCloudinary: vi.fn(),
  uploadToPersonalCloudinary: vi.fn(),
  uploadedPublicId: null,
}))

vi.mock('@/lib/cloudflare', () => ({
  getCloudflareBindings: () => ({ DB: mocks.db }),
}))

vi.mock('@/lib/serverAuth', () => ({
  getAuthenticatedUser: async () => ({ id: 'user-1' }),
}))

vi.mock('@/lib/cloudinaryConnections', () => ({
  getCloudinaryConnection: async () => ({
    cloudName: 'user-cloud',
    oauthToken: 'test-token',
  }),
}))

vi.mock('@/lib/personalCloudinary', () => ({
  deleteFromPersonalCloudinary: mocks.deleteFromPersonalCloudinary,
  uploadToPersonalCloudinary: mocks.uploadToPersonalCloudinary,
}))

import { POST } from '../../../../src/app/api/images/personal-upload/route.js'

function createDb({ run, first = async () => null }) {
  const db = {
    prepare(sql) {
      return {
        bind() {
          if (sql.includes('SELECT public_id')) return { first }
          return { run }
        },
      }
    },
    withSession() {
      return db
    },
  }
  return db
}

async function postUpload() {
  const form = new FormData()
  form.append('file', new File(['fixture'], 'image.png', { type: 'image/png' }))
  form.append('sessionId', 'session-1')
  return POST(new Request('https://app.test/api/images/personal-upload', {
    method: 'POST',
    body: form,
  }))
}

describe('personal Cloudinary upload route', () => {
  beforeEach(() => {
    mocks.deleteFromPersonalCloudinary.mockReset()
    mocks.uploadToPersonalCloudinary.mockReset()
    mocks.uploadedPublicId = null
    mocks.uploadToPersonalCloudinary.mockImplementation(async (_file, { publicId }) => {
      mocks.uploadedPublicId = publicId
      return {
        public_id: publicId,
        bytes: 7,
        secure_url: `https://res.cloudinary.test/${publicId}`,
      }
    })
  })

  it('keeps the Cloudinary file when its D1 record is saved', async () => {
    mocks.db = createDb({ run: async () => ({ success: true }) })

    const response = await postUpload()

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ publicId: mocks.uploadedPublicId })
    expect(mocks.deleteFromPersonalCloudinary).not.toHaveBeenCalled()
  })

  it('deletes the uploaded file when D1 confirms the record was not persisted', async () => {
    mocks.db = createDb({
      run: async () => {
        throw new Error('D1 unavailable')
      },
    })

    const response = await postUpload()

    expect(response.status).toBe(502)
    expect(await response.json()).toEqual({ error: 'D1 unavailable' })
    expect(mocks.deleteFromPersonalCloudinary).toHaveBeenCalledWith(mocks.uploadedPublicId, {
      cloudName: 'user-cloud',
      oauthToken: 'test-token',
    })
  })

  it('treats a failed D1 result as a persistence failure', async () => {
    mocks.db = createDb({ run: async () => ({ success: false }) })

    const response = await postUpload()

    expect(response.status).toBe(502)
    expect(mocks.deleteFromPersonalCloudinary).toHaveBeenCalledWith(mocks.uploadedPublicId, {
      cloudName: 'user-cloud',
      oauthToken: 'test-token',
    })
  })

  it('does not delete the file when D1 committed but the write response failed', async () => {
    mocks.db = createDb({
      run: async () => {
        throw new Error('D1 response lost')
      },
      first: async () => ({ public_id: mocks.uploadedPublicId }),
    })

    const response = await postUpload()

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ publicId: mocks.uploadedPublicId })
    expect(mocks.deleteFromPersonalCloudinary).not.toHaveBeenCalled()
  })

  it('preserves the D1 error when compensating deletion fails', async () => {
    const logError = vi.spyOn(console, 'error').mockImplementation(() => {})
    mocks.db = createDb({
      run: async () => {
        throw new Error('D1 unavailable')
      },
    })
    mocks.deleteFromPersonalCloudinary.mockRejectedValue(new Error('Cloudinary unavailable'))

    const response = await postUpload()

    expect(response.status).toBe(502)
    expect(await response.json()).toEqual({ error: 'D1 unavailable' })
    expect(logError).toHaveBeenCalledWith(
      '[personal-cloudinary/upload] Cleanup failed for',
      'user-cloud',
      mocks.uploadedPublicId,
      ':',
      'Cloudinary unavailable',
    )
  })

  it('does not attempt cleanup when the Cloudinary upload fails', async () => {
    const run = vi.fn()
    mocks.db = createDb({ run })
    mocks.uploadToPersonalCloudinary.mockRejectedValue(new Error('Cloudinary upload failed'))

    const response = await postUpload()

    expect(response.status).toBe(502)
    expect(run).not.toHaveBeenCalled()
    expect(mocks.deleteFromPersonalCloudinary).not.toHaveBeenCalled()
  })

  it('rejects upload responses without a usable public ID', async () => {
    const logError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const run = vi.fn()
    mocks.db = createDb({ run })
    mocks.uploadToPersonalCloudinary.mockResolvedValue({
      secure_url: 'https://res.cloudinary.test/img_123',
    })

    const response = await postUpload()

    expect(response.status).toBe(502)
    expect(run).not.toHaveBeenCalled()
    expect(mocks.deleteFromPersonalCloudinary).not.toHaveBeenCalled()
    expect(logError).toHaveBeenCalledWith(
      '[personal-cloudinary/upload] Invalid upload response for',
      'user-cloud',
      expect.stringMatching(/^img_/),
    )
  })

  it('does not trust an upload response with an unrelated public ID', async () => {
    const logError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const run = vi.fn()
    mocks.db = createDb({ run })
    mocks.uploadToPersonalCloudinary.mockResolvedValue({
      public_id: 'unrelated_asset',
      secure_url: 'https://res.cloudinary.test/unrelated_asset',
    })

    const response = await postUpload()

    expect(response.status).toBe(502)
    expect(run).not.toHaveBeenCalled()
    expect(mocks.deleteFromPersonalCloudinary).not.toHaveBeenCalled()
    expect(logError).toHaveBeenCalledWith(
      '[personal-cloudinary/upload] Invalid upload response for',
      'user-cloud',
      expect.stringMatching(/^img_/),
    )
  })

  it('cleans up an uploaded file when the returned URL is malformed', async () => {
    const run = vi.fn()
    mocks.db = createDb({ run })
    mocks.uploadToPersonalCloudinary.mockImplementation(async (_file, { publicId }) => {
      mocks.uploadedPublicId = publicId
      return { public_id: publicId, secure_url: {} }
    })

    const response = await postUpload()

    expect(response.status).toBe(502)
    expect(run).not.toHaveBeenCalled()
    expect(mocks.deleteFromPersonalCloudinary).toHaveBeenCalledWith(mocks.uploadedPublicId, {
      cloudName: 'user-cloud',
      oauthToken: 'test-token',
    })
  })

  it('does not delete the file when D1 cannot verify whether the record persisted', async () => {
    const logError = vi.spyOn(console, 'error').mockImplementation(() => {})
    mocks.db = createDb({
      run: async () => {
        throw new Error('D1 response lost')
      },
      first: async () => {
        throw new Error('D1 unavailable')
      },
    })

    const response = await postUpload()

    expect(response.status).toBe(502)
    expect(await response.json()).toEqual({ error: 'D1 response lost' })
    expect(mocks.deleteFromPersonalCloudinary).not.toHaveBeenCalled()
    expect(logError).toHaveBeenCalledWith(
      '[personal-cloudinary/upload] Persistence status unknown for',
      'user-cloud',
      mocks.uploadedPublicId,
      ':',
      'D1 unavailable',
    )
  })
})
