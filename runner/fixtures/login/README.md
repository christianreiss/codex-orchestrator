# Login transcript fixtures

Used by `runner/test_login_adapters.py`. Re-record when a CLI pin in
`runner/Dockerfile` moves (`docs/prompts/engine-maintenance.md`); a test fails
when a fixture name does not carry the current pin.

## Recorded (genuine output, pre-authentication only)

Claude re-recorded 2026-12-25 for the 2.1.358 pin, Codex re-recorded 2026-12-25 for the 0.180.0
pin, each with a throwaway `HOME` (and `CLAUDE_CONFIG_DIR` / `CODEX_HOME`,
`TMPDIR` inside it; under a per-agent `/tmp/agents/…` work directory, whose
output does not depend on that), the sidecar's child
environment (`PATH=/usr/local/bin:/usr/bin:/bin`, `LANG=C.UTF-8`,
`TERM=dumb`, `NO_COLOR=1`, `BROWSER=/bin/true`, plus `DISABLE_AUTOUPDATER=1`
for Claude), stdin an open pipe that was never written. Each CLI was killed
once its prompt was printed. No sign-in URL was opened, no code entered, no
login completed. The Codex device code was requested from the provider and
left to expire. The Claude 2.1.358 recording ran without network access (a
network namespace with loopback only): the CLI builds its sign-in link
locally, so it contacted nobody.

| File | CLI | Command |
|---|---|---|
| `claude-2.1.358-auth-login.stdout` | Claude Code 2.1.358 (runner pin; native `claude-code-linux-x64` binary from the npm package with integrity `sha512-hJzq7K+oWwLZAe6VlpCAvk2WE3ZQKybzSveBE3a+9VD5ICQHkoc+J5wu1aiabJuTafMImHES9i9CQYI6LfF1KA==`, binary SHA-256 `b4867406bbf4053e627d466a46dde08b509962e4f0cd240deefc08ed440617d5`, `claude --version` = `2.1.358 (Claude Code)`) | `claude auth login --claudeai` |
| `claude-2.1.358-auth-login-email.stdout` | same | `claude auth login --claudeai --email user@example.invalid` |
| `codex-0.180.0-device-auth.stdout` | codex-cli 0.180.0 (runner pin; musl release asset whose tarball SHA-256 `5e71d014…8ea008` matches `runner/Dockerfile`, binary SHA-256 `046cfe6da4cb02263537141873d63f8a7b457062aabc4a47d99a08c37ccec51b`, `codex --version` = `codex-cli 0.180.0`) | `codex login --device-auth -c cli_auth_credentials_store="file"` |

Claude wrote nothing to stderr. Codex wrote nothing to stderr either: the
0.171.0 recording's "could not create PATH aliases" warning only appears when
the home sits under `/tmp` without its own `TMPDIR`, and the sidecar uses
`/logins`. (The 0.180.0 home lay in a scratch directory with `TMPDIR` inside
it; stderr stayed empty.) After the compact-link edit below, the Claude
2.1.358 output is byte-identical to the 2.1.355, 2.1.346, 2.1.337, 2.1.336 and 2.1.332 recordings (and that one to
2.1.330 apart from the email hint passed in); against 0.172.0, 0.174.0, 0.175.0 and 0.177.3 the Codex
output differs only in the banner version.

Edits made after recording, and only these:

- The 43-character compact-link value after `?z-` in both Claude files is
  replaced by a fixed fake of the same alphabet and length.
- The Codex one-time code is replaced by `QX7P-K2M9D` (same 4-5 shape).

## Synthesized (`*.synth.*`)

Post-authentication output cannot be recorded without completing a real login.
These lines are copied from strings inside the same pinned binaries, not
observed from a run. Each was found again in the 2.1.358 / 0.180.0 binary
(and in the 0.180.0 source, `cli/src/login.rs` and
`login/src/device_code_auth.rs`) before it was carried forward:

| File | Source string |
|---|---|
| `claude-2.1.358-success.synth.stdout` | `Login successful.` (unchanged since 2.1.330) |
| `claude-2.1.358-code-shape.synth.stderr` | the non-TTY readline answer to a paste without `#` (unchanged since 2.1.330) |
| `claude-2.1.358-code-refused.synth.stderr` | the `AuthCodeRefusedError` message, process exits 1 (unchanged since 2.1.330) |
| `claude-2.1.358-save-failed.synth.stderr` | new in 2.1.332, unchanged in 2.1.358, see below |
| `codex-0.180.0-success.synth.stdout` | `Successfully logged in` (unchanged since 0.171.0) |
| `codex-0.180.0-device-disabled.synth.stderr` | `Error logging in: ` + `device code login is not enabled for this Codex server. Use the browser login or verify the server URL.` |
| `codex-0.180.0-device-timeout.synth.stderr` | `Error logging in: ` + `device auth timed out after 15 minutes` |

The Codex reasons are lower-case in 0.171.0, 0.172.0, 0.174.0, 0.175.0, 0.177.3 and 0.180.0. The 0.171.0
device-disabled fixture had capitalised it ("Device code…"), which hid that
the adapter's case-sensitive match never saw the real line.

`claude-2.1.358-save-failed.synth.stderr`: Claude Code 2.1.332's CHANGELOG
says `claude auth login` no longer reports `Login successful.` when a
claude.ai login could not be saved, and now exits 1 with what to check. In the
2.1.332 binary (every part below is present again in 2.1.358), the `auth login` module has a new error class (telemetry
`Login not saved`, outcome `cli_auth_login_not_saved`) whose message is
`` `${heading}. ${reason}, then log in again.` ``. The heading defaults to
`Couldn't save your login`, or is `Couldn't confirm that your login was saved`
when the file write was not confirmed. The command's `catch` prints it to
stderr as `` `Couldn't log in: ${message}` `` (the SSL hint line that can follow
is empty for this error), writes one newline to stdout and exits 1. The
fixture uses the one reason with no runtime value in it: `Make sure Claude
Code can write to its config directory (~/.claude by default) and its
credential store`. The other reasons name the config directory (disk or quota
full, a blocking lock file, an unwritable file or folder). Located by reading
the code around each `Login successful.` in the binary and comparing it with
a `strings` dump of 2.1.330: `then log in again`, `Login not saved`,
`Couldn't confirm that your login was saved` and `cli_auth_login_not_saved`
are absent from 2.1.330 (its `Couldn't save your login. Try logging in
again.` is a different, older message).

The adapters therefore decide success by exit code plus a parsed credential
file, never by matching a synthesized success line.
