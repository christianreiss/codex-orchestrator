# Login transcript fixtures

Used by `runner/test_login_adapters.py`. Re-record when a CLI pin in
`runner/Dockerfile` moves (`docs/prompts/engine-maintenance.md`).

## Recorded (genuine output, pre-authentication only)

Recorded 2026-11-28 with a throwaway `HOME` (and `CLAUDE_CONFIG_DIR` /
`CODEX_HOME`), stdin a pipe, `BROWSER=/bin/true`, `TERM=dumb`, `NO_COLOR=1`.
Each CLI was killed while waiting for the operator. No sign-in URL was opened,
no code entered, no login completed.

| File | CLI | Command |
|---|---|---|
| `claude-2.1.330-auth-login.stdout` | Claude Code 2.1.330 (runner pin) | `claude auth login --claudeai` |
| `claude-2.1.330-auth-login-email.stdout` | Claude Code 2.1.330 (runner pin) | `claude auth login --claudeai --email operator@example.com` |
| `codex-0.171.0-device-auth.stdout` | codex-cli 0.171.0 (runner pin, musl release asset, SHA-256 checked against `runner/Dockerfile`) | `codex login --device-auth -c cli_auth_credentials_store="file"` |
| `codex-0.171.0-device-auth.stderr` | same | same |

Edits made after recording, and only these:

- The 43-character compact-link value after `?z-` in both Claude files is
  replaced by a fixed fake of the same alphabet and length.
- The Codex one-time code is replaced by `QX7P-K2M9D` (same shape).
- The Codex stderr names the recording home; it is replaced by
  `/tmp/fixture-home`. The warning itself only appears when the home sits under
  `/tmp`; the sidecar uses `/logins`.

## Synthesized (`*.synth.*`)

Post-authentication output cannot be recorded without completing a real login.
These lines are copied from strings inside the same pinned binaries, not
observed from a run:

| File | Source string |
|---|---|
| `claude-2.1.330-success.synth.stdout` | `Login successful.` |
| `claude-2.1.330-code-shape.synth.stderr` | the non-TTY readline answer to a paste without `#` |
| `claude-2.1.330-code-refused.synth.stderr` | the `AuthCodeRefusedError` message (process exits 1) |
| `codex-0.171.0-success.synth.stdout` | `Successfully logged in` |
| `codex-0.171.0-device-disabled.synth.stderr` | `Error logging in: ` + the device-code-disabled message |

The adapters therefore decide success by exit code plus a parsed credential
file, never by matching a synthesized success line.
