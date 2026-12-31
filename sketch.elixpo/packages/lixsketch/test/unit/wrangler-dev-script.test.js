import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { buildWranglerDevArgs, buildWranglerDevEnv } from '../../../../scripts/wrangler-dev.mjs'

const rootPackage = JSON.parse(readFileSync(new URL('../../../../package.json', import.meta.url), 'utf8'))

describe('wrangler dev wrapper (#263)', () => {
  it('keeps dotenv loading disabled for the spawned Wrangler process', () => {
    expect(buildWranglerDevEnv({ PATH: '/usr/bin' })).toEqual({
      PATH: '/usr/bin',
      CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: 'false',
    })
  })

  it('passes the flags that follow `wrangler dev` through unchanged', () => {
    expect(buildWranglerDevArgs(['--config', 'wrangler.dev.toml', '--port', '8787'])).toEqual([
      'dev',
      '--config',
      'wrangler.dev.toml',
      '--port',
      '8787',
    ])
  })

  it('runs dev:rooms and worker:dev through the Node wrapper instead of POSIX env syntax', () => {
    for (const name of ['dev:rooms', 'worker:dev']) {
      const command = rootPackage.scripts[name]
      expect(command).toMatch(/^node scripts\/wrangler-dev\.mjs /)
      expect(command).not.toMatch(/^[A-Z_]+=/)
      expect(command).toContain('--config wrangler.dev.toml')
    }
  })
})
