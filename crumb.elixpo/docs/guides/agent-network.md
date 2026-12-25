# Limiting the network for agent commands

By default, commands the agent runs with `run_shell` and background jobs can
connect to any host. The `permissions.network` setting limits that: no
network at all, or only the hosts you list. Crumb's own tools such as
`web_fetch` are not covered; they keep their own approvals.

Only you can change this setting, in `.crumb/agent.json` or with
`/permissions network …`. The model cannot change it, and it cannot widen it
for a single command.

## Modes

```json
{
  "permissions": {
    "network": {
      "mode": "allowlist",
      "allow": ["crates.io", "static.crates.io", "index.crates.io", "github.com", "*.github.com"]
    }
  }
}
```

- `"any"`: no limit. This is the default, and it is how Crumb behaved before
  this setting existed.
- `"none"`: agent commands cannot open outgoing connections.
- `"allowlist"`: agent commands can reach only the entries in `allow`,
  through a proxy that Crumb runs on `127.0.0.1` for the session.

Entries in `allow`:

| Entry | Matches |
| --- | --- |
| `crates.io` | exactly `crates.io`, on ports 443 and 80 |
| `static.crates.io:443` | exactly `static.crates.io`, on port 443 only |
| `*.github.com` | any subdomain of `github.com` (`api.github.com`, `codeload.github.com`), but not `github.com` itself |
| `10.0.0.5:8080` | that IP address on port 8080 |
| `[::1]:3000` | an IPv6 address with a port |

Without a port, an entry matches 443 and 80. A bare `*` is rejected (use
`"any"`), and so are URLs and address ranges such as `10.0.0.0/8`.

## Commands

```text
/permissions                              shows the mode, whether it is enforced here, and the allowed hosts
/permissions network allowlist            switches the mode (any, none or allowlist)
/permissions network allow crates.io      adds an entry
/permissions network remove crates.io     removes an entry
```

`/permissions` shows one line for agent commands, for example:

```text
  commands   network allowlist (5 hosts) · enforced (Landlock TCP port rule + proxy; UDP not restricted)
  allowed    crates.io · static.crates.io · index.crates.io · github.com · *.github.com
  refused    registry.npmjs.org:443 (2) this session
```

When this machine cannot enforce the mode it says so, for example
`not enforced on this machine: kernel has Landlock ABI 3, needs 4 (Linux 6.7 or later); agent commands can connect to any host`.
Commands still run in that case; on Linux each one also prints the warning.

When the proxy refuses a destination during a command, the command's output
ends with a note naming it (`host:port` only), so you can decide whether to
allow it.

## Examples

Rust work with crates.io and GitHub:

```json
"allow": [
  "crates.io",
  "index.crates.io",
  "static.crates.io",
  "github.com",
  "*.github.com",
  "*.githubusercontent.com"
]
```

cargo uses `index.crates.io` for the sparse index and `static.crates.io` for
downloads. `git` over HTTPS works through the proxy; `git` over SSH does not
(see the limits below), so use `https://` remotes.

npm:

```json
"allow": ["registry.npmjs.org"]
```

Add `github.com` and `codeload.github.com` if your dependencies come from
GitHub, and the host of any private registry you use.

Python packages:

```json
"allow": ["pypi.org", "files.pythonhosted.org"]
```

## How it works

- **Linux.** Agent commands already run under Landlock. With `"none"`,
  Landlock handles outgoing TCP and allows no port. With `"allowlist"`, it
  allows outgoing TCP only to the proxy's port. Both need Landlock ABI 4
  (Linux 6.7 or later).
- **macOS.** With `"none"`, the Seatbelt profile denies all network use.
  With `"allowlist"`, it denies outgoing connections except to
  `localhost` on the proxy's port.
- **The proxy.** Crumb starts it on first use, at a random port on
  `127.0.0.1`, and stops it when Crumb exits. Sandboxed commands get
  `HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY` and the lowercase forms pointing
  at it, and an empty `NO_PROXY`. It handles `CONNECT host:port` for HTTPS
  and plain `http://` requests. It allows a request only when an entry
  matches the CONNECT host, or for plain HTTP the URL's host, which must
  agree with the `Host` header. In a TLS tunnel it also reads the
  ClientHello and closes the tunnel if the server name (SNI) is not the
  CONNECT host. It does not decrypt traffic.
- **Private addresses.** The proxy resolves names itself and refuses names
  that resolve to loopback, private, link-local or cloud metadata addresses
  (such as `169.254.169.254`), unless an entry names that address, for
  example `127.0.0.1:8080`.
- **Refusals** get `403` with a reason, such as
  `crumb: example.com:443 is not in permissions.network.allow`. Crumb keeps
  the refused `host:port` for the session; it never records request contents.

## Limits

- **Tools that ignore proxy variables fail.** git over SSH, raw sockets, and
  some Go or Java tools without proxy settings get "permission denied". That
  is intended: allow the host and use an HTTPS remote, or run the command
  with `run_shell_outside_sandbox`, which asks you first.
- **Local servers.** With `"none"` or `"allowlist"`, agent commands cannot
  connect to servers on `localhost` either (for example a test database),
  because only the proxy port is allowed.
- **UDP and DNS are not restricted on Linux.** Landlock covers TCP only on
  current kernels, so a command can still send DNS queries and other UDP
  traffic (including QUIC). Commands do not need DNS for allowed hosts,
  because the proxy resolves names. macOS denies UDP too.
- **On Linux the port rule is not tied to loopback.** Landlock matches ports,
  not addresses, so a command that deliberately connects to another host on
  the proxy's port number is allowed. This mode stops ordinary and
  accidental traffic, not a determined attacker. A strict boundary needs a
  network namespace, which is part of the larger Crumb Sandbox design
  (#326).
- **Other local users** on the same machine can reach the proxy port too,
  but it only forwards to the hosts you allowed.
- **Domain fronting** inside TLS cannot be detected without decrypting.
- **Windows** has no agent command sandbox, so nothing is enforced there and
  `/permissions` says so.
- **Full access** turns the sandbox off, network rules included, and so does
  `"permissions": {"sandbox": false}`.
