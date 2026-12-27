import { describe, expect, it } from 'vitest'
import {
  isAllowedWebEmbedUrl,
  normalizeWebEmbedUrl,
} from '../../src/core/WebEmbedPolicy.js'

function expectRejected(url) {
  expect(normalizeWebEmbedUrl(url)).toBeNull()
  expect(isAllowedWebEmbedUrl(url)).toBe(false)
}

function expectNormalized(url, expected) {
  expect(normalizeWebEmbedUrl(url)).toBe(expected)
  expect(isAllowedWebEmbedUrl(url)).toBe(true)
}

describe('web embed URLs that are not HTTPS', () => {
  it.each([
    'http://www.youtube.com/watch?v=dQw4w9WgXcQ',
    'http://sketch.elixpo.com/',
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
  ])('rejects %s', (url) => {
    expectRejected(url)
  })

  it.each(['', '   ', 'not a url', 'github.com/elixpo', '//github.com/elixpo', null, undefined])(
    'rejects unparsable input %j',
    (url) => {
      expectRejected(url)
    },
  )
})

describe('web embed host allowlist', () => {
  it.each([
    'https://youtube.com.example.org/watch?v=dQw4w9WgXcQ',
    'https://notyoutube.com/watch?v=dQw4w9WgXcQ',
    'https://elixpo.com.example.org/',
    'https://notelixpo.com/',
    'https://github.com@example.org/',
    'https://example.org/?next=https://github.com/',
  ])('rejects the look-alike or unlisted address %s', (url) => {
    expectRejected(url)
  })

  it.each([
    'https://elixpo.com/',
    'https://sketch.elixpo.com/',
    'https://codepen.io/elixpo/pen/abc',
    'https://codesandbox.io/s/abc',
    'https://stackblitz.com/edit/abc',
    'https://www.figma.com/file/abc',
    'https://docs.google.com/document/d/abc',
    'https://github.com/elixpo/sketch.elixpo',
    'https://gist.github.com/elixpo/abc',
  ])('accepts %s unchanged', (url) => {
    expectNormalized(url, url)
  })

  it('ignores surrounding spaces and upper-case host names', () => {
    expectNormalized('  https://GitHub.COM/elixpo  ', 'https://github.com/elixpo')
  })
})

describe('YouTube links', () => {
  const player = 'https://www.youtube.com/embed/dQw4w9WgXcQ'

  it.each([
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    'https://youtube.com/watch?v=dQw4w9WgXcQ&t=30s',
    'https://m.youtube.com/watch?v=dQw4w9WgXcQ',
    'https://www.youtube.com/embed/dQw4w9WgXcQ',
    'https://youtu.be/dQw4w9WgXcQ',
    'https://youtu.be/dQw4w9WgXcQ?t=30',
  ])('rewrites %s to the player URL', (url) => {
    expectNormalized(url, player)
  })

  it('leaves a YouTube page without a video id as given', () => {
    const url = 'https://www.youtube.com/@elixpo'
    expectNormalized(url, url)
  })
})

describe('Vimeo links', () => {
  it.each(['https://vimeo.com/76979871', 'https://www.vimeo.com/76979871'])(
    'rewrites %s to the player URL',
    (url) => {
      expectNormalized(url, 'https://player.vimeo.com/video/76979871')
    },
  )

  it.each([
    'https://vimeo.com/channels/staffpicks',
    'https://player.vimeo.com/video/76979871',
  ])('leaves %s as given', (url) => {
    expectNormalized(url, url)
  })
})

// These record what the policy does today, not necessarily what it should do.
describe('current handling of credentials and ports', () => {
  it.each([
    'https://user:pass@github.com/x',
    'https://github.com:8443/x',
  ])('accepts %s unchanged', (url) => {
    expectNormalized(url, url)
  })

  it('drops the default HTTPS port', () => {
    expectNormalized('https://github.com:443/x', 'https://github.com/x')
  })

  it('drops credentials and port when a video link is rewritten', () => {
    expectNormalized(
      'https://user:pass@youtube.com:8443/watch?v=dQw4w9WgXcQ',
      'https://www.youtube.com/embed/dQw4w9WgXcQ',
    )
  })
})
