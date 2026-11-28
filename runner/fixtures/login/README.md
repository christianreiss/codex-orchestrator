# Login transcript fixtures

Used by `runner/test_login_adapters.py`. Re-record when a CLI pin in
`runner/Dockerfile` moves (`docs/prompts/engine-maintenance.md`); a test fails
when a fixture name does not carry the current pin.

## Recorded (genuine output, pre-authentication only)

Recorded 2026-11-29 with a throwaway `HOME` (and `CLAUDE_CONFIG_DIR` /
`CODEX_HOME`, `TMPDIR` inside it, outside `/tmp`), the sidecar's child
environment (`PATH=/usr/local/bin:/usr/bin:/bin`, `LANG=C.UTF-8`,
`TERM=dumb`, `NO_COLOR=1`, `BROWSER=/bin/true`, plus `DISABLE_AUTOUPDATER=1`
for Claude), stdin an open pipe that was never written. Each CLI was killed
once its prompt was printed. No sign-in URL was opened, no code entered, no
login completed. The Codex device code was requested from the provider and
left to expire.

| File | CLI | Command |
|---|---|---|
| `claude-2.1.332-auth-login.stdout` | Claude Code 2.1.332 (runner pin; native `claude-code-linux-x64` binary, SHA-256 `a2df1f41bb00250992926420d0063f89b127cb81abdd284dbefb80c50ff1d026`) | `claude auth login --claudeai` |
| `claude-2.1.332-auth-login-email.stdout` | same | `claude auth login --claudeai --email user@example.invalid` |
| `codex-0.172.0-device-auth.stdout` | codex-cli 0.172.0 (runner pin; musl release asset whose tarball SHA-256 `a2342a8f…be392` matches `runner/Dockerfile`, binary SHA-256 `ad83b94c093f0cdd8176a6bc8005a461bdf23a759863e157d40f562b8a9d664d`, `codex --version` = `codex-cli 0.172.0`) | `codex login --device-auth -c cli_auth_credentials_store="file"` |

Claude wrote nothing to stderr. Codex wrote nothing to stderr either: the
0.171.0 recording's "could not create PATH aliases" warning only appears when
the home sits under `/tmp`, and the sidecar uses `/logins`. Against the
previous pins (2.1.330, 0.171.0) the Claude output is byte-identical apart
from the email hint passed in, and the Codex output differs only in the
banner version.

Edits made after recording, and only these:

- The 43-character compact-link value after `?z-` in both Claude files is
  replaced by a fixed fake of the same alphabet and length.
- The Codex one-time code is replaced by `QX7P-K2M9D` (same 4-5 shape).

## Synthesized (`*.synth.*`)

Post-authentication output cannot be recorded without completing a real login.
These lines are copied from strings inside the same pinned binaries, not
observed from a run. Each was found again in the 2.1.332 / 0.172.0 binary
before it was carried forward:

| File | Source string |
|---|---|
| `claude-2.1.332-success.synth.stdout` | `Login successful.` (unchanged since 2.1.330) |
| `claude-2.1.332-code-shape.synth.stderr` | the non-TTY readline answer to a paste without `#` (unchanged since 2.1.330) |
| `claude-2.1.332-code-refused.synth.stderr` | the `AuthCodeRefusedError` message, process exits 1 (unchanged since 2.1.330) |
| `claude-2.1.332-save-failed.synth.stderr` | new in 2.1.332, see below |
| `codex-0.172.0-success.synth.stdout` | `Successfully logged in` (unchanged since 0.171.0) |
| `codex-0.172.0-device-disabled.synth.stderr` | `Error logging in: ` + `device code login is not enabled for this Codex server. Use the browser login or verify the server URL.` |
| `codex-0.172.0-device-timeout.synth.stderr` | `Error logging in: ` + `device auth timed out after 15 minutes` |

The Codex reasons are lower-case in both 0.171.0 and 0.172.0. The 0.171.0
device-disabled fixture had capitalised it ("Device code…"), which hid that
the adapter's case-sensitive match never saw the real line.

`claude-2.1.332-save-failed.synth.stderr`: Claude Code 2.1.332's CHANGELOG
says `claude auth login` no longer reports `Login successful.` when a
claude.ai login could not be saved, and now exits 1 with what to check. In the
binary above, the `auth login` module has a new error class (telemetry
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
