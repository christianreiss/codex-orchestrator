# Authoritative control-plane owner

The API owns current orchestration state for one MySQL database. MySQL stores
committed changes and cold history; it is not polled to discover changes the API
itself made. Production cutover and idle acceptance require dated evidence for the deployed
revision. The cutover runbook lists the acceptance measurements.

Public readiness evaluates the six infrastructure checks. The owner reads its hydrated migration and runner state and verifies the published wrapper binaries against their manifests. A server process retains verified wrapper digests across readiness requests. A changed file identity, size, change time or modification time triggers verification again, including an atomic replacement made with a preserved build timestamp. The setup endpoint additionally loads host, account and wizard progress. Its optional work does not run on monitoring requests.

## Ownership and commands

A dedicated connection holds a database-specific MySQL named lock. The API
migrates and hydrates a bounded, typed metadata snapshot before accepting
requests. Every durable command uses that same connection. Losing it fences the
owner: reconnecting a pool connection cannot give old RAM authority again.
An unexpected loss during startup or serving makes the standalone API exit with
failure so the replacement can hydrate a fresh owner. During an orderly stop,
the owner withdraws readiness and waits for the database to acknowledge its unlock.

Normal API startup also acquires a kernel lock in the shared storage directory.
The API retains that file descriptor after the lock helper exits, including after
database ownership is lost. Another API using the same storage cannot start until
the old process drains its filesystem effects and closes, or exits. The lock file
is never unlinked. Runtime images include `flock`; an unavailable storage lock
fails startup before database migration or effect admission.

Commands serialize authorization, prepared metadata, explicit SQL writes, audit,
receipt and outbox intent. COMMIT precedes RAM publication, notification and
acknowledgement. An uncertain commit or failed publication fences the process.
A stable principal/request ID replays its committed result only after current
authorization succeeds. Background deadlines run outside the triggering HTTP
request's authorization and action context.

Current document bodies and encrypted credentials live privately in the same
owner state; public metadata never contains them. Auth, Skills/files, AGENTS,
config, Knowledge, host/project memories, Claude artifacts, secret envelopes and
admin password verifiers are hydrated with their metadata. Current reads use RAM;
attachments and requested retained history may access cold storage. Private
content contributes to the existing byte budget. The redundant artifact pool is
removed.
Active signing KeyObjects live in an owner-scoped private registry populated at
startup. Readiness checks use the verified migration ledger, current ownership,
and observed runner state, rather than querying or probing on each request.

## Runtime metadata budget

Owner-state reads reuse deeply frozen plain objects and arrays. Values with mutable
internal slots, including Dates, Maps and binary views, are copied on every read;
callers cannot mutate a published snapshot through them. Projection and metadata
budget validation continue to run when rows enter the store.

The hydrated store carries its configured limits into command validation:
100,000 rows per table, 500,000 total rows, and 256 MiB of projected metadata by
default. New and changed rows are projected first, including credential-proof
invalidation, then measured in serialized UTF-8 bytes. Immutable unchanged rows
reuse their measured size; validation reads cached table counts and sizes.
Derived messaging aggregate rows count toward the total and byte budgets.
Embedded metadata and private current-content bytes contribute to that budget.
These are metadata limits, not an exact process-RSS cap.

Boot builds the same snapshot and measures it with the same function, so a restart
never refuses a state the running server accepted. Rows read only to derive indexes
do not count. A state over a limit loads; only one beyond twice a limit, which no
running server accepts, refuses readiness and names the table.

Oversized prepared state is refused before COMMIT, including when generated IDs
finalize the draft after SQL writes; the transaction rolls back and publication
remains unchanged. The store never evicts uncertain work or leases to make room.
A change is refused only when it raises a measure that is over its limit, so removals
and replacements of equal or smaller size always pass. The refusal is HTTP 507
`owner_state_limit` with `measure`, `table`, `used` and `limit`, and its message says
what to delete. Raising a configured limit requires a deliberate capacity decision.

From 70 % of any limit the server logs a warning, once per further 10 %, and
`GET /admin/setup/status` reports it in `warnings` and in the non-critical check
`capacity`. Both name the table, or the largest tables for the two totals, and the
remedy. Boot logs the loaded row and byte counts.

## Connections and deadlines

`control_state_v1` binds authenticated communicator connections to server epoch,
native instance and binding generation. Local communicator sockets carry client
presence and state changes. Transport ping/pong has no SQL side effect.
Connection loss, token expiry and session ending do not prove native process
exit; offered and accepted execution identities remain excluded until their
explicit outcome or supported reconciliation.

Provider leases with host ID zero belong to the API's own inference tasks.
After obtaining exclusive storage and database ownership, startup removes only
their connection-owned leases from the previous API. This releases obsolete
account load and permits pending account removal. Remote native leases and
legacy timed leases keep their existing recovery rules; no work is re-executed
by this cleanup.

Interactive sessions that advertise suspend recovery persist the generation of
their first authenticated attachment. Additional streams and uninterrupted
connections need no periodic durable heartbeat. An orderly last detach records
its time. After an interrupted attachment, hydration commits one 24-hour
recovery deadline for that generation with the owner epoch. Another restart
preserves the deadline, including an expired one. This window affects session
abandonment only. Presence, token validation, resource claims and reboot
handoffs remain independently fenced.

Old running processes have an explicitly captured drain manifest. Its exact
credential, instance, generation and native identity may be renewed in volatile
memory. Legacy observations have their existing freshness deadlines and notify
the same maintenance scheduler when they change or expire. They never enter the
new WebSocket presence registry or authorize new connection grants.

Workers maintain known obligations and their next actual deadlines. No work
means no timer. Wrapper publication and media-job discovery use filesystem
events; media retries have finite individual retry deadlines. Event-stream
failure is surfaced instead of silently falling back to directory polling.

Retention wakes on eligibility changes and actual age deadlines. Contact-only
updates do not repeatedly reopen already protected history. Messaging maintenance
uses status indexes for actionable work rather than traversing retained messages.
An authenticated detached legacy relay can wait for an empty response, with
identity and authorization rechecked before delivery. It cannot discover or claim
new work through that compatibility path; modern relays still require attachment.

## Buffered telemetry and files

Gateway API-key usage counters coalesce for 30 seconds and flush during orderly
shutdown. There is no flush timer without dirty usage. A crash can lose the
unflushed approximate counters; authorization, key revocation, delivery and
receipts are never buffered. User/hostname registration persists actual changes;
repeated sync observations update volatile last-seen data without SQL.

Upload chunks are compared against existing bytes on retry and fsynced before
metadata publication. Sealing commits the media-job outbox intent with the
attachment digest. Job publication is idempotent for that attachment and digest;
it can replay after a lost ACK. Other external effects remain uncertain after an
ambiguous dispatch unless their receiver contract explicitly permits replay.
Attachment retirement commits before physical deletion.

## Maintenance and rollout

Provider quota collection runs within the API owner. The standalone quota-cron
service is retired. Signing-key import/rotation and mutating migration commands
require exclusive ownership with the API stopped; their writes use the lock
connection. Read-only key listing and migration checks may coexist.

Deployment builds first, stops the old API and retired quota writer, migrates,
and starts the replacement. Installation imports the signing key before the
API starts. The cutover records the previously running writers and their image
IDs. Bareos owns data recovery. Retain the current receipts, outbox, results
and storage after replacement startup. Any earlier release must be compatible
with the current schema and accepted work.

See [Owner cutover and recovery](owner-cutover.md) for the phase file, writer
restart conditions and forward-repair procedure.

## Protected response completion

A successful protected HTTP read revalidates the current owner and captured
principal immediately before sending, after any SQL or file await. Binary streams
revalidate each chunk at the actual response write, including chunks buffered before
backpressure; raw event streams use the same transport guard. Final serialized
payloads are checked after all response hooks and again before headers and bytes
are handed to the transport. Revocation before headers returns a safe error; after
headers it closes the response without handing over further content. Bytes already
handed to the transport cannot be recalled. Admin role
or session changes, host key/policy changes, bridge binding changes and absolute
security deadlines therefore cannot turn an earlier admission into permission to
send stale protected content. Request proofs also participate in command enqueue
and pre-COMMIT validation.

A durable self-authority action may explicitly declare `responseAuthorization:
'commit'`. Its HTTP route must separately declare `ownerResponse:
'committed-action'`; only successful COMMIT allows that action result to be sent
after its old credential/session becomes invalid. Unrelated later commits do not
invalidate the receipt. Audit observations and automatic session renewals never
opt in. This contract is for the action result, not arbitrary subsequent reads.
MCP isolates each JSON-RPC item and matches its final result by position and exact
serialized value. Revoked read results become authentication errors without
withholding a sibling's committed replacement credential. Each new RPC item
reauthorizes before dispatch, so a self-revoking mutation cannot authorize later
filesystem or tool work in the same batch.

## Dashboard and Companion metadata

Admin host lists, installer status and connection presence read owned metadata.
The latest audit timestamp is hydrated once and advances with the same command
that inserts the audit through `persistAuditLog`; rollbacks cannot publish it.
Audit bodies stay cold. Retired `agents.retrieve` activity counters remain zero
compatibility fields and no longer query the removed signal.

Companion retains per-session event heads, total assistant replies and the latest
256 assistant event IDs, including retained ended sessions. Aliases combine these
physical-session indexes. Current/recent unread cursors are exact in RAM; an older
partial cursor performs an explicitly requested historical count. Requested preview
text remains encrypted cold content. Portal lists request visible questions, notices and attention content. A restricted list reads the event needed to decide whether an approval is still active, and derives the question and blocker indicators from metadata. Topology and room activity read current owner metadata directly. Concurrent requests for the same immutable event share the read. The owner caches at most 1,024 encrypted rows and 4 MiB per body category, with prompt bodies keyed by revision and notices by their immutable ID. A binding change during a Companion preview requires a fresh snapshot.

Legacy auth rows without an explicit canonical head receive a body-validation
proof during bounded boot reads, using the original credential validator. The
public proof retains no credentials and binds the digest, engine, refresh timestamp and
ciphertext hash. Canonical inserts derive the same proof; changed bytes or identity
invalidate it. RAM selection rechecks verification/account state and the moving
future timestamp limit. Explicit canonical heads keep their existing authority;
these derived proofs never promote a database head.

Version summaries, API surface routing, active key counts and surface kill switches
read committed owner metadata directly. Setting and key changes apply immediately;
owner mode has no routing TTL or database-error fail-open. Command receipt lookups
revalidate volatile authorization after I/O before replaying a stored result.

Admin AGENTS previews use current host metadata and private owner credential
content for recoverability-dependent rendering. Credential bodies never enter
shared metadata. Shared Knowledge search uses an immutable-view RAM inverted
index; host/project memory ranking scopes documents before scoring. Unicode
accent-normalized terms, term frequency and inverse document frequency replace
MySQL FULLTEXT ranking; ranking is deterministic but need not match old SQL scores.

## Quiet command and maintenance paths

Volatile observations serialize through the owner but neither persist a receipt
nor notify durable subscribers. A no-op publishes nothing. Durable writes reserve
the receipt before effects; duplicate reservation rolls back and reads the
previous result under current authority. Pure preparation can run again; domain
DML and outbox effects cannot. Runtime publication sequence is independent of the
persistent owner commit count, so volatile revisions cannot break the next CAS.

Retention reads actual scope, room, session and pending-work eligibility from
RAM. Protected empty sweeps remain parked until a meaningful dependency or real
age deadline changes. Actual deletion uses bounded candidate IDs. No SQL scan is
needed to rediscover protections the owner already knows. Paused and uncertain
work, including old terminal messages with unknown task outcome, remain protected.

## Acceptance

Acceptance for owner-runtime changes covers canonical API/Go/frontend checks, real MySQL, restart/replay/security,
10,000 local hits per engine and the 1/20/200 communicator × 0/1/5 browser matrix.
Record the actual bounded observation windows and measured application SQL, CPU
and network. Simulated communicators are labelled; Chromium tabs use real browser
transports. Controlled idle results do not substitute for post-deploy production
measurements or prove physical Raspberry Pi performance. Legacy busy owners are
reported separately and must never be killed to improve a graph.

## Production handshake correction (2026-10-25)

Owner-mode signed configs advertise `communicator_state_protocol:1` by default
when communicator transport is enabled. Previously the optional bakery setting
was never supplied by production callers, so clients lacked the declaration
although the API offered the stream. An explicit false setting is still honored.
Delivery requires the authenticated live stream for the exact native/relay
instance and binding generation. That actual proof is authoritative even if an
old cached configuration omitted the redundant capability declaration. Detached,
revoked and wrong-generation identities remain fenced; executor contract checks
for work delivery remain unchanged. This does not grant HTTP-only legacy clients
new delivery authority.

### Refused internal attempts and SQL observation

Internal `mutateOwnerState` calls without an action or caller ID receive a new
server-generated UUID. A preparation refusal for such an attempt cannot recover
an earlier result and does not query receipts. Stable external IDs still perform
cold receipt recovery when a previously committed target no longer prepares;
current replay authority and duplicate-reservation fences remain mandatory.
Production SQL observation must include binary prepared-execution counters:
MySQL 8.4 does not include those executions in statement digest summaries.
