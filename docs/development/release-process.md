# Release process

Crumb's native CLI remains the primary product. Release staging is separate
from publication so an unsigned build can never become a public release by
accident.

## Supported release builds

The `Publish Release` workflow builds the locked `crumb-cli` package for these
targets:

- `x86_64-unknown-linux-gnu`;
- `aarch64-unknown-linux-gnu`;
- `x86_64-apple-darwin`;
- `aarch64-apple-darwin`; and
- `x86_64-pc-windows-msvc`.

Linux binaries are built in a Debian 11 container, so they need only glibc
2.31 (Ubuntu 20.04, Debian 11, RHEL 9, or newer); a release step fails if a
binary needs anything newer.

Each GitHub Release contains a fixed-name archive, SHA-256 checksum, SPDX SBOM,
keyless Sigstore bundle, and GitHub build-provenance attestation. Fixed asset
names let the repository installer resolve the newest stable release without
calling the GitHub API. The separate `Release Staging` workflow remains useful
for unsigned, unpublished candidate bundles.

Linux releases also contain `amd64` and `arm64` Debian packages. These packages
are signed and attested release artifacts intended for Elixpo's signed APT
repository at `packages.elixpo.com`. They are not represented as packages from
the official Debian archive. Official Debian inclusion is tracked separately
because Debian must rebuild Crumb from source against archive-packaged Rust
dependencies. See the [Debian packaging notes](debian-packaging.md) for the
current dependency audit and archive-submission sequence.

## Install and uninstall

Linux and macOS install into `$HOME/.local/bin` unless `CRUMB_INSTALL_DIR` is
set:

```bash
curl --proto '=https' --tlsv1.2 -LsSf \
  https://raw.githubusercontent.com/elixpo/crumb.elixpo/main/install.sh | sh
```

Pin an exact release with `CRUMB_VERSION`, for example:

```bash
curl --proto '=https' --tlsv1.2 -LsSf \
  https://raw.githubusercontent.com/elixpo/crumb.elixpo/main/install.sh |
  CRUMB_VERSION=v2.9.0 sh
```

Windows installs into `%LOCALAPPDATA%\Programs\Crumb\bin` and adds that
directory to the user PATH:

```powershell
irm https://raw.githubusercontent.com/elixpo/crumb.elixpo/main/install.ps1 | iex
```

Uninstall by deleting the installed `crumb` or `crumb.exe`. On Windows, remove
the Crumb bin directory from the user PATH if it is no longer needed. User data
under `.crumb` and the OS credential store is deliberately not deleted with the
binary.

## Upgrade, rollback and configuration

Upgrade with the channel you installed from: run the install script again, or
use `brew upgrade`, `scoop update`, `winget upgrade` or `apt upgrade`. Crumb
does not update itself.

Roll back script installs by setting `CRUMB_VERSION` to the earlier tag. An
older release rejects a `.crumb/agent.json` that has keys added later, so keep a
copy of the file before upgrading. With a rejected file, the shell warns and
keeps running ordinary commands.

A newer 2.x release reads the configuration written by an older 2.x release. A
change that cannot do so waits for a new major version and ships with migration
steps.

## Publishing

Publishing is manual. Dispatch `Publish Release` from `main` with `publish`
disabled to exercise every build and retain the verified artifacts without
creating a release. For publication, provide a version matching the Cargo
workspace version, enable `publish`, type `RELEASE`, and approve the protected
`production-release` environment. Ordinary pushes and tags cannot publish. The
workflow creates the tag and GitHub Release only after all target builds,
checksums, SBOMs, signatures, and attestations succeed.

The workflow's first job fails unless the `CI` workflow (`ci.yml`) has a
successful run for the exact commit being released, and no build or publish
job starts without it. Wait for CI on that `main` commit to go green (re-run it
if it failed for an unrelated reason) before dispatching.

After a release is published, run
`python3 packaging/package-managers/update.py <version>`. It reads the
release's `.sha256` files and rewrites `Formula/crumb.rb` (the Homebrew tap
this repository serves), `bucket/crumb.json` (the Scoop bucket this repository
serves) and `packaging/winget/<version>/`; commit them all, and delete the
previous version's `packaging/winget/` folder so only the latest is kept
(git history has the older ones). Homebrew and Scoop
users get the release as soon as that commit is on `main`. To publish to
WinGet, submit the manifest directory to `microsoft/winget-pkgs`, for example
with `wingetcreate submit packaging/winget/<version>`; that queue is slow.
The ACP registry picks up new releases by itself; see
`packaging/acp-registry/README.md` for its entry.

macOS architectures are distributed separately. The installer selects the
matching archive; neither archive is advertised as universal.

## Publication gate

A maintainer may publish only after all of the following are true:

- CI (`ci.yml`) passed on the release commit, which the workflow enforces;
- the `Install tests` workflow passed against the previous release; and
- a maintainer explicitly approves the protected publish job.

Run `Install tests` again after publishing. The binaries carry no Apple or
Windows platform signature; users verify them with the checksums and Sigstore
bundles. The website must not present staging bundles as supported downloads.

## Verification

The one-line installers always verify the adjacent SHA-256 file. For stronger
provenance verification, download an archive and its `.sigstore.json` bundle,
then verify the GitHub Actions identity with Cosign:

```bash
cosign verify-blob \
  --bundle crumb-linux-x86_64.tar.gz.sigstore.json \
  --certificate-identity-regexp \
    'https://github.com/elixpo/crumb.elixpo/.github/workflows/release.yml@refs/heads/main' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  crumb-linux-x86_64.tar.gz
```

## Desktop direction

The CLI and native Rust harness own tools, permissions, sessions, memory, and
execution policy. A future Tauri desktop app may be a thin frontend over a
UI-neutral runtime/event API. It must not fork or replace the harness. This
keeps one security boundary while allowing desktop-only conveniences such as
image clipboard access, drag and drop, previews, and session browsing later.
