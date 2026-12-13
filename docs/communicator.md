# CoCo Communicator

## Idle sync scheduling (cxx 0.9.155)

The sync timer and dispatcher use one deterministic plan: deduplicate leases by
native source, retain each private Grok broker's auth state, and select one
content owner per engine/native home. Only that owner's content deadline can
wake the scheduler; every broker retains its own auth deadline. Removing a lease
elects the next live content owner. This prevents an unused private state's zero
content deadline from repeatedly scanning Codex, Claude, Grok and Kimi files while idle.
File-watch fallback, initial-content grace, retry deadlines and draining fences
retain their existing behavior. The fix applies to the loaded communicator,
not merely the installed binary; preserve live sessions and accepted work when
coordinating its retirement or supported handoff.

## Native session statistics (cxx 0.9.156; compact from 0.9.185)

From cxx 0.9.185 the startup boot card carries the communicator state itself: a
`communicator` health dot under SYSTEM and one ACTIVITY line such as
`communicator running · pid 1234 · 3 sessions · 8 leases (codex 2, claude 1)`
(plain form: `communicator | running | pid 1234 | …`). Exit prints the same
compact line. The attachment matrix below is shown only with `--debug`/`--verbose`.

Before 0.9.185, normal cdx/clx/cgx/ckx startup and exit displays printed a Communicator line
with the matrix, also for `cxx codex`, `cxx claude`, `cxx grok`, `cxx kimi` and managed native entrypoints:

```text
cdx communicator: start: already running | pid=1234 | sessions=3 | leases=8
  Attachments by type; columns overlap per launch. ? = unavailable.
  ENGINE | LEASE | AUTH | PROVIDER | SESSION | RECEIVER | OTHER
  -------+-------+------+----------+---------+----------+------
  codex  | 2     | 2    | 2        | 2       | 2        | 0
  claude | 1     | 1    | 1        | 1       | 1        | 0
```

This is the plain form (pipes, logs, `--minimal`). Colour terminals draw the same
table with a dim header and `│`/`┼` rules, the engine name in its accent colour,
right-aligned numbers and dimmed zeros. A row is omitted while every one of its
columns is zero (including `shared` and `unknown`); a table with no rows is not
printed.

`sessions` is the unique authenticated managed-session
count, deduplicating session and receiver streams. `leases` counts local transport
lease streams; neither number is a count of model processes. The matrix counts
attachments, with no row/grand total across overlapping types. LEASE is a general
local sync/transport attachment, AUTH is an auth watcher, PROVIDER is a provider
account state stream, SESSION is a managed lifecycle state stream, RECEIVER is
its receiver state stream and OTHER covers remaining state topics. A lease with
multiple engine scopes is counted once in `shared`; missing engine metadata stays
`unknown`; session and receiver state streams carry the launch engine, so a non-zero
`unknown` row means a stream that really lacks attribution. Engine labels are diagnostic metadata, never an authorization proof.
Only acknowledged, non-stopping state streams appear in the state columns.
Without negotiated state authority those cells display `?`, not zero. Narrow
terminals use named per-engine records instead of wrapping columns. Pipes retain
an aligned ASCII table without color.

Startup says `started for this session` only when the answering owner's PID
matches a process this wrapper actually spawned. Exit reports `owner changed`
when the PID or owner instance differs from the startup sample. The exit sample
is taken before the wrapper process exits, so its own leases may still be included.

Each sample reads only the existing local status endpoint with a 200 ms total
budget. It does not start/stop an owner, join a lease, extend idle lifetime or
contact the API. Failed samples report unknown counts; absent configuration says
`not configured`. Older owners retain their known lease count, with unknown
managed sessions when unavailable and no fabricated matrix. The local status JSON
adds `connection_matrix: {state_available, rows}`; rows carry `engine`, `lease`,
`auth`, `provider`, `session`, `receiver` and `other`. The legacy status wire field
`sessions` still counts transport leases. Heartbeat/API metadata is unchanged.
Silent/skip-boot behavior remains silent; sync/status, helper and machine-protocol
commands do not gain session-statistic banners. Installing a new binary alone
does not upgrade the loaded owner; preserve active sessions during any handoff.

## Pending launch admission (cxx 0.9.156)

The identity gate recovers a pending registration before waiting for control
state, under a 15-second gate budget and an eight-second recovery attempt limit.
Recovery shares the existing single-flight gate and original launch UUID/bridge
credential with heartbeat recovery. Successful heartbeat recovery immediately
opens state instead of sleeping for the normal 15-second heartbeat interval.
A provider never starts until required state and authenticated identity agree.
Permanent registration failures retain their HTTP status and an allowlisted
machine code; response bodies, arbitrary codes and credential-bearing error
text are excluded. Known provider-binding rejections are identified explicitly.
This improves recovery/diagnostics; it does not weaken account binding checks or
promise that an unavailable/overloaded API can admit a launch.

## Sender timing (cxx 0.9.134)

Messaging senders can select `delivery_timing: immediate | after_turn` for
information; default after-turn delivery waits for a native boundary. Explicit
immediate insertion uses a supported non-cancelling native path, preserves current
tools/work, and never grants a parallel work lease. Receivers negotiate capability;
unsupported immediate messages stay queued with a visible reason rather than being
silently retimed. Source changes drive the existing stream, not another SQL or
fixed-interval readiness poll.

Each receiver has a bounded immediate busy-spell budget. Fresh receiver processes
must first observe a fresh idle boundary; in-process reconnects preserve the
budget. Claude hook proof and the final native channel write are ordered by the
local broker. A lost response retains uncertain outcome/timing without retry.
See [the complete timing contract](agent-messaging-timing.md), including expected
turn fencing, Grok interjection admission, older loaded processes and receipts.

cxx 0.9.72 introduces one local communicator per OS user and orchestrator base URL.
It is started lazily by a managed request and shared by Codex, Claude, Grok and Kimi.
Provider inference still uses each native client's original network path.

cxx 0.9.132 applies connection-owned receiver sources before deriving Portal
gates and claim budgets. Disabling Portal clears its local pending gate so an
enabled peer source can continue; enabling another source checks its existing
queue in the same state revision. Directory Remove/Rename events invalidate
local watch coverage, and unused watches are removed. Missing coverage retains
the existing bounded fallback until event watches are installed again.

While an owner drains, overdue sync timers are disarmed rather than spinning.

An exact HTTP 401 `agent_bridge_expired` on the native MCP broker can occur
after a mutation as well as before dispatch. The broker repairs registration
for the next explicit request and returns the original response unchanged;
it never repeats that opaque MCP operation. Terminal authorization failures
and unknown outcomes do not trigger this recovery.

Ended or closing native sessions do not dispatch new broker requests. Terminal
renewal results fence later registrations, including concurrent callers, and
sibling request cancellation retains the terminal cause. Watcher overflow also
wakes local lease observers so a signed sync revocation can hand auth back.
An explicit `agent_messaging_relay_uncertain` refusal uses the existing
30-second, cancelable shut-door retry/reconnect delay. It never transfers or
releases the protected predecessor's accepted work. The refusal is bounded:
every worker process registers with a new instance id, so a predecessor that
died uncleanly never reports its held work itself. Once that exact relay
incarnation has been detached for the owner reconnect grace (5 minutes, as for
resource claims and Git registrations), owner maintenance settles its work
with `relay_instance_lost` (`accepted` becomes `ambiguous`, never replayed;
`leased` work, which was never started, is requeued) and the next 30-second
retry registers. The new worker then sends what the predecessor had finished
but not delivered, from the journal under `~/.cxx/receipts`. The refusal names `relay_id`, `generation` and
`settles_after`. Work held by a receiving session (`session:` lease owner)
settles the same way with `session_holder_lost` once that session ended or was
detached past the grace (cxx/API 0.9.163).

A relay whose owner state stream stays unavailable for one minute, or whose
claim is refused with 401/403, `agent_messaging_relay_detached` or
`agent_messaging_lease_lost`, returns from its state loop and registers again
(cxx 0.9.163). Before, it redialled the revoked registration forever.

cxx 0.9.130 advertises `cache.native_scope_protocol:1` and preserves the paired
`X-Agent-Session-Id` / `X-Agent-Bridge-Token` through cache proofs and scope keys.
Clients route native reads through the existing direct proof bridge before
dispatch when an older owner lacks that capability. Expanded shared-memory and
project reads likewise require the owner's protocol-3 selection capability;
cache protocol 2 alone does not advertise those operations. Missing receipts
after dispatch still fail as unknown outcomes and are never retried.

Native-scoped MCP reads obtain a fresh server identity decision for every read.
Protocol 3 remains a compatible fresh-reply carrier for existing clients, but
neither side grants local response reuse from a host-only content grant. This
preserves bridge expiry, binding and revocation checks. Host-only local content
hits retain their existing behavior; owner-mode authorization remains RAM-based.

For high local `cxx` CPU, inspect the command as well as the executable name:
`__cxx-grok-private-reaper` is a Grok private-directory cleanup helper, separate
from `communicator serve`. cxx 0.9.129 replaces its Linux 100 ms process scans
with kernel process-exit waits; an existing helper needs to exit before the
new implementation applies. Stopping only a verified helper preserves its
private directory and does not stop the native client or communicator.

cxx 0.9.127 sends `ownership_mode: "connection"` when signed configuration
requires a provider attachment. Older configurations retain timed provider
grants. Ordinary HTTP request frames omit unset `stream_id`; the API also
accepts the empty field emitted by cxx 0.9.125.
Server response authorization permits ordinary extensions of an already
admitted insecure-host window, while still rejecting shorter or closed windows
and changed host credentials or IP policy.

An insecure host's window gates state topics (session, relay, receiver, daemon)
and each tunneled route's own policy, never the transport itself: the socket is
admitted and kept on key, status, IP/DNS policy and host expiry alone
(`StreamAuthorization.transport()`), so `/cron/*` can update an insecure host
with no window open. Between 2026-10-24 and 2026-11-04 the socket was closed
silently on a closed window; cxx up to 0.9.123 then answered every cron call
with a local 503 and never updated, which left about 50 insecure hosts on
0.9.123 without claim proof.

## Staged verification and persistent targets

A normal managed launch can reconcile persistent targets from the executable
being run. This includes native entry scripts and the user `cxx-agent.service`
worker; a privileged launch can also replace/restart the system daemon. Running
an unpublished binary from `/tmp` can therefore leave a worker or entry script
pointing at that temporary file even when wrapper publication is held.

Use an isolated test host/user where possible. On an authorized live rollout,
coordinate claims for the affected worker, daemon and native entry directory;
retain staged files until canonical reconciliation is verified. After installing
the published wrapper, run the following from its canonical path for services
already required by signed host policy:

```sh
/usr/local/bin/cxx native-entry install
/usr/local/bin/cxx agent service install
sudo /usr/local/bin/cxx daemon install
```

Check native-entry status, unit `ExecStart`, installed and loaded binary hashes,
and service health. Preserve existing native sessions and accepted work; restart
only the coordinated background services. Then remove staged executables. These
commands are recovery steps, not permission to enable services on another host.

## Host daemon updates (cxx 0.9.252)

The system daemon (`cxx-daemon.service`) runs a root-owned private copy of the
wrapper, `/usr/local/lib/cxx-daemon/cxx`, so a wrapper the daemon account can
write never becomes the code of a root service. A wrapper update reaches that
copy in two separate steps.

**Staging** may happen at any time: the private copy, the unit and
`systemctl daemon-reload`, then the world-readable deployment marker
`/usr/local/lib/cxx-daemon/deployment` (binary digest plus unit). Every file is
replaced by an atomic rename, so a running daemon keeps executing its old inode.

**Activation** is the restart, and it waits until the daemon is idle: no
operation and no peer delivery running. The unit's `KillMode=control-group`
ends every process of the service, so a restart while busy would kill daemon
work.

- A daemon from 0.9.252 checks every minute, and whenever an operation ends,
  whether the deployment marker differs from the one it started with. It
  reacts to the marker, not to the replaced binary, because the marker follows
  `daemon-reload` and a restart for it starts binary and unit together. When it
  is idle it exits non-zero, and the unit's `Restart=on-failure` (in
  every unit cxx has written, 0.9.251 included; the unit text is unchanged)
  starts the staged binary. It records its PID in `~/.cxx/daemon/self-restart`
  so reconciles leave the restart to it. Exits are counted per staged marker
  and starting marker in `~/.cxx/daemon/update-restart`, which a process
  starting at the target removes; after three exits that keep coming back at
  the same marker the daemon stops trying and says so. Restaging A, B, A, B
  restarts each time. A manual `cxx daemon run` never restarts itself.
- An older daemon cannot restart itself. A reconcile restarts it only when its
  state directory shows it idle: no operation journal without a result and no
  peer receipt that is not ready. Otherwise it writes
  `/usr/local/lib/cxx-daemon/restart-pending` and a later sync, cron or launch
  asks again.
  - A journal without a result last written before the running process started
    (`/proc/<pid>/stat`) was left by an earlier process: nothing runs it, and a
    0.9.251 daemon resolves it as "unknown" only once it reaches the server, so
    it does not hold the restart. Journals of the running process always count,
    however old: they are its running operations. Peer receipts need no bound,
    because every daemon start marks the earlier ones ready. When the start
    time cannot be read, every unfinished journal counts.
  - The state is read twice: once to decide, and again right before
    `systemctl restart`, so work accepted while the update was being staged
    and checked is not killed. The daemon is deliberately not paused for the
    check (for example with SIGSTOP): a reconcile that died in between
    (timeout, SIGKILL, OOM, a killed sudo session) would leave it frozen with
    nobody to continue it. What remains is the moment between the second read
    and systemd's stop signal: an operation or peer delivery an old daemon
    accepts in those milliseconds is ended by the restart. It applies only to
    daemons from 0.9.251 or older, so once per host, on the first rollout; a
    daemon from 0.9.252 decides about its own restart under its work lock.
- A stopped service is started at once by root (sync, cron, launch, install).
  An escalated update never starts a stopped service or enables a disabled
  one; it stages the files and the service runs them when the operator starts
  it.
- Until it restarts, a busy daemon keeps its old image, but the operations it
  starts run the staged wrapper: the child is started from the private path,
  which already names the new binary.
- A pending restart is recorded before the first file changes and removed only
  once the service runs the staged deployment, or a daemon that restarts itself
  has it, so a pass that fails half way is retried by the next sync, cron or
  launch.

**Who stages.** A root-run sync, cron or launch (and `sudo cxx daemon install`)
stages directly. An unprivileged run whose wrapper differs from the private copy,
or that finds a pending restart, runs
`sudo -n <wrapper> daemon reconcile --update-only --sha256 <digest>`, the same
non-interactive escalation the wrapper updater uses for root-owned paths. The
root side copies only bytes matching that digest, refreshes only an installed
unit and refuses a changed daemon account: installing the service or changing
its account stays an explicit `sudo cxx daemon install`. It escalates only a
root-owned wrapper in a root-owned directory. Where `sudo -n` needs a password,
refuses the command or is missing, the launch card names the reason once per
pending wrapper version (`~/.cxx/daemon-update.json`); an escalated update that
sudo allowed but that failed is shown each time and retried after an hour.
When it staged the files but an older daemon was busy, it exits 75; the launch
shows that once and escalates again only after 15 minutes, instead of paying
for sudo, a root config fetch and `daemon-reload` on every launch.
A narrow sudoers rule is enough:
`<user> ALL=(root) NOPASSWD: /usr/local/bin/cxx daemon reconcile *`.

Concurrent reconciles (cron and an interactive launch, root and an escalated
user) serialize on the layout lock of the private copy; a reconcile that waits
more than five seconds leaves the work to the one holding it.

A restart also ends a communicator owner that the daemon itself started (only
when no owner was running for its account), since it runs in the same control
group; the next managed call starts a new one. That is unchanged from every
earlier daemon restart, and the idle gate does not wait for that owner's other
clients.

## Warm-cache launches (cxx 0.9.81)

### Local content RAM cache (cxx 0.9.128, protocol 3)

Signed configs select protocol 3 for reported cxx >=0.9.128, protocol 2 for
0.9.122–0.9.127, and protocol 1 for older releases. The new client checks the
owner's `local_content_protocol:3` capability; a busy protocol-2 owner keeps its
native processes and uses the compatibility confirmation path until safe handoff.

An authorized first content read uses `/sync/cache`. The owner verifies the
correlated reply, resource digests and real host/MCP-token expiry, then retains
the complete permitted response in the existing bounded RAM cache. Subsequent
identical valid reads return locally: **no HTTP request or server confirmation**.
The key retains engine, credentials, native home and render context; JSON-RPC
request IDs are rebound for each caller. Concurrent identical misses share a fill.

Public Skills, AGENTS and configuration may use already loaded bytes while
offline, within any actual authorization deadline. Private Knowledge and project
reads require the live coherent connection. New native launches, account grants,
auth uploads, secret disclosure and other privileged actions always require live
authorization. Warm launches can reuse materialized content while performing the
existing auth-only admission; an offline cache never authorizes a new launch.

The existing push stream invalidates affected `skills`, `agents`, `config`,
`knowledge`, `projects` or `policy` scopes. Reconnect and authority changes clear
local responses. An invalidation racing a fill rejects that fill. All response
and resource bytes share the existing 64 MiB / 256-scope budget; no disk cache or
second database is introduced. Owner status exposes `local_hits` alongside the
existing cache counters. Protocol 2 below remains a compatibility contract.

Owner-mode signed configs also select `communicator_state_protocol:1`; the API
honors actual authenticated attachments when an old cached config omitted the
capability declaration. It still refuses detached or wrong-generation execution.

The wrapper uses control state whenever the signed config enables the communicator.
Sessions, receivers, relays, the daemon and provider leases then belong to the owner's
connection, and there is no second mode: if the connected server's `ready` does not
announce `control_state_v1`, each of them ends with "this orchestrator server does not
offer the control-state protocol this cxx needs; update the server". Heartbeats, polling
and timed provider leases are the mode of a host whose signed config has no communicator.
Ordinary tunnelled requests, downloads and self-update do not need control state.

### Server-confirmed RAM cache (cxx 0.9.122, protocol 2)

Signed configs for reported cxx 0.9.122–0.9.127 select
`orchestrator.communicator_cache_protocol: 2`; older callers keep protocol 1.
The protocol-1 description below applies only to those older callers.

Protocol 2 never treats `primed`, a connected socket, a push UUID or a TTL as
permission to serve bytes. Each selected content/auth/Skill read sends
`POST /sync/cache` with a fresh UUID and its known resource revisions. The server
runs the original authorization and read paths, using the authoritative owner RAM snapshot. The legacy unowned test adapter
uses a repeatable-read database snapshot; production reads open no transaction. Credential
exchange and account admission retain their existing transactions and refresh
owners, outside the content snapshot. A bootstrap carries its auth candidate
only once; failure to deliver the subsequent result is an unknown outcome.

The response contains fresh status, quota, account metadata and RPC IDs, plus
resource paths, SHA-256 revisions, expiry bounds and only changed bytes. The
owner reconstructs the response from its private RAM only after verifying this
request's confirmation and every resource digest. Identical bytes do not imply
identical authorization: the server authorizes every read. Requests retain
their credential, engine, account, home and render-context boundaries.

Confirmations apply to one request, with a maximum 30-second processing budget;
they are never reused as read leases. Network time consumes that budget using
the client's monotonic clock, and explicitly expiring auth further shortens
it when those bytes are retained as resources. The deadline is checked again immediately before responding. OAuth bytes
need verified metadata and an explicit future access expiry; opaque/API-key
credentials travel fresh and are not retained. Insecure hosts retain no cached
resource bytes. A verified native refresh package with expired access is fresh
inline response data, never a cache resource. Its expired access timestamp does
not invalidate the live read/admission proof; the existing engine refresh owner
and auth writers still govern its use. Skill MCP caching is limited to `skill_list`, `skill_retrieve`,
`resource_read` of `skill://` URIs and native `resources/read` of those URIs;
arbitrary MCP results, writes and auth uploads are never replayed.

The RAM cache is bounded to 64 MiB and 256 request scopes, starts empty on owner
restart, and stores no new files. Existing native auth/content writers still
maintain their normal files. Push invalidations continue to schedule content
passes, but a lost push cannot authorize stale content. A late response cannot
replace the cache from a newer request. `/_comm/status.cache` reports protocol,
bytes, entries, hits, misses and confirmations without resource bodies.

New protocol-2 native launches refuse failed or skipped content/auth checks,
including the former offline-credential fallback. Existing native processes
are not terminated. An older owner cannot silently satisfy protocol 2: clients
require the owner's confirmation header on successful selected reads.

From cxx 0.9.123, clients inspect `/_comm/status.cache.protocol` before sending
a selected request. If the owner cannot advertise protocol 2, the client obtains
the same correlated proof directly over authenticated HTTPS and reconstructs
the reply with the same hash and expiry checks. This temporary path has its own
bounded, process-local RAM cache. It lets an old owner keep serving existing
native sessions until its normal safe retirement. Writes outside the selected
read set continue through that owner with their original bodies. Non-rewindable
request bodies are classified before dispatch too. A missing receipt after an
application request has already been dispatched is still refused and never
replayed through the direct path. On 0.9.122, an old owner instead needs the
existing owner-update lifecycle before a protocol-2 launch can succeed.

A reachable
HTTPS server may still confirm a read during a WebSocket outage; an unreachable
server cannot. Freshness means the server snapshot used for this request,
not a promise that no change can occur after the snapshot.

### Legacy protocol-1 warm cache

Warm-cache launches have no switch of their own: whenever the transport and
central sync are on, the signed config carries
`orchestrator.communicator_cache_protocol: 1`. (`CXX_COMMUNICATOR_CACHE_ENABLED`
was removed on 2026-10-14; a leftover line in `.env` is ignored.) A launch
loads only what it cannot start without; everything else follows from the
owner. A running owner is current
by construction: pushed invalidations, reconnect resyncs and the five-minute
pass keep each scope's managed content up to date. Only a fresh owner, or a
scope that owner has never synchronized, needs a blocking exchange.

The owner marks a scope (engine + canonical native home, shared by every
session, account and Grok runtime broker on that home) as **primed** once it
completes a content pass. A launch asks with the local `primed` sync
operation, which answers from memory without a worker or gate.

Primed is relative to the newest server invalidation (a pushed `invalidate`
frame or a reconnect, which includes the reconnect after every API deploy):
a scope answers primed only while its newest complete content pass started
after that invalidation. Invalidations re-run content only for scopes with a
live lease, so a scope nobody is attached to stays unprimed until the next
launch or explicit sync performs a full exchange. Explicit `cdx sync` /
`clx sync` (and the post-update pass) never ask: like `cgx sync`, they always
run a content exchange. (Fixed 2026-10-17; earlier owners kept a scope primed
for their whole lifetime, so a host without a live session of an engine kept
pre-deploy content until `CXX_COMMUNICATOR_SYNC=1 cdx sync`.)
- **Primed:** cdx/clx run an auth-only bootstrap (`skip_content`, sent as
  `include_content:false`) and apply no content; cgx sends no content exchange
  at all.
- **Not primed, older owner, or a failed probe:** the launch runs today's full
  bootstrap.

Insecure hosts never use the cache, because their rendered config embeds an
MCP bearer that expires on a timer, not on an event. `status` shows `primed`
per scope.

Content and credential work now use separate scope gates and worker locks
(`sync-<scope>.lock`, `auth-<scope>.lock`). An auth-only bootstrap holds only
the auth lock, so it never waits behind a background content pass. Full
auth-bearing bootstraps and `auth` operations take both, in content-then-auth
order. Grok brokers sharing a home now schedule a single content pass.

The server half keeps "always current" true: every input to the content
renderers emits an event the invalidation filter accepts. This release adds
the missing `agents.stored` when serve mode returns to `latest`, and a
content-relevant `host.updated` when `/cron/report` changes a host's stored
CLI version. Routine reports stay excluded so they cannot loop.

## Launch round trips (cxx 0.9.86)

Each cdx/clx launch still obtains a fresh auth/usage snapshot and a verified
account lease. When the lease confirms the same account and canonical digest
as that launch's valid, verified snapshot, the wrapper reuses the snapshot and
applies quota controls from the newer lease. A changed account or digest,
incomplete metadata, rejected candidate or unverified response retains the
additional account-scoped `/auth` request. This reuse is confined to one launch;
it is independent of managed content caching and never caches auth across launches.

Grok initializes its private runtime from the access-only projection just issued
by `/auth/sessions` when generation, token digest and expiry are present. It uses
the same account, generation, scope, digest, expiry and verification checks as a
later `/auth` response, and records the issued generation before native exec.
Older responses without that metadata still retrieve `/auth`; inconsistent
projections refuse the launch. Refresh ownership remains server-side.

The API reuses version snapshots and wrapper projections within a bootstrap
request. Credential mutations and failed reads invalidate them; the next request
still performs its own refresh.

Identity confirmation and advisory peer discovery run concurrently after bridge
registration. Confirmation still gates native exec and an unavailable discovery
still produces an explicit unavailable snapshot.

## Push-triggered updater (cxx 0.9.81)

`CXX_COMMUNICATOR_UPDATE_ENABLED=true` adds the signed
`orchestrator.communicator_update_protocol: 1` (requires transport). The
server then lists `wrapper_update` in `ready.control` and sends a
payload-free `{type:"update_available"}` on `version.*` events,
`settings.changed` and this host's `host.updated`. A watcher publishes
`version.wrapper_published` when any platform manifest's `current` cxx
release changes. Rollout tooling can publish its own `version.*` event, such
as `version.wrapper_rollout_advanced`. Owners also check on every
(re)connect and on a six-hour backstop.

The frame is only a trigger. The owner's updater takes the target from
`/cron/check`, which applies auto-update, fleet locks and host or rollout
policy. It accepts the target only if the freshly fetched signed config names
the same version and SHA-256, and it refuses downgrades.

1. It prefetches the verified artifact into `~/.cxx/staging/` (0700) right away
   and runs its [self-check](wrapper-v2-architecture.md#updating-cxx-on-a-host).
   A release that cannot serve this host is reported as `failed` with reason
   `self_check_failed`; the installed one stays.
2. It waits until **no agent is running** for the OS user. Every managed
   native launch (local, remote-daemon or legacy) holds its engine's shared
   housekeeping lock for the native child's whole life; the owner's finite
   workers count too.
3. It then applies through the ordinary `cxx update`, which installs from the
   staged copy, updates the provider CLIs and syncs.
4. An on-demand owner retires afterwards, so the next managed call starts the
   new binary. An update installed by anything else (root cron, a shared install
   reporting `requires_root`, an explicit `cxx update`) is caught by the owner's
   replaced-executable check described under the local lease lifecycle.

A shared or root-owned install is left to root and reports `requires_root`.
A transient apply failure, such as the cron coordinator holding the
maintenance lease, keeps the staged target and retries after two minutes. The
target is dropped after five consecutive failures. The updater checks
through the owner's anchor engine, so if that engine is fleet-suspended it
reports `idle` (`check_failed`) until the next trigger.
With the capability signed, scheduled cron ticks defer the wrapper swap and
provider pointer switch while agents run; explicit `cxx update` is never
deferred.

`status` reports `update.state`: `current`, `idle` (with a reason), `staged`,
`waiting_for_quiet` (with an `agents` count), `applying`, `applied`,
`requires_root` or `failed`. `doctor` fails on `failed`.

## API level and server minimum (pending release)

Every cxx binary carries a compile-time protocol level, `communicator.APIVersion`
(currently `1`). It is an integer independent of the cxx release number and rises only
when the wire contract between cxx and the orchestrator changes incompatibly. The binary
sends it as `X-Cxx-Api: <int>` on every request to the orchestrator (persona clients,
signed-config refresh, artifact downloads, the communicator's WebSocket upgrade and its
direct reads, the agent daemon, portal, transfers, housekeeping). The `hello` frame carries
it as `api_version`.

Since 2026-12-12 the server ignores unknown fields in `hello`, `capabilities`, `heartbeat`
(including its scope and auth objects), `terminate_ack`, request envelopes and `state_*`
frames with their volatile updates. Known fields are still checked, and a wrong value or a
failed authorization still closes the connection.

The server may declare two top-level integers, `api_version` (its current level, S) and
`min_api` (the effective minimum, M), in `/versions`, the
communicator `ready` frame and its `heartbeat`/`pong` acknowledgements. They are
additive: an absent field means nothing happens (fail open). Values are parsed
tolerantly; strings, fractions, negatives, `null` and values above 2^20 count as absent,
and a malformed value never fails a frame or drops the control connection. `ready`
replaces the owner's view (a server without the fields clears a stale minimum);
acknowledgements only refine it. Any change wakes the updater.

| This binary (C) | Behaviour |
| --- | --- |
| C < M | **Immediate.** The updater checks right away, installs the newest cxx the host's `/cron/check` offers and the signed config names (same digest verification, staging and `cxx update` as above) and replaces the owner without waiting for agents to go offline. |
| M <= C < S | **Queued.** The ordinary check runs; the update is staged and applied only once no agent is online, through the same quiet gate as every pushed update. |
| C >= S | Nothing. |

The immediate replacement is the one deliberate exception to "a version mismatch alone
never stops sessions": it is logged to `serve.log` as an operator-requested exception
with the number of agents online. It stays graceful: an on-demand owner closes admission,
grants in-flight finite work the bounded terminate drain and exits; lease holders redial
and start the installed binary. A
shared or root-owned install still reports `requires_root`.

An immediate attempt that cannot raise the level backs off exponentially (1 minute,
doubling, capped at 1 hour) and logs one actionable line per period: nothing newer is
offered (`no_newer_release`, the server demands a level no published binary has), the
check, prefetch, install or handoff failed, the install is shared (`requires_root`), or
an earlier owner on the same binary already installed and retired without changing it
(`update_did_not_take_effect`). The attempt is recorded in `~/.cxx/api-update.json`
(0600) before it is applied, so owners restarted on the same binary (idle exit, the
replacement itself) start inside the backoff instead of re-applying; a different binary,
config or minimum starts fresh, and a satisfied minimum deletes the record. Nothing is
downloaded without a strictly newer signed target.

`status` carries `api`: `version` (C), `server_version` (S), `min_api` (M), `state`
(`unknown` while the server declares nothing, `current`, `update_queued`,
`update_required`, `backoff`) and, in `backoff`, `next_attempt`, `reason` and `remedy`.
`doctor` fails only on `backoff`; `update_required` (being handled) and `update_queued`
inform. The Codex and Claude engine doctors append the declared levels from `/versions`
to their API row and warn below the minimum.

The policy runs inside the push-triggered updater, so it is enforced only where the
signed `orchestrator.communicator_update_protocol: 1` is present; without it the owner
still reports `api`, and the scheduled cron update path is unchanged.

## Operation

Enable `CXX_COMMUNICATOR_ENABLED=true` in the API environment and recreate the API.
The signed wrapper config then includes `orchestrator.communicator_protocol: 1`.
Old wrappers ignore this optional field. Managed MCP rendering changes to
`cxx communicator mcp <engine>` only once that engine reports a cxx release
version of 0.9.71 or newer. The reported string has to match a bakery release
(optional leading `v`, optional prerelease or build). A date-versioned shell
wrapper such as `2025.11.03` or `2025.11.3`, `dev`, and any other non-release
stay on the HTTPS MCP endpoint. `v0.1.0` is a real version and stays on HTTPS
because it is older than 0.9.71. Existing tool names, arguments, results and engine-specific MCP credentials
remain intact. With the capability off, the stdio adapter uses the ordinary HTTPS
MCP endpoint.

Every config-backed engine command binds its verified selected config before
creating control clients, including commands outside the native lifecycle.
From cxx 0.9.78 this also covers Codex and Claude after expired-config recovery
or custom `--config` selection; Grok already binds at that boundary. The one
signed-config repair read can run before an owner exists, but subsequent auth
and control requests use the communicator whenever the recovered config enables it.

`cxx communicator status` reports protocol, version, PID, transport leases,
known managed sessions and unidentified transport leases. `transport_leases` counts
local lease streams; legacy `sessions` retains that wire meaning for compatibility.
`managed_sessions` deduplicates session and receiver state streams by authenticated
session ID, and is `null` without a connected control-state authority. It counts
observed managed sessions, not legacy/unmanaged clients. Existing lease streams
carry no native identity, so `anonymous_transport_leases` reports those unidentified
transports separately; it never estimates a unique user or agent count. The same
fields reach the admin communicator view through heartbeat metadata. Status also reports
forwarded/coalesced requests, last sync, connection error and the `api` level block
(see API level and server minimum above). `connected` is
the control transport (authenticated with the signed host key) and
`sync_scopes[].auth.state` is provider-auth synchronization; neither proves that
managed MCP calls are accepted, because each forwarded `/mcp` frame carries the
native client's own bearer and is judged per frame. `mcp` reports what forwarded
MCP calls experienced: `state` (`unknown` before the first call, `ok`,
`unauthorized` while the newest answer was 401/403, `failing` for another error
status), `last_status`, `last_at`, `last_ok_at` and `last_failure`
(`status`, bounded machine `code`, `at`; never a body or credential). `doctor` returns
nonzero when an enabled communicator is absent or `mcp.state` is `unauthorized`. When the wrapper refuses the local socket
(for example a leaked `XDG_RUNTIME_DIR=/run/user/0` that is not private to the user), the line for that
server carries `"error"` with the refusal instead of an empty `"socket"`, and `doctor` fails. Status
always prints at least one line: an owner that cannot be reached, answers non-200 or
returns no JSON gets `"running":false` with `"error"`, the searched `"runtime_dir"` and its
`"runtime_dir_source"` (`XDG_RUNTIME_DIR`, `logind` or `tmp`); with the `tmp` fallback (for
example `sudo` without `XDG_RUNTIME_DIR` and no `/run/user/<uid>`) a `"hint"` names the
`XDG_RUNTIME_DIR` to retry with. From cxx 0.9.107, when the owner's `version` is a release older
than the `cxx` running `status`/`doctor`, its line also carries `"stale_owner":
{"current_version", "remedy"}`: allow native
sessions and finite work to finish so the replaced-executable quiet gate below
can retire it. If an older owner remains, coordinate its restart only after
verifying there are no native sessions or in-flight work across the whole owner.
A version mismatch alone does not establish that stopping it is safe. This is a warning; it does not make
`doctor` fail. From cxx 0.9.222 an on-demand owner hands itself over (see "Owner
handover" below), so its `stale_owner` remedy says so and carries `handover_due_by`
instead of asking to end sessions; only an owner whose handover is suppressed
(`handover_suppressed` with the reason) keeps the old remedy and warning. From cxx 0.9.220, `stale_owner` of an on-demand owner that reports
`executable_replaced` also says how long it has been stale: `since` (RFC 3339),
`since_source`, `stale_seconds` and `stale_for` (for example `1d 7h`). `since_source`
is `owner` when the owner reports `executable_replaced_at` itself, and
`installed_binary_mtime` otherwise: an owner that predates that field is exactly the
one that cannot be asked for it, so status uses the modification time of the `cxx`
running it (the newest install) as a lower bound, and the text says "at least". Without
a readable or plausible time the four fields are omitted; nothing is estimated for an
owner whose executable was not replaced. `retire_blocked_by.native_sessions`
repeats the engines the owner named. After one hour the entry carries `long_stale: true`
and `warning`, one sentence naming the owner PID, both versions, the duration, what
keeps the owner from retiring and the safe remedy (end those native sessions; the owner
then retires by itself within about a minute). `status` and `doctor` print the same
sentence on stderr as `communicator: warning: …`; stdout stays one JSON line per server
and the exit status is unchanged, because the owner keeps working. The host's Operations tab shows
live server connections and their users, versions and sync timestamps.

From cxx 0.9.220 an owner's status also carries `started_at` (process start). While
the control connection is down it carries `disconnected_since`, `last_attempt_at` and
`failed_attempts` beside `last_error`; they disappear with the next connection.

The Unix socket lives in a mode-0700 directory below `XDG_RUNTIME_DIR`. When a
launcher drops that variable (Codex MCP servers, cron), the user's logind
`/run/user/<uid>` directory is used if present, otherwise a private
`/tmp/cxx-<uid>` directory, so every process elects the same owner. A runtime root
deep enough that the socket would exceed the platform's own `sun_path` limit (107 bytes on
Linux, 103 on macOS and the BSDs) falls back to `/tmp/cxx-<uid>`, independent of `TMPDIR`;
that fallback directory is keyed by the resolved scope as well as the server, so two
distinct deep scopes (isolated runs, harnesses) never share an owner, fence or credentials,
and one scope always maps to one path. An unsafe root is refused. The owner's startup
errors go to `serve.log` in that directory; the part written during the failed attempt is
shown, bounded to 400 printable characters on one line, in the error a managed command
prints. Socket mode is 0600. A filesystem lock elects
one owner; only that owner removes a stale socket. No TCP listener is exposed.

Each server (and each deep scope) gets its own `cxx-comm-<hash>` directory. From cxx
0.9.143, resolving a socket also sweeps that runtime root at most once an hour (a
`.cxx-comm-sweep` stamp; one stat otherwise; at most 256 candidates a pass): a
directory is removed only when it is private and this user's, unchanged for an hour,
holds nothing but lock files, sockets and logs, every lock in it (`owner.lock`,
`sync-*.lock`, `auth-*.lock`) can be taken and no socket in it answers. The sweep holds
those locks while it renames the directory to `.cxx-comm-reap-*` and then deletes it;
the next user re-creates the directory. A lock acquisition that opened a file the sweep
then unlinked notices that the path names a different file and opens it again, so two
holders never split one lock (feedback 3e2df8d1: 558 abandoned directories, about 70 a
day). Every process also sweeps the short root `/tmp/cxx-<uid>`, which deep scopes
use. Go test binaries never sweep automatically.
Each process holds a local streaming lease; a surviving client restarts a crashed
owner. The last lease starts a five-minute idle period, after which the owner
closes its socket and exits (the next managed call starts a new one). Status checks do not
extend it. A connected persistent host daemon holds a lease too.
A long-running client (a session's supervising wrapper and its agent broker, a
`communicator mcp` server) resolves the socket at start and re-resolves it whenever a
dial fails, the same way it first did (live owner record, then the runtime root above).
When a replacement owner binds in a different root, for example after `/run/user/<uid>`
appears or after a self-update moves an owner from `/tmp/cxx-<uid>`, the client follows
it on its next call. It also waits for an owner it starts itself at that fresh path. A
session started on 0.9.90 or earlier still keeps its original path and needs a restart.

Because a lease (agent worker, host daemon, native launch) blocks that idle exit,
an on-demand owner also watches its own executable. When any `cxx update` (cron,
explicit or the updater) renames a different file over the path the owner started
from, `status` reports `executable_replaced: true`. Once no request, shared call,
sync worker or scope pass is in flight and no native agent runs for the OS user
(the updater's quiet gate, probed at most every 30 s), the owner closes admission,
drains in-flight work for up to the terminate bound and exits. Lease holders redial
and start the installed binary; a request refused while draining is a definitive
"not sent". From cxx 0.9.220 a
replaced owner that has to wait also reports `executable_replaced_at` (when it first
saw the replacement, to the five-second supervise tick) and, after a failed quiet
probe, `retire_blocked_by: {"native_sessions": [engines], "checked_at"}` with the
engines `agentquiet.Busy` listed.

The quiet gate is per OS user, not per owner: `agentquiet.Busy` probes the
`.cxx-housekeeping.lock` of all four engines, plus `.cgx-sessions.lock` for Grok. On a workstation where some managed
Codex or Claude session is always running, a replaced on-demand owner therefore never
retires; it keeps serving its clients and starts its workers from the installed path,
that is from the newer binary (observed 2026-10-28 on a workstation host: a 0.9.127 owner,
three days old, `executable_replaced: true` with five leased sessions, while a running
`clx` session held the Claude lock). This is deliberate and unchanged: retiring under live sessions would force
them onto a newer binary mid-session. Orchestrator feedback a9762f0e (2026-11-27, a
0.9.209 owner outliving the 0.9.213 and 0.9.215 installs under a permanent `clx` and
`cdx`) asked for a handoff while sessions run. It was declined: an owner exit drops
every state stream, lease and receiver attachment of sessions that an older `cxx`
started and hands them to a newer owner. That recovery is covered by tests against a
simulated API only, and the report of a live session that stopped taking calls after
such a disruption (feedback 86c4ccc0) is still unexplained. The gate therefore stays,
and the wait is made visible instead: `stale_owner` says how long, and after an hour
`status` and `doctor` warn (see above). Remedy: let those sessions end; the owner then
retires by itself within about a minute.

**Owner handover (cxx 0.9.222).** The wait above did not hold up: on a workstation host
(2026-11-29) a 0.9.215 owner kept serving auth sync, provider leases, their state
streams and the account-switch routes for hours under 0.9.220 installed, so fixes that
lived in the owner never ran. A replaced on-demand owner now hands over while native
sessions run. 30 s after it first saw the replacement it waits only for a quiet moment
of its own work (no request, shared call, sync worker, scope pass or accepted remote
execution in flight) and then closes admission, drains and exits as above. Past a
10-minute bound it hands over anyway, with the existing bounded terminate drain. The
clients recover exactly as after a crash, a console terminate or the below-minimum
`RetireNow`. Lease and state clients redial every 1–5 s, and `DialState` starts the
installed binary. The server keeps a connection-owned provider lease for 5 minutes
without an attachment and accepts the re-attach from any owner of the same host.
Receivers reconnect with a fresh epoch. A launch whose first provider attachment falls
into the drain retries it for up to 10 s instead of failing with "provider owner
attachment required". A live or bounded handover happens at most once per installed
binary and owner namespace. It is recorded (mode 0600) in `~/.cxx/owner-handover/`
before the owner stops. A successor that still reads as replaced against the same
install keeps the fully quiet gate, so a handover that did not take effect cannot loop.
An unreadable or unwritable record keeps that gate too. `status` reports
`handover_due_by`, or `handover_suppressed` with the reason. The owner lock still
elects a single owner. This reverses the decision on feedback a9762f0e above. The
recovery path it relies on is the one every crash already takes, and the alternative
was owners that never retire. The targeted terminate from the console stops
the owner at once and is safe only after verifying that there are no native sessions or
in-flight work across the whole owner. Grok sessions
hold the housekeeping lock only while cgx sets up the private runtime
(`grok.NewRuntime` releases it); their lifetime lease is `~/.grok/.cgx-sessions.lock`
(shared, duplicated into the native child). Before this was fixed the gate did not
probe it and reported Grok as quiet under a running session (orchestrator feedback
a7f31331); `agentquiet.Busy` now also takes an exclusive, non-creating probe of that
lease (`sessionguard.GrokSessionActive`) and lists `grok` while it is held. `cgx login`
holds the same lease while it runs and therefore also counts as busy. Only a held
flock counts: a leftover lease file of any age, a runtime directory or a dead
session never blocks the gate. Orphaned Grok leaders hold neither lock after a clean
cgx exit (cgx unlocks the shared open file description) and never close the gate;
they are removed by the Grok orphan reaper (`docs/interface-cgx.md` → Orphan
reaper), which runs from the maintenance tick and is not itself deferred by the
gate. A wrapper killed without unlocking leaves the lease held for as long as a
child that inherited it lives: that is a live holder by design, and it clears when
the process exits. The gate cannot import the reaper's process-identity checks
(`internal/grokreap` depends on `agentquiet` through `internal/grok`), so it
deliberately decides by the lock alone.

From cxx 0.9.77, reconnect and owner replacement are independent of the engine
whose config first started the owner. If that file is missing, invalid, suspended
or disables the transport, another signed config from active sync scopes or the
user's Codex/Claude/Grok/Kimi config paths can supply transport policy. Candidates must
match the original host ID, FQDN and server URL. HTTPS transfers use the selected
policy as well. Only an explicit verified rollback permits HTTPS fallback; missing
files and foreign configs do not.

A symlinked, missing or non-0700 logind directory is never trusted. An explicit
custom `XDG_RUNTIME_DIR` is a deliberately separate namespace (isolated tests,
containers) with its own owner and fences. Upgrading from a release before 0.9.75 does
not move an existing owner: a `/tmp/cxx-<uid>` owner started by an older Codex
MCP adapter keeps serving the processes already attached to it. Owners before
0.9.75 also never exit when idle, so that stray owner outlives its last client.
After installing 0.9.75, end or restart the Codex sessions started before the
update, then stop the leftover owner: `ss -xlp | grep "/tmp/cxx-$(id -u)/cxx-comm"`
names its PID, and with no clients attached it holds no work. Afterwards only the
`/run/user/<uid>` socket should remain listening.

## Data and auth ownership

Session brokers still bind requests to their existing agent/session capabilities.
The communicator does not combine identities, account assignments, delivery claims
or native process ownership. Existing auth generation locks, logout intent,
account leases, runner validation and per-engine refresh rules remain in force.
Grok retains centrally refreshed auth and access-only runtime projections.

Read coalescing only joins concurrent byte-identical content requests, including
their credentials, engine and home. It never caches arbitrary MCP results or
replays auth uploads. Account/session admission and freshness checks remain
individual operations where their authorization requires it.

Managed content sync runs once per registered engine/home scope after push
invalidation, after reconnect, when a lease registers a scope that is new to
the owner, and every five minutes while clients are attached. An additional
lease on an already-registered scope does not force a pass. A scheduled pass is
skipped when a complete bootstrap or content worker for that scope started after
the newest server invalidation (a pushed `invalidate` frame or a reconnect,
stamped on arrival) and less than five minutes ago, so a launch's own bootstrap
satisfies the scope's initial pass instead of being followed by an identical
exchange. A first connection is not an invalidation, a new scope's first
scheduled pass waits 1.5 s so the session that opened it runs first, and explicit
syncs, `auth` operations and bootstraps that carry auth always run.
Passes the owner's own scheduler starts (the periodic auth resync and its error
retries, scheduled content passes) send `X-Cxx-Unattended: 1` from the worker,
since no caller waits on them. On an insecure host with a closed window the
server answers such a request `423 insecure_pending` without opening an approval
request; launches and explicit syncs stay attended and still open one
(since cxx 0.9.167).
It invokes the existing headless sync machinery with concurrent sync explicitly
enabled, preserving each scope's environment and signed config path. Scope
registrations are removed when their last client lease closes. Files update
atomically using the existing writers. Native settings that are only read at
startup become effective on the next launch.

### Content-change notices (cxx 0.9.96)

A running model loaded its instructions and Skill list at startup, so a pushed
content pass alone never reaches it. Every `bootstrap`, `content` and `skills`
worker therefore digests the files it may rewrite before and after the pass,
per kind:

| Kind | Codex | Claude | Grok | Kimi |
|---|---|---|---|---|
| `instructions` | `$CODEX_HOME/AGENTS.md` | `~/.claude/CLAUDE.md` | `$GROK_HOME/AGENTS.md` | `$KIMI_CODE_HOME/AGENTS.md` (base home before private launch copy) |
| `skills` | `/skills` fingerprint (`skills-digest`) | `/skills` fingerprint (`clx-skills-digest`) + `~/.claude/skills` | `~/.cgx/state/skills.json` | `~/.ckx/state/skills.json` |
| `config` | `config.toml` | `settings.json`, `agents/`, `commands/`, `output-styles/` | `config.toml` | `config.toml` and `mcp.json` |

When any digest moved, the worker publishes one opaque generation under
`~/.cache/codex-orchestrator/content-notices/<engine>-<scope>` (the
`authnotice` mechanism, without content). Host maintenance removes the
per-session files of either mailbox a week after that session's last notice;
a notice itself expires after a day. Claude content passes now also refresh
the `/skills` fingerprint, because MCP-served Skills leave no file behind.
`~/.claude.json` is not digested: Claude Code rewrites it on its own.

Delivery uses the same boundaries as credential notices: the next managed agent
MCP tool result for all engines, and the Claude `UserPromptSubmit` hook. Each
session gets a generation once. The notice includes the generation SHA-256 and
a short summary of the changed categories with each category's SHA-256. Its
ledger retains category fingerprints in a digest-only companion file while
keeping its generation file compatible with older consumers, so a later
settings-only change does not repeat advice for instructions or Skills the
session was already told about.
It is told to re-read the instructions file, to
call `skill_list` again (Grok: re-read `~/.grok/skills`), and that config changes
apply on the next launch. A session primes its ledger when its broker starts, so
content it launched with never triggers a notice. A newer generation that lands
before a session read the previous one keeps the earlier kinds. Notices expire
after 24 hours and never signal, restart or count as native adoption.

Idle hosts have no owner to receive the push once the on-demand owner idles out.
They converge at the next launch or nightly `cxx cron run --due`.

## Protocol and failure handling

`GET /host/communicator/connect` upgrades to WebSocket protocol 1, authenticated
with the host key and the existing IP policy. Every frame still performs fresh
authorization. Its host row, API kill switch and inherited reverse-DNS default
come from one database admission snapshot; the latter is evaluated at that
snapshot rather than after any IP-binding write. Compiled query plans retain no
credentials or result rows, and the 15-second connection recheck remains active.
A `hello` identifies protocol,
username and cxx version. UUID-correlated `request`/response frames preserve HTTP
method, relative path, permitted headers, status and base64 body. Account lease
acquisition and heartbeat/release (`/auth/sessions` and its two lifecycle routes),
the account pool read `GET /auth/accounts` and the live switch routes
`/auth/sessions/switch-request`, `/auth/sessions/switch` and (cxx 0.9.216)
`/auth/sessions/pause` use the same transport and retain their engine/session
identities. The snapshot of a lease's `provider` state stream carries
`pause: {round, deadline, ready}` (`null` outside a pause round): the server's
request to that one session to hold itself for an account switch
(`docs/interface-clx.md` → Pause, switch, resume). From cxx 0.9.222 a Claude switch is
normally written mid-turn without any hold (`docs/interface-clx.md` → Mid-turn switch), and it
sends nothing new through the owner either. Its fallback, a forced boundary (`docs/interface-clx.md` → Forced boundaries), is local: it uses only the hook gate files and
`force.lock` in the scope's marker directory and sends nothing new through the owner; a
lease-less Claude launch that joins the pool later acquires its lease through
`/auth/sessions` like any launch. The wrapper's managed route inventory
(`routes.go`) and `communicatorPathAllowed` must stay identical; a unit test
compares them. The dispatcher
runs requests through the existing Fastify routes and hooks with the verified
remote address. It rejects admin/provider routes, path traversal, recursive
transports, forwarding headers, cookies and replacement host credentials.
The server also refuses, before dispatch, every route the owner sends over its own HTTPS
stream (wrapper artifacts under `/wrapper/v2/bin/`, `/wrapper/v2/download*`,
`/wrapper/download*`, any `/download` or `/attachments/` path, watchdog and connect
paths) on every equivalent path form, so the router never buffers a binary or attachment
for a control frame. One frame is answered rather than refused: cxx 0.9.71–0.9.74 owners
route only paths containing `/download` or `/attachments/` (or ending in `/stream`) to HTTPS,
so their self-update `GET /wrapper/v2/bin/cxx/{os-arch}/v{version}/cxx` arrives
as a frame, and those owners have no fallback for a refusal. The server answers exactly that
`GET` (no query, strict segments) with a 307 to the relative
`../../../../download/cxx/{os-arch}/v{version}/cxx`, which resolves on the same
origin and base-URL prefix to the exact-version `/wrapper/v2/download/...` alias. The updater
follows it through the same owner (keeping `X-API-Key`, since the host is unchanged), the
owner fetches it over direct HTTPS, and the updater's SHA-256 check against the cron-supplied
digest is unchanged, so the redirect cannot substitute a different binary. Path checks use the pathname the router dispatches, so a trailing slash cannot
reach a denied stream or skip MCP credential pinning. A malformed or disallowed
request frame gets its own `400 communicator_invalid_request` reply; only an
authorization failure closes the shared connection. A `host.*` event that
names a numeric `id` or `host_id` invalidates only that host's connection.
Events with no host id still reach every connection. A reply above 11 MiB, or
whose whole encoded frame (base64 body, headers, JSON) exceeds 15 MiB in UTF-8 wire bytes, is answered for
that request only and the socket stays open: `502 communicator_response_too_large` for a
repeatable read, `409 communicator_outcome_unknown` for anything that may have changed
state, since the operation has already run. The same rule covers a fault after the
request was handed to the router (a write is reported as unknown, never as a retryable
5xx) and topology bookkeeping can no longer replace the reply of a request that already
ran. From cxx 0.9.75 the local owner retries an idempotent read once on its HTTPS transfer.
POST bootstrap qualifies only with explicit `include_auth:false`, no auth candidate
and no session admission. Completed operations that cannot safely be repeated,
including auth stores and MCP calls, return `409 communicator_outcome_unknown`
to prevent existing client retry loops from replaying them. The local allow-list strips
trailing slashes the same way the API router does.

From cxx 0.9.78, the MCP stdio adapter accepts a correlated response only when
exactly one of `result` and `error` is present. A lone `result: null` is valid.
An error must be an object with an integer `code` and a string `message`;
null errors, missing fields, and contradictory envelopes return the existing unknown-outcome error with the
original request ID instead of forwarding an ambiguous result.
The stdio writer also preserves JSON numbers without passing them through
`float64`, so large integer IDs stay correlated in single and batch replies.

Remote control of the owner process is negotiated, so old servers and old owners
never meet a frame or a field they do not know. A server that can stop an owner
lists `control: ["terminate", "owner_identity"]` in its `ready` frame:
`terminate` offers the stop, `owner_identity` says the server accepts the owner's
process identity and aims a stop at exactly one process. An owner that sees
`terminate` alone (a server that predates owner identity, whose `capabilities`
schema rejects unknown fields) sends only the legacy fields (`type`, `terminate`,
`pid`, `started_at`), says `terminate: false`, and ignores `terminate` frames from
that server, so the console offers no stop for it and disconnect keeps working. An
owner that sees neither token sends nothing. Only with both tokens does the owner send one
`capabilities` frame (`terminate`, `pid`, `started_at`, `instance_id`, `runtime_id`), and only then does it honour
`{type: "terminate", request_id, reason, owner_instance_id}`. The command is aimed at
one process: `owner_instance_id` must equal the `instance_id` that owner announced, and
a command for any other process is answered `terminate_ack` with `accepted: false,
reason: "owner_mismatch"` and acted on by no one. The server likewise refuses an
acknowledgement whose `instance_id` is not the process it addressed, and does not offer
the control to an owner that announced no `instance_id`. An accepted command is answered
`terminate_ack` (`request_id`, `instance_id`, `accepted`, `reason`, `pid`) within a
bounded write (two seconds), a repeat of the same `request_id` is answered again but
acted on once, and from that moment the owner admits no new local work (new requests
get `503`; `/_comm/status` keeps answering). In-flight local requests are given up to
three seconds to finish, the acknowledgement is allowed to leave the socket, and the
owner ends through the same path as an idle exit (HTTP server, lock and socket closed). The
`pid` and start time are the owner's own account; the server cannot observe them.
`instance_id` is a UUID the owner generates at start, so the same value on a later
connection proves the same process dialled again. `runtime_id` is a hash of the owner's
local socket path, so the same value means the same local namespace is served: a
different process announcing the runtime of a disconnected owner is its replacement,
while owners in separate runtime roots (which can coexist for one OS user) differ.
Heartbeats report local client count and last successful synchronization every
15 seconds. Server content invalidations contain only an event ID, never admin
payloads or credentials. A multiplexed `daemon` channel reuses the existing
host-daemon protocol and durable work semantics. A stalled daemon stream detaches
independently; admission of its replacement waits until the previous remote
disconnect has been sent. Delayed cleanup cannot detach a replacement, and other
engines continue using the control connection during the handoff.
Downloads, large attachments and long-lived watchdog streams
use separate HTTPS transfers owned by the communicator. Cron checks and sync
status use the shared control connection. Signed wrapper config
refresh also remains available over HTTPS for capability rollback.

From cxx 0.9.74, independent HTTPS transfers and signed fallback enforce the
same managed route inventory and host-key binding as control frames. Watchdog
streams remain supported. Cookies, forwarding headers and caller replacement
host keys are removed; engine and session credentials are retained. Large MCP
uploads carry `X-Cxx-Communicator: 1`; the MCP endpoint checks the bearer against
the accompanying host key and rejects foreign hosts or operator credentials.
Reconnect also replaces the owner's transfer configuration with the verified
signed head, so rotated host keys and TLS policy apply to HTTPS transfers.
An enabled signed capability also fails closed when local socket setup is
unsafe or unavailable; a runtime-directory error never enables direct HTTPS.
The only exception is the self-repair path: when no local owner can be started
or reached, `GET` of the signed `/wrapper/v2/config` (signature-verified) and of wrapper
binary downloads, including the bakery's `/wrapper/v2/bin/...` URLs
(digest-verified), use direct HTTPS, so a broken owner
can still learn a capability rollback and install a fixed release. HTTPS
transfers never wait for the control connection to reconnect. `POST /cron/check`, the
update probe that names that release, also goes over direct HTTPS when no owner can be
started or reached, or when the owner answers `503 communicator_unavailable` (control
channel down or refused); repeating it is harmless, and its body is replayed only when
the request can rebuild it. A credential verdict (`401`/`403` with
`X-Cxx-Communicator-Refusal`) is returned as is. Without this a server that refused the
channel turned every nightly update into a local 503 (2026-10-24 to 2026-11-04, ~50
insecure hosts on cxx 0.9.123); wrappers before this release keep that behaviour, so the
server must keep the transport open for every wrapper version in the fleet.

`POST /claude/banked-resets/report` (cxx 0.9.226) is newer than owners that keep
running an old binary while the user's native sessions run. Such an owner refuses
it locally with a plain `403 communicator route forbidden` (no
`X-Cxx-Communicator-Refusal`), which proves nothing reached the server, and since
cxx 0.9.227 the wrapper then sends that one idempotent report over direct HTTPS. A
server 403 (a JSON verdict such as `host_*` or `engine_disabled`) and every other
path keep the owner's answer.

From cxx 0.9.203, startup recovery fetches the signed config and verified wrapper
download directly from the HTTPS origin, even if a local owner is running.
Expired config renewal and maintenance assignment discovery use the same direct
config route. The foreground recovery probe goes directly to `/cron/check`
with `probe: true`. This keeps the update channel independent of the owner and
surfaces its underlying TLS error when unavailable. See
[startup update recovery](interface-cdx.md#startup-update-recovery).

From cxx 0.9.204, an error generated during strict cache admission may carry
an optional `error.cause` with a fixed connectivity category, such as
`tls_unknown_authority`. The wrapper uses it for the terminal diagnostic.
The HTTP status and `error.code` still control retry and admission, including
`409 communicator_outcome_unknown` for unconfirmed requests.

When the server refuses the WebSocket upgrade, the owner asks once more outside the
WebSocket library and records the server's own verdict in `last_error` (for example
`communicator handshake rejected: HTTP 401 ip_mismatch (API key not allowed from this
IP)`), and local `503 communicator_unavailable` replies carry that text in `message`, so a
wrapper prints the same actionable diagnosis it would over direct HTTPS (an IP binding
to release, a revoked key, the capability switched off) instead of "API offline".
From cxx 0.9.220 a `503 communicator_unavailable` for a request that never reached the
control channel also carries a top-level `connection` object beside `error`:
`cause` (`handshake_rejected`, `handshake_timeout`, `connection_lost`, `owner_stopping`,
`communicator_disabled`, or one of the connection causes above such as
`dns_lookup_failed`, `connection_refused`, `timeout`; omitted when the failure is not
recognized), `handshake_http_status` (only for `handshake_rejected`),
`disconnected_since`, `last_attempt_at` and `failed_attempts`. It holds no text: the
`message` can contain the first bytes of a proxy's error page, `connection` cannot. An
unknown outcome (409) never carries it.
The connection dial, like every wrapper call to the orchestrator, tries IPv4 first and then
IPv6 alone. Under a deadline (the owner's 20-second dial) the IPv4 attempt gets at most half
of it, so an A lookup that hangs for an AAAA-only orchestrator name no longer starves the
IPv6 attempt: `cause` and `last_error` name that attempt's failing layer (for example
`timeout` on a broken IPv6 route) instead of `dns_lookup_failed` with
`lookup <host>: i/o timeout`. When the IPv6 attempt finds no address, the IPv4 failure is
reported.

A refusal that is a verdict on the host's own credentials keeps its status: `401`
(`missing_api_key`, `invalid_api_key`, `ip_mismatch`, `reverse_dns_failed`, `host_expired`) and
`403 host_<status>` are returned for a request that never reached the control channel with the
server's own status and body, as direct HTTPS answered every route. The wrappers' clients return a
4xx at once (no retry) and classify it as a verdict (a Grok session whose refresh gets a `401`
ends, exactly as before the communicator); a `503` they retry for about a second and bridge with
cached auth. Everything that is the channel being unavailable stays the retryable
`503 communicator_unavailable`: `403 communicator_disabled`, the `api_disabled` kill switch, 5xx,
a timeout, a dropped connection. The verdict describes only the last connection attempt; the next
attempt that succeeds or fails for another reason clears it, and an unknown outcome (`409`) is
never rewritten into a credential verdict. The local reply carries `X-Cxx-Communicator-Refusal:
handshake`. The host-daemon channel is unaffected in behaviour: its WebSocket client reports every
refused upgrade as "bad status" whatever the code, and the daemon retries with backoff either way
(as it did over direct HTTPS), so there the verdict only reaches diagnostics.

Every reconnect draws its delay at random from a window that doubles with each failure and
starts over once a connection has held for 30 seconds (`internal/backoff`). A server that
stops drops all hosts in the same instant; the draw brings them back spread out. The control
connection starts with a window of 3 s and grows to 30 s. State streams (2 s to 15 s),
receivers (5 s to 20 s), relays and the host daemon (5 s to 60 s) have their own windows. A
`Retry-After` from the server is the earliest moment of the next attempt, at most five
minutes away.

A request that finds the connection just lost waits for the first redial, at most 3 s away.
Later it never sits through the backoff: it asks the connect loop to redial at
once and waits for that one attempt. State streams wait for a redial but never ask for one.
An attempt may take at most 10 s for the very first connect of a cold owner
and 3 s for a redial after the connection was lost. Both end inside the 15 s deadline of the
credential sync worker (a worker killed while its request still waits would never learn that
nothing was sent) and are shared by all requests during one attempt, so against a hung API
only the first call of a command pays the budget and the next ones fail at once. A request
whose connection already ended before it was written is also answered `503` (provably
not sent), and a worker whose request never left cleans up its write-ahead credential marker
(only a delivered, unanswered upload keeps it); a frame that was written and then lost stays `409` outcome unknown. A refused
connection fails in milliseconds, so during an outage the request gets
`503 communicator_unavailable` promptly (a definitive "not sent", never "outcome
unknown"), exactly as direct HTTPS would refuse, and the first request after the server
returns reconnects immediately instead of failing out the rest of the backoff. A failure
from the last second is reported without redialling, so a command's many calls do not each
dial. No pending-auth marker is left behind. Pending writes
whose replies are lost return `communicator_outcome_unknown` with HTTP 409 so
existing retry loops do not repeat them. Durable message claim IDs and explicit
work outcomes keep their existing retry contracts. A failed connection alone
never enables transport downgrade: HTTPS fallback requires a verified signed
config disabling the capability. Native clients survive connection/owner loss.

From cxx 0.9.74, the MCP stdio adapter retains this distinction in JSON-RPC
error data (`code`, `http_status`, `outcome_unknown`) and keeps the original request
ID. Unknown outcomes instruct the caller to verify the result before retrying with
the original idempotency or claim identifiers. Incomplete or miscorrelated replies
also return a correlated unknown-outcome error. From cxx 0.9.91 the data also carries
`retryable`. A local `503 communicator_unavailable` sets it to true for a request
that never reached the control channel and says the request was not sent.
From cxx 0.9.220 that answer also says why and since when, so a caller can tell a
deploy's 502 from a lasting outage and decide between waiting and isolating
(feedback 34e0c74b: three `git_join` calls answered only "reconnecting" for minutes
while the handshake was refused with HTTP 502). The established sentence is followed
by, for example, "Cause: the orchestrator currently answers the communicator handshake
with HTTP 502 (its API is restarting or not reachable behind its proxy, as during a
deploy); disconnected since 2026-11-28T16:06:02Z, last attempt 2026-11-28T16:09:58Z,
14 failed attempts. The communicator keeps retrying on its own; `cxx communicator
status` shows the current state." and the data gains `cause`,
`handshake_http_status`, `disconnected_since`, `last_attempt_at` and
`failed_attempts`. `code`, `http_status`, `outcome_unknown` and `retryable` are
unchanged. The adapter forwards only the owner's `connection` values after validating
each (an allowlisted cause, a status from 100 to 599, RFC 3339 timestamps, a bounded
counter) and writes the sentence from fixed wording; the owner's `message` is never
shown to the model. An owner older than 0.9.220 sends no `connection` object: the
adapter then recognizes the owner's fixed phrases at the start of `message`
(including the three status digits of a refused handshake), so the cause is named
there too, without timing. An outage it cannot classify keeps the plain sentence.
A gateway failure (HTTP 502, 503 or 504) also sets it for the existing MCP
content-read allowlist, including `skill_list`, `skill_retrieve` and `skill://`
resource reads. For a mixed batch, this hint applies to the individual read.
From cxx 0.9.234 the same read hint covers HTTP 401 `agent_bridge_expired`: in a
receiver session the native broker renews the expired bridge credential for the
next call, so exactly one call fails while its neighbours succeed. A write keeps
`retryable: false`, because the bridge proof is also checked after a mutation
committed. Every other refusal now names the validated status and code in the
message, for example "CoCo request rejected (HTTP 403, communicator_request_failed)."
(`communicator_request_failed` means the upstream sent no valid code), instead of
the fixed "CoCo communicator unavailable or request rejected": native clients show
only the message, not `error.data` (feedback 1d99901b). The read hint names them too.
Every tool takes the same `POST /mcp` path, so a short redial window can fail one
call while neighbouring calls succeed. The caller decides whether to retry.
The server serves at most 128 request frames at once per control connection and
refuses one more with HTTP 429 `communicator_busy` before authorization and
dispatch. That happens mostly right after a reconnect, when every request that
waited for the connection is sent at once beside the receivers' delivery
long-polls. From cxx 0.9.234 the refusal carries a JSON body with that code and
`Retry-After: 1`. An owner rebuilds both from the frame's `error` field when an
older server sent an empty body, so every local consumer sees the code. The
adapter then sets `retryable: true` for any request, read or write, keeps
`outcome_unknown: false`, says the request was not sent, and adds
`retry_after_seconds` (the server's delta-seconds `Retry-After`, bounded to
1–60, default 1). The native session broker passes that one header through.
A 429 without that code keeps `retryable: false`. Bounded `claims/status`
renewal retries also cover the busy refusal (feedback 13757944).
Error conversion omits upstream bodies and credentials. The adapter performs no
automatic replay.
An oversized reply rejected after dispatch also carries `outcome_unknown: true`:
the route may already have committed its effects before the frame limit was
checked. The bounded `communicator_response_too_large` code remains available
for diagnosis.

The adapter forwards JSON-RPC batches (MCP 2025-03-26, which the API advertises)
as one request and writes the server's array reply. Notifications in a batch get
no reply, and an all-notification batch writes nothing. If the reply is lost,
malformed or misses a request, each request gets its own unknown-outcome error.
An unparsable line gets `-32700` with id null, and a JSON value that is neither
an object nor a non-empty array gets `-32600`; neither ends the session. Input
the API answers with an id null `-32600` (invalid batch members, objects without
`jsonrpc` or `method`) gets that answer even when nothing else in the line
expects a reply; valid notifications stay silent. On SIGTERM or interrupt the adapter stops reading stdin even if the
native client keeps it open, reports any in-flight request as an unknown
outcome, releases its owner lease and exits. It waits at most three seconds for
those replies, so a client that has stopped reading stdout cannot keep it alive;
a signal after stdin has closed gets the same bound. Replies are relayed as
compacted raw JSON, never re-encoded, so request IDs keep their exact value.

Request correlation compares JSON ID values rather than serialized spellings,
including escaped strings and equivalent numbers. Distinct large integer IDs
remain separate. Grok readiness treats a transport's unknown-outcome 409 as
retryable uncertainty, preserving the native process; authoritative auth and
account-session revocations retain their existing termination behavior.

`GET /admin/communicators` is admin-session gated and returns the live connections
for the API process. This deployment uses one API instance; its connection view
and invalidation bus are process-local. Restart recovery re-fetches authoritative
content and reuses the existing durable message queues.

## Live topology and control

The console's **Live Topology** page (`GET /admin/topology`) draws the server, the
communicators connected to it and the agent sessions each one carries. The view is
the connection set of the API process that answers, never a fleet-wide inference.
Communicator labels show the full FQDN, without a username prefix or hostname
shortening, and retain any runtime suffix used to distinguish connections.
The ring and connection line of a communicator show its health.

Connection lines keep their screen width while zooming: 4 px from server to
communicator, 3 px to carried agents and 2.5 px to direct agents. Selecting a path
adds 1 px of emphasis; status colors and dashed patterns distinguish link states.

A session is shown under a communicator only on evidence: the API answered a
`/host/agent-sessions/<id>/…` request for it (or its registration) below status 400
over that socket, which proves the session's bridge token authenticated on that
host's key through that connection. Evidence older than the presence window (45 s by
default) marks the link quiet, and a session with none hangs off the server with
unknown parentage. That edge is not evidence of a direct connection: the graph
also retains offline, unended session records, and process-local request evidence
does not survive an API restart. Host, OS user and engine are never used to pick a parent, because one user
may run several communicators in separate runtime roots and a session may talk to the
server directly. After a communicator reconnects, its sessions are re-attributed as
each next sends a qualifying request. An idle or offline session has no guaranteed
15-second re-attribution deadline.

Clouds are presentation only and require the same project and exact working
directory on the same machine. Host membership alone never creates a cloud;
separate worktrees stay separate even in the same project. Legacy Host or Project
+ Host preferences migrate to Same project + directory. Project chats keep their
full room membership; singleton directory groups have no outline. Multi-agent
contours avoid unrelated node bodies, measured SVG labels and independent groups. They are
hidden during node motion and recalculated after positions and font metrics settle.
An obstacle can separate an outline into several pieces. If no outline can retain
every member with clearance, or the sampling budget is exceeded, omit it and show
an explanation; group chats and the equivalent list remain available.

The graph separately offers **Host chats** for host rooms with more than one
member. Opening one reuses the scope conversation and sends to the complete host
room across projects/directories, not the filtered graph subset. The shortcuts
remain available with clouds set to None and do not generate host envelopes.

`POST /admin/communicators/{id}/disconnect` closes exactly one connection (WebSocket
close code 4001) and answers `closed` once the socket's close handler has run, or
`requested` when nothing has confirmed it. It is a transport reset, not a process
kill: the owner keeps running and redials within 1–30 s, requests in flight on that
socket finish as `communicator_outcome_unknown`, and no session is stopped or
replayed. Sessions are stopped through their own contracts: cooperative close
(`POST /admin/agent-sessions/{id}/close`), ending the server-side record
(`…/close/force`, which does not signal the process) and, only for sessions a host
daemon launched, a daemon stop (`POST /admin/daemon-sessions/{id}/stop`). Managed native launches from cxx 0.9.85 also support the identity-bound native stop (`POST /admin/agent-sessions/{id}/stop`) described below.
`POST /admin/communicators/{id}/terminate` asks the owner *process* to stop, for an owner that
announced the capability above, and says only what the server observed: `acknowledged_closed`
(the addressed process acknowledged, then its connection closed), `acknowledged` (acknowledged,
connection still open when the wait ended), `refused` (declined, or the acknowledgement came from
another process) and `unacknowledged` (nothing answered; the connection is left alone). None of
these is a process exit: the server has no way to observe the process, and the console says so.
Exit is verified where the process runs (the owner's lock and socket are released and its pid is
gone). One `client_message_id` runs once even when two requests arrive together; the second
receives the first's outcome with `replayed: true`. A surviving client restarts a new owner, which
describes itself with a different pid and `instance_id`.

The page links a disconnected connection to a later one only on that identity: `same_process`
(the same `instance_id` dialled again) or `same_runtime` (a different process announcing the
same `runtime_id`, with the same host and OS user). A connection from the same host and user
without a matching identity is listed as an unverified candidate, never as a successor,
because separate runtime roots can host distinct owners for one user; an owner that predates
the identity fields can only ever produce candidates. Every
control requires `agent_portal.manage` (or `agent_messaging.manage` for the daemon
stop), which stay enforced under `compatible` authorization.

## API level and minimum

The communicator has an integer API level of its own, separate from the cxx
release number. The server states two integers, named exactly `api_version`
(the level it speaks) and `min_api` (the effective minimum), at the top level of
the unauthenticated `GET /versions`, the `ready` frame of
the control socket and its `pong` and `heartbeat` replies. Absent fields mean an
older server and are harmless. Wire shape and operator control are in
`docs/interface-api.md` (Communicator API level).

A client compares its own built-in level with what it reads:

| Client level | Meaning | Client action |
| --- | --- | --- |
| below `min_api` | too old to be served well | update immediately |
| at least `min_api`, below `api_version` | works, but a newer level exists | update queued until no agents are online |
| at or above `api_version` | current | nothing |

The server only advertises. It never rejects, delays or blocks a client for being
below the minimum, and authentication is unchanged; the client self-updates
through its normal signed-binary path. The client states its own level with
`X-Cxx-Api: <integer>` on every wrapper and communicator request and as
`api_version` in the `hello` frame. The server keeps these in process memory (per
host and per live connection) so `GET /admin/communicator/api-version` and
Settings > Host agent rollout can show how many hosts are below the minimum and below
the current level. This applies identically to the Codex, Claude, Grok and Kimi
personas, since they share one binary. An operator can raise the minimum without a
deploy (`POST /admin/communicator/api-version`, `1 <= min_api <= api_version`);
the change publishes `settings.changed`, which already sends connected
communicators a policy invalidation (and the payload-free `update_available`
trigger when push updates are enabled).

## Emergency bypass (cxx 0.9.141)

`cxx emergency <engine>` never touches the communicator. It is intercepted
before `communicator.Configure`, takes no sync job, lease, auth session or
housekeeping gate, and replaces the process with the native CLI, so a wedged
communicator, journal or lease cannot block it. It is available only on hosts
whose verified signed config says `host.secure=true`. See
[Emergency mode](interface-cdx.md#emergency-mode-cxx-09141).

## Rollout and checks

Which cxx release a host's signed config and `/cron/check` name is subject to the
staged cxx rollout when `CXX_WRAPPER_ROLLOUT_ENABLED` is on: a host joins a new
release at its canary or wave stage, not at publish time. See
[wrapper-v2-architecture.md](wrapper-v2-architecture.md#staged-rollout-canary-and-waves).

Keep the server capability off while deploying the compatible server and wrapper.
Then enable it, sync clients and validate mixed-engine concurrency, server
reconnect, local crash recovery, auth isolation and push propagation. Existing
sessions keep their original transport until their supervising wrapper restarts.
Disable the flag and refresh signed configs to roll back the transport; retain
the previous API image and wrapper release for a full rollback.

Tests cover route/header isolation and policy revocation, concurrent request
routing, identical-read coalescing, unknown write outcomes, signed engine
selection, and six real MCP processes across all four engines reconnecting after
both remote disconnect and local owner crash.

## Persona links (cxx 0.9.222)

The authoritative assignment refresh (cron run, maintenance forced by engine drift,
including a launch refused with host-scope `engine_disabled`, and `cxx update`)
reconciles the persona links in the canonical cxx directory and in every PATH directory
that already holds one of this cxx's links. Missing links for assigned engines are
created first: relative `cxx` beside the artifact, the absolute canonical path elsewhere,
staged and renamed into place only while the name is free. Links for engines the server
explicitly reported as not assigned are then removed, and only when they are symlinks
resolving to this cxx. Foreign files, other targets, and suspended or unprobed engines are
never touched. A directory the process cannot write is skipped silently at runtime (no
sudo). `cxx doctor` (from the newest signed config on disk, no API) and the engine
doctors report the remaining drift as a "Persona links" warning with the repair
commands. Windows has no persona links. (2026-11-29: a lab host kept a stale `cdx` and
got no `clx` after its engines changed from Codex to Claude.)

## Central sync ownership (cxx 0.9.73)

`CXX_COMMUNICATOR_SYNC_ENABLED=true`, together with the transport flag, adds the
signed `orchestrator.communicator_sync_protocol: 1` capability. Roll out the
compatible API and wrapper before enabling it. An older owner keeps new clients on the legacy sync lifecycle until it is
replaced with the new communicator; native sessions are not restarted. Older wrappers retain their existing lifecycle.

Startup bootstrap, explicit sync, skill probes and pushed content converge through
finite `communicator-worker` operations. These reuse the existing per-engine
writers without entering persona startup, installers, cron or service setup.
Content refresh also fetches and verifies the signed wrapper configuration over
the shared transport and persists it under the existing config lock. The
worker holds a short native-home fence; identical concurrent content operations
share their result, while different homes and engines can progress independently.
The broad session-lifetime content gate no longer applies to managed sync.
`--allow-concurrent-sync` remains accepted for legacy compatibility.

Each active auth scope registers its existing account and session identifiers.
The communicator watches native credential directories (including atomic rename),
with a two-second rescan and a thirty-second server reconciliation backstop. One
live session supplies the account binding for a shared credential source. Native
changes use existing upload/runner validation and generation arbitration; verified
server changes use existing compare-and-write guards. Missing files, partial
writes, explicit logout, account binding and insecure-host cleanup retain their
previous meaning. Finalization and legacy fallback take the same short worker
fence. No automatic login, provider refresh owner transfer or native restart is
introduced.

Grok keeps its private runtime and request-time external auth accessor. The
communicator schedules the existing broker's readiness check; fetching a newer
head does not rewrite the native access cache or claim that the native process
has used it. Canonical refresh remains server-owned, and native runtime credentials
are never uploaded as a new login.

Canonical head changes emit metadata after commit. Connections learn account
subscriptions from successful authorized auth responses; otherwise an opaque auth
invalidation requests reconciliation. Credentials still travel through the existing
authorized auth routes. Auth events do not schedule unrelated content synchronization.
The event bus remains process-local; reconnect and periodic reconciliation repair
missed events.

An account-targeted `auth_changed` frame resynchronizes every auth scope of the
engine that a registered job names with that account, or that has not reported an
account yet. A native home shares one credentials file and one scope across all of
its leases. A lease registered before a live switch still names the previous
account and may be the job the scheduler elected. Before cxx 0.9.215 that stale job
alone decided the match, so the push for the account every session was now bound to
was dropped. The worker now reports the account it actually synchronized
(`account_id` in the sync result, resolved from the current binding) and the scope
shows that account.

Worker auth transactions keep a mode-0600 digest-only pending marker in the native
home. A crashed worker or unknown write outcome requires verified readback before
reoffering that generation. An exact verified credential pair can be acknowledged
without replay; unresolved outcomes remain visible and preserve local credentials.
The marker contains no credential bytes. A new native generation is independent.
A verified readback of the exact credential pair acknowledges the interrupted upload.
If that readback instead supplies a strictly newer verified head for the same account
and engine, Codex and Claude adopt it through their existing exact-generation session
writer. A concurrent native change, logout or deletion wins; recovery never retries the
upload. The result is reported as adoption, not upload acknowledgement. The pending
marker is removed only after successful reconciliation and only while it still names
the interrupted generation. A crash before marker cleanup can be reconciled again.
An older or equal-but-different head, missing verification, or a changed account/session
remains unresolved and refuses launch with the marker's explicit diagnostic. Timestamp
comparison alone never authorizes re-offering a local credential or deleting its marker.
The launch diagnostic says the same: it never reads "compare, then delete the marker". It
names the marker, explains that differing digests or timestamps do not settle an upload that may
have been committed and replaced since, and offers re-authentication (`cdx login` / `clx login`,
which replaces the local credential through the normal flow) or an explicit operator decision after
verifying that the credential kept is the intended one for the account, without printing
credentials. There is no force-clear command. A stale marker with a differing server head still
needs that operator decision; the clearer message is not automatic recovery.

From cxx 0.9.221 the marker means only what it says: an upload that may have been
offered. The worker still writes it before every auth-capable pass, but removes it after
a pass whose result carries `no_auth_candidate` (the persona proved that nothing was
offered for that generation), whatever the outcome; until then an error without an HTTP
status counted as an unknown upload even on a retrieve-only exchange, and the marker
outlived every later pass. Claude sets the flag for a session sync that stayed a
retrieve, and for every pass over Claude Code's dead-token clear, which is never a
candidate: a marker naming that clear skips the read-back and runs the heal, and the
in-process gates ignore it (see `docs/interface-clx.md`). From cxx 0.9.222 Codex sets the
flag too: a pass sent an auth store exactly when `SessionAuthSyncResult.Offered` is true,
so a retrieve-only pass that failed (an unverified head, a transport error on the
retrieve) settles its marker instead of blocking every later launch and post-run upload.
A pass that failed before any network call (FQDN guard, client, path, foreign account
directory) reports it for Codex and Claude.

Also from cxx 0.9.222 a marker that names the current, still usable generation which the
server already held (Codex: the canonical-generation ledger; Claude: `generation.json`
bound to a canonical digest) records no upload that could lose a credential. Markers
that cxx 0.9.220 left behind over usable credentials are exactly these. The worker runs
such a pass as a regular one and reports `pending_resolved`, and the in-process gates
(session sync, idle and post-run upload, non-managed bootstrap) no longer refuse over
it. A read-back that finds the server holding exactly the local credentials, verified,
or that adopts a verified newer head, also reports `pending_resolved` (with
`no_auth_candidate`), so it settles even when the acknowledgement is held (logout
intent) or a bootstrap pass reports another error. The worker judges a
`pending_resolved` pass like one without a marker. An upload offered in that pass whose
outcome is unknown still keeps the marker, as does an unlisted generation whose
read-back shows another, older, equal-but-different or unverified head, a changed
binding, or an invalid marker. The ledger and `generation.json` are written from server
responses only, so neither can mark a never-uploaded generation as server-known.

A worker result may also carry `retry_at_ms` (Unix ms): after a failed
auth pass the scheduler runs the next one at the earlier of that deadline (never closer
than one second) and its backoff step. Claude uses it to send a rejected-canonical report
as soon as it falls due.

For an unresolved conflict, `cdx auth-reconcile` and `clx auth-reconcile` perform
an explicit direct account-scoped readback (using the signed config's existing
API key and TLS/CA policy) and print metadata only: server, engine, local and
pending SHA256 generations, account/session binding, verified canonical digest
and generation, and the conflict reason. The command has a 15-second network
and lock deadline. It does not start an owner or run startup content sync, maintenance, upload,
provider refresh or account-lease acquisition. Without an active native child,
an inherited session ID is omitted, so an expired lease does not prevent the
same account's readback. An active invalid session binding is reported precisely;
no replacement account is silently reserved.
Readback and local native files are limited to 1 MiB. An oversized response is
rejected in full; a valid JSON prefix cannot be accepted by truncating its tail.

`auth-reconcile --accept-server` is an explicit choice to adopt that account's
verified server credentials, including an older or equal-but-different head.
It requires a stable positive account binding, an existing pending marker and
local auth generation, no logout intent, and no active native child. A unique
0600 copy of the exact observed native bytes is saved and synced beneath the
native auth directory's private `auth-recovery-backups/` directory before the
existing guarded writer is called. A native change/deletion/logout during the
readback or after backup wins. A changed marker is retained: cleanup compares its
exact bytes after a successful write, while holding the same transaction fence
as background workers. Success says **adopted server credentials**, never that
the interrupted upload was acknowledged. Backups remain available for deliberate
local recovery; restoring one is not permission to replay the interrupted upload.

Credential adoption with a persistent backup is limited to secure hosts. An
insecure signed config or a readback reporting an insecure host refuses retention;
inspection still works. Unverified or missing server credentials, changed or
absent account binding, missing local credentials and logout intent remain fenced
with diagnostics. Adoption performs no cross-account switch or implicit logout recovery; a
live Claude account switch is a separate, server-requested flow (`account_switch` frame, see
`docs/interface-clx.md` → Multiple provider accounts). On all four engines the pushed frame makes
a running session fetch the switch directive at once instead of with its next regular heartbeat.
Grok rejects this command explicitly: subscription credentials are server-owned.

Malformed pending markers, including valid JSON without a lower-case SHA256
generation, remain fenced rather than looking absent. The fence survives a
signed rollback to legacy transport; changing transport does not prove the
previous store failed. A verified identical Claude readback also supports an
older API's `digest` field when `canonical_digest` is absent.
Automatic idle uploads also take the recovery transaction fence and check the
pending marker before any store, including after a signed transport rollback.
An unresolved candidate is never reoffered by `auth-upload-auto`.

Local `status`/`doctor` and the host Operations panel show content failures and
per-scope auth progress. Server confirmation, local writes and native adoption are
separate: a local write reports native adoption as unconfirmed. Native processes
do not provide an adoption acknowledgement, so this is an observation limit,
not a pending job or a failed sync. Older owners' `pending` reports are displayed
with the same explanation. Model-facing notices
are informational and never count as technical adoption acknowledgements. Detailed
worker errors remain on the protected local socket; heartbeats carry bounded
metadata only. `doctor` fails for a disconnected owner or failed synchronization.

For rollback, disable the sync capability and refresh the signed engine configs.
The communicator stops scheduling that auth scope, drains accepted work and sends
an explicit local handoff. Its supervising wrapper resumes the existing auth
watcher without restarting the native process. Short file fences also protect a
new legacy invocation during the transition. Content workers remain side-effect
limited, and transport rollback keeps its independent signed-capability rule.

Regression coverage includes real daemon/worker processes, thirty concurrent
content callers, ten auth consumers per source, native atomic rotation, server
push, signed handoff, lost-acknowledgement readback, logout/CAS preservation and
Grok readiness without token issuance or refresh ownership changes. All process
fixtures use isolated HOME and runtime directories.

### First-sync capabilities

Starting with cxx 0.9.79, Codex, Claude, Grok and Kimi HTTP clients send
`X-Wrapper-Version` from the running binary, including finite workers. The API
uses it only for the selected engine's config-rendering capabilities, so a fresh
installation can receive the stdio MCP adapter before its first version report.
The signed config's target version does not stand in for the running version.
Older clients without the header retain the stored-version behavior; old and
non-release callers still fail the existing communicator version gate.

## Topology workspace and native stops (0.9.85)

The topology inspector opens technical fields on demand. Chat and Spawn reuse the Clients workspace; filters and collapsing change only presentation and never infer a parent. Color represents connection health.

Native-session process stop is a separate session-bridge protocol, not a communicator terminate frame. It binds to the wrapper's random process instance and the session binding generation and uses the negotiated state stream independently of model turns (only captured legacy processes retain polling during drain). Only the process-owning supervisor signals the native child (TERM, then KILL after five seconds). A communicator restart cannot retarget a stop. The wrapper's exit receipt is distinct from a transport close or a server-side record close. See the API contract for receipt and recovery semantics.


### Coordinated owner cutover: active legacy processes

From cxx 0.9.126, relay registration advertises `control_state_protocol: 1`
when the signed communicator configuration enables it. Such relays require the
state stream and do not fall back to HTTP polling when the local endpoint fails.
Older detached relays can make authenticated empty waits, without discovering
or claiming work, so reconnect errors do not cause repeated registration writes.

A coordinated owner cutover preserves already running native processes. The new owner captures an explicit boot manifest of their existing session, native instance, receiver, and already accepted claim identities. Legacy heartbeats renew only volatile drain credentials for those captured identities. They do not create WebSocket presence, replace a native instance, accept an old unaccepted offer, or acquire new work. A receiver may reconnect only for the same captured native transcript and binding. Security policy, host credential, engine eligibility, fixed session expiry, explicit exit, and revocation continue to fence the drain. An expired bootstrap credential requires authenticated host recovery for that same lifecycle.

Pre-cutover timed provider account leases are a bounded compatibility exception: their old processes continue the existing durable expiry renewal until release or expiry. They are not silently upgraded, and historical expired rows are never revived. The owner drain diagnostic `legacy_timed_provider` counts the unexpired timed cohort; `legacy_sessions` and `legacy_relays` count captured lifecycle records. Report legacy traffic separately from the negotiated protocol cohort. Universal zero idle SQL cannot be claimed while timed legacy provider renewals remain; negotiated connection-owned Codex, Claude, Grok, and Kimi idle traffic must independently produce zero SQL.

Managed host MCP calls use the session's private Unix broker to inject authenticated native session headers. Bridge credentials remain in the broker, never in model-visible tool arguments. The server validates the session against the authenticated host and engine before exposing the native principal to board/resource operations. Requests without native proof retain ordinary host tools but cannot claim native-owned work.


### Communicator-owned local stream liveness

With `communicator_state_liveness_v1` in `ready.control`, a communicator may send
`capabilities.state_liveness: "communicator"`. Only the server's
`state_liveness_ready` acknowledgement enables local handling. The server then
stops its per-stream ping loop. The communicator's existing 15-second transport
ticker sends local Unix-socket pings, consumes their pongs locally, and reports
only attachment closure upstream on failure. Native clients retain their
45-second read deadline, so a stalled communicator cannot preserve stale local
authority. The parent connection keeps its existing 45/50-second failure bounds;
security deadlines and revocation notifications remain independent.

Older communicators and standalone state streams retain server ping/pong.

A new client requests `authorization_refresh: 1` in the `state_open` payload.
A server that supports it sends authorization-only changes as `state_ping` with
the current stream ID, owner epoch and business revision. Its payload contains
exactly `ownership_mode: "connection"`, `server_time` and
a finite `authorization_deadline`. Removing the deadline requires a full revision.
A compact refresh requires no
acknowledgement. It updates the local expiry without waking watchers or
reapplying watchdog, receiver or session state. A bare liveness ping still
requires a pong and cannot renew authorization. A business change sends a new
revision and wakes consumers.

Clients enforce expiry on the socket read and on access to the snapshot. They
close on expired authority, malformed or replayed refreshes, or a changed
stream, epoch or revision on a refresh. The server time on each refresh must
advance. The client uses monotonic elapsed time locally, so delayed frames
cannot stretch the same deadline. The per-session receiver broker passes its
client's opt-in upstream and forwards accepted frames in order. Older brokers,
clients and servers keep their existing full-delta renewal path.
The shared protocol applies equally to Codex, Claude, Grok, and Kimi; transport
liveness does not prove task progress or successful execution.


### Communication acknowledgement ambiguity (0.9.133)

Peer acceptance and native exposure are separate phases. Unconfirmed acceptance
remains tracked under its original claim during reconnect; informational auto
release, `agent_listen` and work result handling cannot complete an unexposed
delivery. Exact acknowledgement reconciliation precedes the first native send.
Unknown native submission is never repeated. No additional idle network poll or
background SQL loop is introduced; reconciliation runs only for pending admission.
Process loss retains the server's unknown/ambiguous outcome rather than inventing
completion or resubmitting the work.

## Resource claim reconnect waiting (cxx 0.9.147)

The MCP claim client bridges a temporary native-attachment reconnect gap by
retrying only the private broker's explicit pre-dispatch rejection, for at most
two minutes and for acquire within its 25-second call budget. From cxx 0.9.234 an
acquire still refused when that budget ends, and an `agent_list` refused before
dispatch, return a typed `retryable`/`not_sent` error with the validated outage
fields; the broker keeps the owner's `connection` object for it. From cxx 0.9.240
`quota_get` does the same, so a quota read during an API restart says it was not
sent and may be retried, with the outage fields, instead of a bare
`communicator_unavailable`. It never bypasses the live proof fence or replays an unknown write.
This does not remove API cutover downtime or hot-update running MCP clients.
See [scope coordination](agent-coordination.md#claim-reconnect-waiting-cxx-09147).

### Kimi wrapper auth projection

The `kimi` / `ckx` scope follows the same server-owned provider readiness path
as Grok. Its broker is wrapper-local readiness IPC; Kimi itself reads
`$KIMI_CODE_HOME/credentials/kimi-code.json`. A successful readiness pass rewrites
that access-only file whenever the canonical head changes. The projection has
an empty refresh token and zero expiry fields, so native never refreshes it.
The communicator transports `KIMI_CODE_HOME` / `CKX_CONFIG_PATH` as scope inputs
and strips `CXX_KIMI_*` launch identity from its background environment.
Kimi receiver delivery uses `UserPromptSubmit` and `Stop` hooks, not a Grok
leader process. Session history stays in the durable home while credentials
and receiver configuration live in a private managed home.

Kimi links its durable session tree and append-only `session_index.jsonl` into the private
home. Its root `projects.json` uses native atomic replacement, so the lifetime cleaner
merges that catalog into the durable home after the native process exits, preserving
other sessions' projects. Credentials are removed before catalog recovery; a failed
recovery retains only the catalog for the next maintenance sweep.

## Fourth-engine contract: Kimi Code

Kimi (`ENGINE_KIMI`, `ckx`) participates in the same fleet assignment, master
switch, accounts, signed cxx configuration, sync, MCP, Skills, memory, secrets,
portal, daemon, Wake and reboot surfaces. Native transport and auth remain
engine-specific: `kimi-hooks-v1` has no idle push; the server alone refreshes
OAuth and hosts use access-only private `KIMI_CODE_HOME` projections. Headless
prompts are limited to 100000 UTF-8 bytes. Kimi headless plan starts are
explicitly rejected because `-p` cannot combine with `--plan`.
`/kimi/v1` is opt-in (off by default); native stream-json exposes neither token
usage nor stop reason. See [the ckx contract](interface-ckx.md) for the hook
lifecycle, launch identity, scoped credential and inference-only gateway agent.
