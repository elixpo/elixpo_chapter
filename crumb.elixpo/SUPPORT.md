# Support

Crumb is active open-source software. It carries no uptime, response-time, or
long-term-support guarantee. Only the latest release receives fixes.

## Compatibility

From 2.9.0, a 2.x release does not remove or change the meaning of:

- documented `crumb` commands and flags;
- documented keys in `.crumb/agent.json`;
- the `crumb exec` JSON and stream JSON fields;
- the session export file.

New commands, keys, fields and events may be added, so programs reading the
output should ignore what they do not know. The terminal layout, message
wording, model choices, Rust crate APIs and anything marked experimental may
change in any release. A security fix may break compatibility; the changelog
says so when it does.

- Use [GitHub Issues](https://github.com/elixpo/crumb.elixpo/issues) for
  reproducible bugs and scoped feature proposals.
- Use [Elixpo Discussions](https://github.com/orgs/elixpo/discussions) for
  usage questions, design discussion, and community help.
- Use the private path in [SECURITY.md](SECURITY.md) for vulnerabilities.

Include the Crumb version or commit, operating system, relevant configuration,
minimal reproduction, expected behavior, and observed behavior. Remove tokens,
private prompts, personal data, and sensitive agent traces before posting.

Maintainers prioritize security boundaries, data-loss risks, regressions, and
work tied to the published direction. A public issue is not a promise of
implementation or a support contract.
