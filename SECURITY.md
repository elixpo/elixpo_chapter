# Security policy

## Private reporting

Please use [GitHub private vulnerability reporting](https://github.com/elixpo/crumb.elixpo/security/advisories/new)
for vulnerabilities. If that route is unavailable, email `hello@elixpo.com`
with the repository name, affected version or commit, impact, reproduction
steps, and any suggested mitigation.

Do not disclose an unresolved vulnerability in a public issue or discussion.
We will acknowledge a usable report, investigate it, coordinate a fix, and
publish an advisory when disclosure is appropriate. No response-time guarantee
is made. Only the latest release receives security fixes.

## Threat model

Crumb runs a model that can read files, edit them and run commands as your user.
Treat model output, repository contents, web pages, tool results and MCP servers
as untrusted. No outside security review of Crumb has been done.

What limits the agent:

- Tool calls pass the permission mode and approval rules; a model cannot grant
  itself permissions.
- On Linux (Landlock) and macOS (Seatbelt), agent shell commands can write only
  to the workspace, added directories, temporary directories and toolchain
  caches, and known credential stores are hidden from them.
- Credential environment variables are removed from agent shell commands.

What does not:

- The sandbox is best effort. Windows has none, and neither do older Linux
  kernels. Full access and `"sandbox": false` turn it off.
- Commands can read most files your user can read.
- Network limits are off unless configured, and on Linux cover TCP ports only.
- MCP servers, hooks, post-edit checks, external coding backends and
  `run_disposable` scripts do not run in the sandbox. See
  [spawned processes](docs/reference/spawned-processes.md).
- The interactive shell and the VS Code extension ask you to trust a folder.
  Commands that do not ask (`crumb exec`, `acp`, `mcp serve`, `skill run` and
  piped input) do not use a project's programs, permissions, added
  directories, providers or models until you run `crumb trust`. `crumb jobs`,
  `crumb research run` and `crumb discord serve` do not run in an untrusted
  folder. See [folder trust](docs/reference/cli.md#folder-trust).

For untrusted code, run Crumb in a container or a virtual machine.

## Compromised or bad release

Maintainers mark the release as a prerelease so installers stop offering it,
publish a security advisory naming the affected versions, revoke any exposed
credential, release a fixed version with a new number, and update the Homebrew,
Scoop, WinGet and Debian packages. Published tags and assets are never replaced.

## High-priority boundaries

Reports are especially useful when they concern:

- tool permission or workspace-boundary escapes;
- command execution that bypasses explicit authorization;
- prompt injection that reaches privileged tools or secrets;
- connector, token, credential, or agent-trace exposure;
- unsafe path handling, symlink traversal, or destructive operations;
- dependency, release, workflow, or artifact supply-chain compromise; or
- cross-user data exposure in the hosted documentation or connector surface.

Prompt behavior without a demonstrated security boundary failure may be handled
as a normal bug. Never include real secrets or third-party personal data in a
reproduction.
