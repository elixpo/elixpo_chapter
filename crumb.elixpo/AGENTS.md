# Contributor instructions

## Architecture invariants

- Crumb's native Rust harness is the primary autonomous agent runtime.
- Pollinations is the default model provider; connected inference is not
  represented as locally self-hosted.
- External harnesses are optional compatibility adapters and cannot own
  Crumb's permissions, tools, memory, sessions, or execution policy.
- Normal commands never require AI.
- Bash, Zsh, and PowerShell retain ownership of native shell semantics.
- The interactive shell and agent execution environments stay separate.
- Models cannot grant themselves permissions.
- Secrets are never persisted in memory or logs.
- Provider details do not leak into `crumb-core`.
- Optional agent harnesses remain replaceable.
- Token filtering preserves critical diagnostics.
- Network activity never blocks terminal startup.
- The terminal remains usable when every AI feature fails.

## Direction: Crumb builds Crumb

The goal is recursive improvement: Crumb does more of its own development while a
person keeps control of what ships.

- Each self-made change is small, on a branch, and passes the checks below before
  review. It counts as an improvement only when tests or `evals/` show it.
- A person reviews and merges. Crumb never merges, releases, or pushes to `main`
  on its own.
- Crumb never loosens its own permissions, sandbox, trust, budget, evals, or
  these rules without an explicit human request for that change.
- Unattended work has an agreed token and time budget and stops when it is spent.

## Development

- Keep work packages small and commit each independently.
- Do not expand a work package beyond its stated acceptance criteria.
- Run `cargo fmt --all --check`, `cargo clippy --workspace --all-targets -- -D warnings`, and `cargo test --workspace --all-targets` before merging.
- Never commit credentials or include them in AI context.
