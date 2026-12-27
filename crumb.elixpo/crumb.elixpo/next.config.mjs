import { initOpenNextCloudflareForDev } from '@opennextjs/cloudflare'
import nextEnv from '@next/env'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const { loadEnvConfig } = nextEnv
loadEnvConfig(fileURLToPath(new URL('..', import.meta.url)), process.env.NODE_ENV !== 'production', console, true)

initOpenNextCloudflareForDev()

/** The workspace version from `[workspace.package]` in ../Cargo.toml, the one place a release bumps. */
function workspaceVersion() {
  const toml = readFileSync(new URL('../Cargo.toml', import.meta.url), 'utf8')
  const section = toml.split(/^\[workspace\.package\][ \t]*$/m)[1]?.split(/^\[/m)[0] ?? ''
  const version = section.match(/^version[ \t]*=[ \t]*"([^"]+)"/m)?.[1]
  if (!version) throw new Error('version not found in [workspace.package] of ../Cargo.toml')
  return version
}

const securityHeaders = [
  { key: 'Content-Security-Policy', value: "default-src 'self'; base-uri 'self'; connect-src 'self'; font-src 'self'; form-action 'self'; frame-ancestors 'none'; img-src 'self' data: https://accounts.elixpo.com; object-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'" },
  { key: 'Cross-Origin-Opener-Policy', value: 'same-origin' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  { key: 'Permissions-Policy', value: 'camera=(), geolocation=(), microphone=()' },
  { key: 'Strict-Transport-Security', value: 'max-age=63072000; includeSubDomains; preload' },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'X-Frame-Options', value: 'DENY' },
]

/** @type {import('next').NextConfig} */
export default {
  experimental: { agentUpgrade: 'security' },
  env: { CRUMB_WORKSPACE_VERSION: workspaceVersion() },
  async headers() {
    return [{ source: '/(.*)', headers: securityHeaders }]
  },
}
