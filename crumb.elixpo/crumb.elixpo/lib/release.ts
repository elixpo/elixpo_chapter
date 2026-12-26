/**
 * The newest Crumb release, read at build time from the workspace version in
 * ../Cargo.toml (see `env` in next.config.mjs). Nothing here needs editing at
 * a release: bumping Cargo.toml updates the site.
 */
export const LATEST_VERSION = process.env.CRUMB_WORKSPACE_VERSION as string
