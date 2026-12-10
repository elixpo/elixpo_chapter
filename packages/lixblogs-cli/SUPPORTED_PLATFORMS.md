# Supported platforms

| Operating system | Architectures | Runtime | Credential storage |
| --- | --- | --- | --- |
| macOS | x64, arm64 | Node.js 18 or newer | macOS Keychain |
| Linux | x64, arm64 | Node.js 18 or newer | Secret Service/libsecret |
| Windows | x64, arm64 | Node.js 18 or newer | Windows Credential Manager |

The CLI requires a working operating-system keychain by default. If the
keychain is unavailable, commands that need credentials fail with recovery
guidance; the CLI does not silently write credentials to disk. The explicit
`--allow-insecure-fallback` option uses a non-persistent in-memory store.

The package does not collect usage telemetry. It makes network requests only
for the requested LixBlogs or Elixpo Accounts operation.
