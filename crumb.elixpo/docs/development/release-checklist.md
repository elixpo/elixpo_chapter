# Release checklist for v2.0 and v2.5

The gates for Crumb v2.0 and v2.5, taken from the tracking issue
[#654](https://github.com/elixpo/crumb.elixpo/issues/654) and from the
release process that already exists. How to build and publish is in
[release-process.md](release-process.md); this file is the list to tick
before and after doing that.

v2.0 is the verified base ([milestone v2.0](https://github.com/elixpo/crumb.elixpo/milestone/1)).
v2.5 is "Crumb anywhere, built by Crumb"
([milestone v2.5](https://github.com/elixpo/crumb.elixpo/milestone/2)).
Unless a line says otherwise, it applies to both.

A draft of the user-facing notes is in
[v2.5-changelog-draft.md](v2.5-changelog-draft.md).

## 1. Scope

- [ ] Every pull request in the release's milestone is merged, or moved to a
      later milestone with a note on the PR.
- [ ] v2.0 only: the v2.0 list in #654 is done (security chain #595 → #597 →
      #600 → #645, terminal parity, ACP, VS Code M1 and M2).
- [ ] v2.5 only: the v2.5 must-haves in #654 are done, or #654 says which
      ones moved and why.
- [ ] Pull requests that were replaced are closed, not merged. #603 replaces
      #589, #591–#594 and #596.

## 2. CI gate

CI is `.github/workflows/ci.yml`: format and lint on Linux, then
`cargo test --workspace --all-targets` on `ubuntu-latest`, `macos-latest`
and `windows-latest`. `.github/workflows/release-gate.yml` adds the website
build, installer checks and marketplace index check (Linux only).

- [ ] The release commit on `main` has a **green CI run on all three
      operating systems**. Check the run for that exact commit:
      `gh run list -R elixpo/crumb.elixpo --workflow ci.yml --branch main`.
- [ ] **No cancelled macOS job** on that run. `ci.yml` uses
      `cancel-in-progress: true`, so a merge that lands while the previous
      run is still going cancels it. A cancelled job is not a pass: re-run
      it (`gh run rerun <run-id> --failed -R elixpo/crumb.elixpo`) until it
      finishes green.
- [ ] `Release Gate` is green for the release preparation PR.
- [ ] CI uses the latest stable Rust, which can be newer than a local
      toolchain. Run `rustup update` before the local checks in `AGENTS.md`.

## 3. Evals against v1.9

The evals are end-to-end tasks for the agent. `evals/run.py` runs every
scenario in `evals/scenarios/*.json` with the real binary
(`crumb exec --json -- <prompt>`) in a throwaway git repository and grades
only the outcome (tests pass, file contents, answer text, token budget). See
`evals/README.md`.

They call the real model provider, so they spend tokens. In CI the
credential is the repository secret **`CRUMB_EVAL_POLLINATIONS_KEY`**, which
`.github/workflows/evals.yml` passes to Crumb as `POLLINATIONS_API_KEY`. The
run stops spending at `--max-total-tokens`, set from the repository variable
`CRUMB_EVAL_MAX_TOKENS` (default: the scenarios' own budgets, per repeat).

The scenario set is the same in `v1.9.0` and on `main` today
(`git diff v1.9.0 origin/main -- evals/` is empty). If the release changes
`evals/scenarios/`, compare only the scenarios both runs have.

### In CI (preferred: no local build)

`evals.yml` has a `workflow_dispatch` trigger, and the `v1.9.0` tag has the
same workflow file. Each run builds the binary of the ref it runs on:

```sh
# v1.9.0
gh workflow run evals.yml -R elixpo/crumb.elixpo --ref v1.9.0
# the release candidate (its branch or tag)
gh workflow run evals.yml -R elixpo/crumb.elixpo --ref <rc-branch-or-tag>
```

The two runs queue one after the other (`concurrency: agent-evals`). Start
them on the same day, so the model behind Pollinations is the same for both.
When they finish, download the results:

```sh
gh run list -R elixpo/crumb.elixpo --workflow evals.yml --limit 2
gh run download <v1.9.0-run-id> -R elixpo/crumb.elixpo -n agent-eval-results -D evals-v1.9.0
gh run download <rc-run-id> -R elixpo/crumb.elixpo -n agent-eval-results -D evals-rc
```

Each folder holds one `<timestamp>.json`, a list with `scenario`, `passed`,
`failures`, `tokens`, `cached_tokens` and `seconds` per scenario (written by
`evals/run.py`). The job summary also shows the PASS/FAIL table.

### Locally

Run each version from its own checkout, so `run.py` writes the default config
that matches the binary (`crates/crumb-cli/assets/default-agent.json`). The
credential is the normal Pollinations one: `POLLINATIONS_API_KEY` in the
environment or Crumb's saved sign-in.

```sh
git worktree add ../crumb-v1.9.0 v1.9.0
# Either build it (cargo build --release --locked -p crumb-cli) or install the
# released binary somewhere private:
curl --proto '=https' --tlsv1.2 -LsSf \
  https://raw.githubusercontent.com/elixpo/crumb.elixpo/main/install.sh |
  CRUMB_VERSION=v1.9.0 CRUMB_INSTALL_DIR="$PWD/../crumb-v1.9.0/bin" sh
cd ../crumb-v1.9.0 && python3 evals/run.py --crumb bin/crumb
# then, in the release candidate's checkout, after a release build:
python3 evals/run.py --crumb target/release/crumb
```

Results go to `evals/results/<timestamp>.json` in each checkout.

### Compare

Put the two result files side by side, for example:

```sh
python3 - evals-v1.9.0/*.json evals-rc/*.json <<'EOF'
import json, sys
old, new = ({r["scenario"]: r for r in json.load(open(p))} for p in sys.argv[1:3])
for name in sorted(old.keys() & new.keys()):
    o, n = old[name], new[name]
    mark = "" if o["passed"] == n["passed"] else ("  FIXED" if n["passed"] else "  REGRESSED")
    print(f"{name:<28} {o['passed']!s:>5} -> {n['passed']!s:<5} {o['tokens']:>8} -> {n['tokens']:<8}{mark}")
EOF
```

- [ ] Both runs finished without skipped scenarios (a skip means the token
      budget ran out).
- [ ] No scenario that passes on v1.9.0 fails on the candidate. Model output
      varies, so re-run a regressed scenario on both versions
      (`gh workflow run evals.yml --ref <ref> -f only="<name>"`) before
      calling it a regression.
- [ ] Total tokens are not clearly higher than v1.9.0's. Explain any large
      change in the release PR.
- [ ] The comparison table is pasted into the release preparation PR.

## 4. Docs and site

The site's docs pages are written by hand in `crumb.elixpo/app/docs/`; they
are not generated from `docs/`. The v1.9.0 preparation (#522) shows the files
that change at every release.

- [ ] `Cargo.toml` workspace `version` and `Cargo.lock` are bumped.
- [ ] `crumb.elixpo/lib/release.ts` `LATEST_VERSION` is bumped.
- [ ] Version examples in `crumb.elixpo/app/docs/installation/page.tsx`,
      `crumb.elixpo/app/docs/configuration/page.tsx` and
      `docs/development/release-process.md` (`CRUMB_VERSION=...`) are bumped.
- [ ] Every new command and flag in the release is in `docs/reference/cli.md`
      and on the matching site page.
- [ ] v2.5: the contract documents chat.elixpo reads are on `main` and current:
      `docs/reference/session-file.md`, `docs/development/teleport-contract.md`,
      `docs/reference/skill-format.md` (#602) and `docs/development/hosted-mode.md`
      (#656).
- [ ] Once the GitHub Action (#585) is merged, its default `crumb-version`
      (`v1.9.0` in the PR) points at the new release.
- [ ] `README.md` says what the release does, without claiming anything that
      is not merged.
- [ ] After the merge to `main`, `deploy.yml` has deployed the website.

## 5. CHANGELOG

- [ ] `CHANGELOG.md` has one section for the release (`## 2.0.0 - <date>` or
      `## 2.5.0 - <date>`), grouped by area like the 1.9.0 section, built from
      [v2.5-changelog-draft.md](v2.5-changelog-draft.md) and the merged PRs.
- [ ] v2.5: a **"Contracts for chat.elixpo"** subsection that names each
      contract, its version, and where it is specified:
  - [ ] **Stream events**: `crumb exec --stream-json`, `protocol: 1`; the
        event table and the rule that `started` is always first and `result`
        always last (#604).
  - [ ] **Hosted-mode flags**: `--input-format stream-json`,
        `--approval-timeout`, `--max-steps`, `--max-seconds`,
        `--max-output-tokens`, `--state-dir` / `CRUMB_STATE_DIR`,
        `--allow-unconfined`, `--trust-workspace-config`,
        `--allow-remote-mcp`, and the stdin approval and answer messages
        (#656).
  - [ ] **Session file**: `format: "crumb-session"`, `version: 1`, including
        the optional `session.workspace.git_remote` (#601, #671).
  - [ ] **Skill contract**: skill format v1, `SKILL.md` limits and loading
        rules (#602).
  - [ ] **Sign-in API**: `crumb chat login` device flow against
        `https://chat.elixpo.com/api/crumb/v1`, token storage, and the
        `chat/` provider's error handling (#680).
- [ ] Each contract line says whether it changed since the last release.
      Changes are additive only; anything else is called out as breaking.

## 6. Publish

As in [release-process.md](release-process.md#publishing):

- [ ] Dispatch `Publish Release` (`release.yml`) from `main` with `publish`
      off, and check every target builds.
- [ ] Dispatch again with the version, `publish` on, `confirmation: RELEASE`,
      and approve the `production-release` environment.
- [ ] Decide `prerelease`. The publication gate in release-process.md (native
      signing, install/upgrade/rollback tests) is not met yet, so the release
      stays a prerelease unless that changed.

## 7. Packaging

- [ ] **Homebrew, Scoop, WinGet**: run
      `python3 packaging/package-managers/update.py <version>`, commit
      `Formula/crumb.rb`, `bucket/crumb.json` and
      `packaging/winget/<version>/`, and delete the previous
      `packaging/winget/` folder (see #531 for 1.9.0).
- [ ] **WinGet**: submit `packaging/winget/<version>` to
      `microsoft/winget-pkgs` (`wingetcreate submit`). The queue is slow;
      note the PR in the release issue.
- [ ] **ACP registry**: follows GitHub releases by itself; check the entry
      shows the new version (`packaging/acp-registry/README.md`).
- [ ] **Debian** (`docs/development/debian-packaging.md`):
  - [ ] 1.9.0 is uploaded to unstable before 2.x (gate in #654).
  - [ ] v2.5: the **`tungstenite` 0.30 transition** in Debian is done
        **first**. The Discord bot (#603) needs tungstenite 0.30, and Debian
        must have it before Crumb 2.5 can build against archive crates.
  - [ ] `python3 scripts/check-debian-dependencies.py` passes on the release.
  - [ ] Import the release on Salsa (`elixpo/crumb`), build and test
        (`sbuild`, `lintian`, `autopkgtest`, `piuparts`), upload to mentors and
        ask the sponsor to upload.
- [ ] Elixpo APT repository: the `.deb` files from `release.yml` are on
      `packages.elixpo.com`.

## 8. VS Code extension

- [ ] Release the extension as described in
      `docs/development/vscode-release.md` (on branch
      `feat/vscode-publish-prep`, [#676](https://github.com/elixpo/crumb.elixpo/pull/676)):
      the `VSCE_PAT` and `OVSX_PAT` secrets, then a signed `vscode-v<version>`
      tag.
- [ ] The extension's minimum Crumb version is the release being published
      or older.

## 9. Tell chat.elixpo

- [ ] When a published release contains both **#604** (stream events) and
      **#656** (hosted mode), comment on
      [elixpo/chat.elixpo#71](https://github.com/elixpo/chat.elixpo/issues/71)
      with the version, the release link and the "Contracts for chat.elixpo"
      section of the CHANGELOG.
- [ ] Mention any later release that changes one of those contracts on the
      same issue.
