# Releasing the VS Code extension

The extension lives in `editors/vscode/` and is published as `elixpo.crumb`
to the VS Code Marketplace and to Open VSX (for VSCodium, Cursor, Windsurf
and other forks). `.github/workflows/vscode-extension.yml` builds, packages
and publishes it.

## One-time setup

These steps need the maintainer's own accounts. Nothing here goes in the
repository.

1. **Create the publishers.**
   - VS Code Marketplace: sign in at
     <https://marketplace.visualstudio.com/manage> and create the publisher
     with ID `elixpo`. Then, in Azure DevOps
     (<https://dev.azure.com>), create a Personal Access Token with
     **Organization: All accessible organizations** and the scope
     **Marketplace → Manage**. Note its expiry date; the token needs
     renewing before then.
   - Open VSX: sign in at <https://open-vsx.org> with GitHub, link an
     Eclipse Foundation account and sign the Open VSX Publisher Agreement
     in your profile. Create an access token under **Settings → Access
     Tokens**, then create the namespace once:
     `npx ovsx create-namespace elixpo -p <token>`. To get the namespace
     marked as verified, open an ownership claim issue in
     `EclipseFdn/open-vsx.org`.
2. **Add the repository secrets** under Settings → Secrets and variables →
   Actions:
   - `VSCE_PAT`: the Azure DevOps token.
   - `OVSX_PAT`: the Open VSX token.

   The workflow skips a registry whose secret is missing, so it is safe to
   add them one at a time.
3. **Tag the first release.** Make sure `editors/vscode/package.json` says
   `"version": "0.1.0"` and `editors/vscode/CHANGELOG.md` has its entry, then:

   ```sh
   git tag -s vscode-v0.1.0 -m "Crumb for VS Code 0.1.0"
   git push origin vscode-v0.1.0
   ```

## What the workflow does

On a `vscode-v*` tag:

1. Checks that the tag matches the `version` in `package.json`.
2. Runs `npm ci`, the TypeScript type-check and the compile.
3. Packages `crumb-vscode-<version>.vsix` with `vsce package`.
4. Attaches the `.vsix` to the GitHub release for the tag, creating the
   release if needed. It is never marked as the repository's latest
   release, so it does not displace the Crumb CLI release.
5. Publishes the same `.vsix` with `vsce publish` when `VSCE_PAT` exists
   and with `ovsx publish` when `OVSX_PAT` exists.

Run it by hand (Actions → VS Code Extension → Run workflow) to build and
download the `.vsix` as a workflow artifact without releasing or
publishing anything.

## Minimum Crumb version

The extension runs `crumb acp`. It needs **Crumb 1.4.1 or later**: 1.4.0
added `crumb acp`, and 1.4.1 added the terminal sign-in that
**Crumb: Sign In** relies on. The README and each CHANGELOG entry state the
minimum.

## Versioning

- The extension has its own semantic version, independent of the Crumb CLI,
  because the registries need a new version for every upload and most CLI
  releases do not touch the extension.
- Bump the **minor** version when the extension starts to rely on a newer
  Crumb feature, and raise the minimum Crumb version in the README and the
  CHANGELOG entry in the same change.
- Bump the **patch** version for fixes that need no new Crumb.
- Release the extension after the Crumb release it depends on is out, so the
  minimum version it names can be installed.
- The Marketplace rejects a version it has already seen. If a publish fails
  halfway, fix the problem and release the next patch version.

## Before each release

- Update `version` in `editors/vscode/package.json`, then run
  `npm install --package-lock-only` in `editors/vscode` to sync the lockfile.
- Add the CHANGELOG entry with the minimum Crumb version.
- Make sure the README screenshot exists and uses an absolute `https` URL.
- Install the `.vsix` from a manual workflow run and try it once in VS Code
  and once in an Open VSX editor.
