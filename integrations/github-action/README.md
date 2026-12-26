# Crumb GitHub Action

A composite Action that answers issue and pull request comments mentioning
`@crumb`: it installs a verified Crumb release, runs one read-only
`crumb exec` turn on the comment, and replies on the thread.

```yaml
- uses: elixpo/crumb.elixpo/integrations/github-action@<sha>
  with:
    pollinations-api-key: ${{ secrets.POLLINATIONS_API_KEY }}
    crumb-version: v1.9.0  # optional; latest by default, pin for reproducible runs
```

Setup, inputs and the security model are in
[docs/guides/github-action.md](../../docs/guides/github-action.md). A
complete workflow to copy is in
[docs/examples/github-action-crumb.yml](../../docs/examples/github-action-crumb.yml).

The scripts in `scripts/` never place comment text in a command a shell
parses. Keep it that way: read untrusted text from the event payload or a
file, and pass inputs through `env:`.
