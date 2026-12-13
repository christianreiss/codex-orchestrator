# Credential resilience across sessions

This contract applies to cxx 0.8.1 and newer, for `cdx` and `clx`. Grok (`cgx`, cxx 0.9.9+) adds a separate
centrally owned subscription-refresh contract: see [Grok interface](interface-cgx.md).
Canonical credentials remain engine-specific. A transport success alone does
not authorize credential adoption: the server must verify the winning generation.
Publishing the release does not retrofit an already-running older wrapper;
these lifecycle guards take effect when the host updates to 0.8.1 and starts
the new wrapper/worker. Existing native sessions are not force-restarted.

## Session lifecycle

Startup retains the existing auth decision gate, local freshness fallback, and
explicit login/logout handling. A retryable runner or network failure does not
become a definitive invalid-credential verdict. Expired access tokens with live
refresh material are not probed by spending that material; Codex and Claude still
perform their own refresh. Managed Grok receives no refresh token; its external
helper requests generation-aware renewal from the server.

During a managed session, the wrapper checks native credentials every two
seconds and offers new usable generations promptly. A failed unchanged
generation retries after five seconds with exponential backoff capped at one
minute; a newer generation bypasses that backoff. Synchronization starts
immediately, offering unsubmitted local changes first. With local credentials
already bound, canonical retrieval is due every 30 seconds even when bytes are
unchanged, subject to retry backoff.
`/auth` retrieval reads the stored verdict without launching a runner probe.

Unsubmitted local changes are arbitrated before replacement. Verified canonical
responses from store and retrieve can update disk during an active child.
Writes compare the exact observed credential and logout marker: a concurrent
native refresh, manual login, deletion, or logout takes precedence. In-flight
responses cannot recreate a removed file. Atomic replacement does not make the
final file-check-to-rename interval an OS-level compare-and-swap against native
writers that do not participate in the wrapper lock.

Claude sync preserves this host's unrelated native credential entries, including
MCP OAuth state, and never uploads or imports another host's entries. Account
generation tracking ignores MCP-only edits while full-file comparison still
protects concurrent local writes.

Watcher shutdown cancels and drains work before the final upload. Unchanged
credentials skip that upload only when already bound to canonical storage, so
a session launched through offline fallback still retries an unsent login. Final upload
precedes optional native-engine updates. Explicit wrapper updates reconcile
pending native auth before maintenance/re-exec cleanup; failed arbitration stops
the update without initiating a new insecure purge request.

Failed final upload or required write-back is visible and makes an otherwise
successful invocation fail; mid-session and background failures log and retry.
Required insecure-host cleanup remains in force. If the control plane stays
unreachable after bounded retries, remote durability and removal of the final
local credential cannot both be guaranteed: that failure is reported rather
than silently retaining spendable credentials or claiming synchronization.

## Background continuity

On a persistent host the per-user worker handles Codex and Claude independently
(the server renews Grok and Kimi) even
with agent messaging disabled; installation and maintenance ensure it there. From
cxx 0.9.82 no other host runs a worker ([host runtime policy](host-runtime-policy.md)):
a native change made after the last wrapper exits (for example an idle
detached-native credential rotation) is uploaded at the next wrapper run, not
within seconds. Where the worker runs, native changes after a foreground wrapper
exits are uploaded; exact canonical
bindings avoid no-op uploads after worker restarts or another local sync.
Idle propagation uses the internal `auth-upload-auto` path: it respects logout
intent, never downloads credentials, and cannot initiate insecure cleanup of
an unsaved candidate when the upload fails.

The worker also retrieves canonical changes every 30 seconds while an existing
native-child lease proves a managed engine is active. Internal `auth-sync`
rechecks this condition and requires existing usable credentials. It starts no
model, native refresh, settings sync, or update, and cannot recreate auth purged
after the final insecure session. Detached children retaining the inherited
lease are covered. Unwrapped processes or daemons that close that descriptor
retain upload coverage but cannot prove eligibility for background downloads.

The effective `CODEX_HOME` is preserved in service, cron, and session MCP
environments. Custom stores have separate credential-change notices.

## Running-agent notices

Verified adoption during active sync publishes an engine-scoped local notice with an opaque
generation and timestamp, never token material. Each managed session receives
the change separately at a supported boundary:

- Claude: next configured `UserPromptSubmit` hook or agent MCP tool result.
- Codex: next agent MCP tool result.

Both paths share a per-session delivery record. Failed output leaves the notice
pending, and acknowledging an older notice cannot consume a newer generation.
Auth notices do not block Stop hooks, fabricate peer messages, send UNIX reload
signals, or terminate/restart native sessions. Sessions without those integrations
still synchronize credentials but have no in-band agent notification channel.

A notice is not a native reload acknowledgement. Clients may keep a healthy
access token cached and reload disk during refresh or authentication recovery;
an account change or unrecovered failure may require resuming through the wrapper.
A live Claude account switch (cxx 0.9.207) relies on Claude Code re-reading
`.credentials.json` when its mtime changes; the wrapper writes it only at a turn
boundary, after flushing the previous account's rotation. If a client keeps the
old account, resuming through the wrapper remains the fallback.
OpenAI documents automatic refresh during active use in its
[authentication guide](https://learn.chatgpt.com/docs/auth#login-caching).

## Canonical verification and limits

Successful gateway traffic credits only the canonical generation that request
used. Older completions cannot bless replacements, revive failed/superseded
rows, or throttle proof for a newer generation. Runner native credentials carry
no spendable refresh material. Claude debug captures use the same stripped
projection; Codex retains its required empty refresh-token field.

Native refresh spends across separate hosts are not serialized. Two hosts can
still race before the first rotation reaches canonical storage. Faster uploads,
active retrieval, guarded adoption, and background continuity reduce this window;
they do not constitute a distributed refresh lease.

The host that loses such a race heals itself from cxx 0.9.215 on. Claude Code
answers `invalid_grant` by keeping the `claudeAiOauth` block and blanking both
tokens (`accessToken: ""`, `refreshToken: ""`, `expiresAt: 0`). That record is
not a logout, because `/logout` removes the block or the file. A session sync
that finds it does a digest-less retrieve, never a store, and replaces it,
fenced on the exact dead generation, with the bound account's verified canonical.
The canonical must be an OAuth login of the same Claude account whose access
token outlives ten minutes. If it is still the spent pair inside Claude's
refresh window, the sync reports an error and retries with backoff (5 s to 1 min)
until the winning generation arrives. That generation's `auth_changed` push
starts the next pass at once. An explicit logout intent still blocks the write.
Verification uses synthetic
generations and controlled failure/concurrency tests, without deliberately
replaying live fleet refresh tokens.

When no other host won, nothing arrives: the canonical itself was spent or
revoked. The server cannot see that on its own. A Claude login whose access
token expired cannot be probed without spending the shared refresh token, so the
verification worker leaves its last `verified` verdict in place while the login
is idle. From cxx 0.9.218 the wrapper reports it. A dead-token clear that
replaced the canonical the wrapper installed (the generation sidecar binds the
installed native digest to the server's canonical digest) and is at least
60 seconds old becomes one `rejected_canonical` report on the next `/auth`
retrieve or `/sync/bootstrap`: the canonical digest, its `last_refresh` and the
Claude account UUID, never a token. The delay gives a winning host time to
upload, which turns the report `stale`. A deleted file (logout), damaged JSON,
a logout intent or an unbound login is never reported. Each generation is
reported once; the wrapper retries only until the server answers. The server
fails the head only if it is still the account's exact verified head with an
expired access token; then leases skip the account and the Accounts page shows
"Sign-in needed" until a new login is uploaded.

Codex has no equivalent: Codex 0.172.0 leaves `auth.json` byte-identical after
the provider refuses a refresh (`refresh_token_reused`) and only prints a sign-in
hint, so there is no on-disk state the wrapper could report
([Codex contract](interface-cdx.md)).

Kimi (`ckx`) also uses a central sole refresher, with rotating OAuth grants
retained only on the server. Hosts and runner receive access-only projections
in private `KIMI_CODE_HOME` scopes; see [the Kimi contract](interface-ckx.md).
