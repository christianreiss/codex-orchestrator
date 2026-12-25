# Session scopes, rooms and resource claims

Scope coordination protocol 1 uses the existing managed session identity and bus.
It is initially disabled (`versions.agent_coordination_enabled=0` or absent).
Enable it under Settings → Agent coordination after upgrading wrappers to cxx 0.9.103 or later.
This does not provision hosts or grant agents new authority.

`agent_context_get` returning `enabled: false` and acquisitions returning
`agent_coordination_disabled` reflect that switch, not a failed lock service.
An operator with the existing manage capability can use Settings → Agent coordination or
`POST /admin/agent-messaging/scopes/state` to enable it after the rollout checks
below. Agents must not enable a fleet feature just to bypass a task's missing
ownership prerequisite. Keep tasks requiring that ownership blocked until enabled.
The setting covers both automatic project/host rooms and new resource claims.
Agents → Graph shows the independently loaded effective state and links to Settings;
it does not offer a second editable control. Settings confirms accepted changes and
reads the current state before retrying an uncertain save.
For cluster maintenance, all participants must agree on the same canonical
`host_id` and service key: separate node-local keys do not serialize a cluster.
Claims are leased ownership, not durable locks across a reboot; use the
`reboot-safe` Skill to reconcile ownership before continuing after boot.

## Check-in and membership

The wrapper reports `scope_protocol_version: 1` in adapter capabilities and captures
canonical cwd, Git root/common directory, credential-free origin, branch and HEAD.
Registration returns `scope_context`, also included in the native launch context.
Room enrichment is optional after authenticated naming/binding succeeds. A database
or snapshot read failure returns `scope_context` with `available:false` and
`reason:"snapshot_unavailable"`, retaining `enabled:true` when the setting was read
successfully; a sanitized warning records the failure. It does not discard the
confirmed launch identity. Authentication, authorization and stale binding errors
still fail registration. Refresh unavailable context with `agent_context_get`;
an unavailable snapshot grants no resources and never bypasses the identity gate.
`agent_context_get` refreshes the complete snapshot; `agent_context_update` changes workspace
or sets/clears `project_slug` and answers with a compact acknowledgement: `workspace`,
`repository_key`, room headers (no member lists), only the claims owned by the session
or by sessions in its non-host (repository/project) rooms, `claims_total` and
`claims_omitted`. Read `agent_context_get` for every member and all visible claims.
Changing a subprocess cwd does not change membership.
For checkout-scoped peer discovery the wrapper verifies that Git still identifies
the reported directory as a worktree root on this host. A removed worktree or a
failed probe returns unknown occupancy. Update the session workspace with
`agent_context_update` after moving and check that `checkout_root` matches the
intended checkout.
An authenticated reconnect of the same launch preserves its stored workspace,
including an explicit linked-worktree binding made with `agent_context_update`.
Registration fills a missing initial workspace but does not replay the original
launch cwd over a later binding. Use `agent_context_update` for subsequent moves.

Each active session joins a host room and a project room. A normalized network
remote identifies a repository across hosts; a repository without a network remote
uses host ID plus common directory. Non-Git workspaces use host ID plus cwd.
An explicit binding to an existing active CoCo project joins its repositories into
one project room without creating a board. Bindings apply to the repository,
not just the calling session. An update re-evaluates all affected memberships.
Names and paths are labels, never authority. Internal advisor hosts stay hidden.

Sessions on a server-owned host (`hosts.internal_role`, the Fleet Advisor) are
outside scope coordination: they join no room and their host is never a claim
target. Registration therefore returns no `scope_context` for them (so the wrapper
adds no claim-before-write instruction), `agent_context_get` returns
`enabled:false` with `reason:"internal_host"` even while the fleet switch is on, and
new claims, room reads/sends and context updates return 403
`agent_coordination_not_applicable` rather than `agent_coordination_disabled` or a
`Target host not found` for their own host. Claim status and release stay available.
The advisor role prompt states the matching rule: a unique file name in the shared
working directory is the only ownership rule for fetched transfers.

Presence is derived from the existing session heartbeat (normally 15s interval,
45s freshness). Multiple sessions may be present in one checkout. Clean finish
leaves immediately; missing heartbeat produces connection_lost, and reconnect
produces returned. Older wrappers appear as limited coordination and receive no
scope pushes. Name, task and workspace changes update durable member context.
Routine presence and claim changes, including a session's own join or task-title update,
do not queue model wakeups. Context/room reads and the operator UI expose current
membership and its ordered history. Engine suspension and host messaging eligibility apply.

An empty `agent_list(scope:"project", online:true)` with `coverage.limited:true`
does not establish that a checkout or shared lab is free. Unknown-workspace peers
cannot safely be assigned to a project. Use `agent_list(scope:"fleet", online:true)`
without name/engine filters and follow every `next_offset` for contact addresses,
even when a peer has no workspace or Git Director registration. For local peers,
`agent_context_get`/`agent_room_list` also expose the host room: page its members
with `agent_room_read(scope_id, member_offset)` and `next_member_offset`.
A room member's `agent_id` identifies its `agent:<UUID>` address. These are
discovery paths, not ownership proof. Take resource claims for the actual shared
targets independently of repository discovery; agents on other hosts can use them too.

## Rooms and delivery

Scope rooms keep one chat store: `agent_room_events`, the same store groups and
conferences use. `agent_scope_events` keeps only membership (`presence`) and `claim`
events; nothing writes new `chat` rows to it any more (2026-11-20). Read and post
scope chat with `agent_chat_read` and `agent_chat_send`, `room_id` equal to the scope
ID. That read also merges the historic `chat` rows that stay in `agent_scope_events`
(no migration), so delivered history remains readable. Chat is not pushed to the
other members; an operator round (`ask_all` or `recipients`) delivers `ROOM_CHAT/1`.

`agent_room_list` returns automatic rooms, claims and the first 50 members per room.
`agent_room_read` returns membership and claim events only, never chat. It accepts
`scope_id`, either `before` or `after`, `limit` (1–100, default 50) and
`member_offset`; follow `next_before`, `next_after` and `next_member_offset` until
exhausted. Without a history cursor it returns the latest 50 events. The numeric
scope cursors belong to this reader alone; chat pages with the opaque `next_before`
of `agent_chat_read`. `agent_room_send` stays on the wire as a compatibility alias of
`agent_chat_send` for older wrappers: it takes `scope_id`, `content` and a stable UUID
`client_request_id`, and posts to the shared room with the same idempotency (reusing
the ID with different content is rejected as `Retry payload differs`). It is no
longer part of the served fleet guidance.

History is encrypted at rest. Routine events are collected by a two-second dispatcher. The
outbox is the durable undispatched event set, so restart cannot lose pending work.
A background tick reconciles from the control-plane owner's in-memory state. It
first previews membership, title and binding changes, claim expiry and session
liveness against the current snapshot, and commits one owner mutation only when
that preview finds something to change; otherwise it writes nothing. It then
dispatches, as one owner mutation, up to 500 undispatched events older than two
seconds in room-sequence order, reading their encrypted bodies from the database.
A larger backlog drains over the following ticks. Overlapping ticks share one
execution.
Every event has a room sequence and UUID. Presence and claim batches are marked dispatched
without model mail. Only a `chat` row written before the room-chat unification can
still fan out (to active members except its sender, with a current member snapshot
and cursors for omitted history/members); the dispatcher drains such leftovers and
nothing new. Durable room history/cursors and WebSocket invalidation remain
available. Delivery remains at-least-once; use event UUIDs/cursors to deduplicate.
Direct `CLAIM/1` requests to conflicting resource owners can arrive during a turn
when the receiver advertises `immediate_claim_notice_v1` and is ready for immediate
peer delivery. Other receivers get the notice after the turn. Answer using
`resource_claim_status`.

Before presenting queued mail, bounded scans retire only provably routine,
never-attempted server notices. This includes complete presence/claim-only scope
updates and safe historical role/Director bookkeeping. Direct work, chat,
conflicts, faulty-role warnings, current or ambiguously bound lease waiters,
peer-origin messages, malformed/truncated payloads and accepted/uncertain
deliveries are preserved. Routine-only queued digests require every retained
original and digest metadata to agree before retirement. History remains auditable.

The bus uses session-bound `presence_notice` envelopes for `SCOPE/1` and `CLAIM/1`.
They cannot wake or follow a replacement session. Do not reply using agent_reply:
use agent_chat_send (room_id equal to the scope ID) for useful chat replies and
resource_claim_status for a claim response. A room post is not a work request or automatic authorization. Existing
manual groups, conferences, direct requests and task results are unchanged.

## Claims

`resource_claim_acquire` requires a stable UUID `client_request_id`, `purpose` and
1–64 resources. The MCP wrapper budgets 25 seconds for acquisition. If it times
out without a receipt, `claim_outcome_unknown` carries the original
`client_request_id`. Retry the identical request with that ID, then check
`resource_claim_status` before using the resource. From cxx 0.9.234 an acquire
the communicator or broker refused before dispatch (`503 communicator_unavailable`,
`503 native_attachment_unavailable`, also when the budget ran out while waiting
for the attachment, or `429 communicator_busy`) instead keeps that code and
returns `retryable: true`, `not_sent: true` and the `client_request_id` in its
error details, with "Retry the identical acquire with client_request_id …" in
the message. It is not `claim_outcome_unknown`: the refused attempt was never dispatched.
`agent_list` answers the same refusals the same way, without a request ID;
from cxx 0.9.255 `resource_claim_status` and `resource_claim_release` do so for
`503 native_attachment_unavailable`. For
`communicator_unavailable` both carry the owner's validated outage fields
(`cause`, `handshake_http_status`, `disconnected_since`, `last_attempt_at`,
`failed_attempts`) and a sentence in fixed wording; the owner's own text is not
forwarded.

All resources are acquired atomically:

- `{kind:"path", host_id, path}` reserves a canonical absolute path and descendants.
- `{kind:"git", host_id, common_dir, branch?}` reserves shared Git metadata or a target branch.
- `{kind:"service", host_id, service}` reserves a named host service; `*` covers all services.
- `{kind:"remote", fqdn, service}` reserves a named remote target without fleet enrollment; `*` covers its services.

Each kind accepts only its own fields (a Git resource also tolerates a
redundant `path`). The native tool schema is one flattened object listing every
field, so the property descriptions and the tool description name the per-kind
fields. `host_id` selects a managed fleet host (`agent_list` entries carry it
beside `fqdn`) and defaults to the authenticated session's host when omitted.
`fqdn` on a path, Git or service resource, or `host_id` on a remote one, fails
with `validation_failed`; the message names the fields that kind accepts and the
selector to use instead. `fqdn` is never resolved to a managed host: a claim is
an exclusion lock and its stored identity stays `host_id`.

### Shared lab VMs

VMs use these existing service keys; there is no separate `vm` resource kind.
All workstreams must agree on one canonical target and key before tests,
reinstallations, re-enrollment, resets or other operations sharing that VM.
For example, reserve a libvirt domain on its hypervisor with
`{kind:"remote",fqdn:"lab.example.org",service:"vm:cm-debian12"}`. The service
string is an agreed literal key, not automatic libvirt discovery. A second
claim for that target/key waits, returns the owner's contact address in
`blockers`, and sends the owner a coordination notice. Different VM keys can
proceed independently. Hold the claim throughout tests that need stable VM state.

When using a fleet hypervisor ID instead, all participants must consistently use
`{kind:"service",host_id:<hypervisor-id>,service:"vm:cm-debian12"}`. Supply the
explicit target ID when it differs from the caller's host. A `service` claim and
a `remote` claim are different namespaces: neither aliases the other. Likewise,
a guest FQDN, hypervisor key, DNS alias and IP do not automatically refer to the
same claim. For an operation affecting all VMs on that hypervisor, use `service:"*"`
in the agreed namespace and account for its broader service exclusion.
Git/path claims and isolated worktrees do not reserve VMs. Claims cannot stop
uncooperative shell/SSH/libvirt commands; every participant must acquire and
check them. Neither a claim nor peer discovery authorizes touching a VM.

### Ownership and waiting

The response is active or waiting and includes blocker IDs and owners. Conflicting
owners get one session-bound coordination notice. A notice still queued and never
handed out is withdrawn (`canceled`, `last_error_code: claim_conflict_resolved`)
once its recipient no longer has to answer: the claim became active or was
released, or the recipient stopped blocking it (it may still wait on others).
A notice already presented stays; check the claim with `resource_claim_status`
(`response_needed`) before answering. They answer with
`resource_claim_status({claim_id, response:"wait"|"isolate"})`; a response never
transfers ownership. `resource_claim_status({claim_id})` without `renew` or
`response` on another session's claim answers a read-only view when the caller
can already see that owner (an active shared room, as in `agent_context_get`) or
the two are coordinating (the claim lists the caller as a blocker, or one of the
caller's claims lists it): `owned:false`, `session_id`, `owner_name`,
`owner_address`, `purpose`, `resources`, `state`, `uncertainty_reason`,
`created_at`, `response_received`, and `response_needed` (the claim is waiting
and the caller still blocks it right now). It never shows the owner's native
instance, deadline or blockers, and grants nothing; renew stays refused, and the
same agent's own earlier-binding claim keeps its renew/release hint. Otherwise
the refusal stays `Claim belongs to another session`. After 120 seconds without an answer a waiting Git/path claim
reports `isolation_available`; create a new worktree from the recorded HEAD,
leave dirty changes in place, update context, cancel the waiting claim and acquire
resources for the new worktree. A system resource never becomes available merely
because nobody answered.

Waiting claims queue in arrival order (`created_at`, then `id`; the server keeps
`created_at` strictly increasing across waiting claims). Each claim is blocked by
overlapping active/uncertain claims and by overlapping waiting claims ahead of it,
which appear in `blockers` with `state: "waiting"`. A new acquisition queues behind
every existing overlapping waiter, so an owner that releases and immediately
re-acquires cannot overtake a waiter. One exception keeps a holder from
deadlocking against its own grant: a claim whose contested resources are all
covered by the same session's live active claims does not queue behind waiters,
because those waiters are queued behind that holder anyway. Consequence: a holder
that acquires its next claim on the same resource before releasing the current one
keeps the slot ahead of waiters; release first to hand it on. Earlier waiters are not
sent a `CLAIM/1` conflict notice and cannot answer `wait`/`isolate`. A waiter whose
owner is not continuously connected neither blocks nor is granted; it keeps its
arrival position for when its original attachment returns. The queue is strict
FIFO among overlapping claims: a waiter also waits behind an earlier waiter that
is itself blocked by a claim it does not share.

The server grants the queue: release, operator resolution and reconciliation
(including the session-ended release of an uncertain claim) promote every eligible
waiter in arrival order inside the same commit, so the freed resource is never
open to a later acquisition first. Polling `resource_claim_status` applies the same
rule. Each waiting→active transition sends the claimant one non-waking `CLAIM/1`
presence notice naming the claim; an operator releasing a waiting claim sends its
claimant one `CLAIM/1` notice with the reason. The waiter's own cancellation sends
nothing.

New owned claims use a proven native connection (`ownership_mode: connection`),
not a renewable 60-second lease. Their public `expires_at` is null while the exact
native session/generation/instance attachment holds ownership. There are no
timed claims; a timestamp never establishes a connection grant. Check status before each protected mutation.
An owner that stays disconnected for the 5-minute reconnect grace loses the claim even
when its process keeps running (the server cannot tell a network outage from a crash).
The released claim then shows `release_reason` and `released_at`, and the owner gets a
`CLAIM/1` notice when it is back; see `docs/interface-api.md`, "Release reason and time".

Native engine children can share the parent's session and broker. A separate
transcript or worktree is not a separate fleet identity. Children read `agent_self`
and report a shared binding to the parent; the parent serializes global naming,
workspace/context changes, identity binding and shared-claim release. Use distinct
task resource paths and coordinate claim IDs with the parent. The shared address
alone does not identify a filesystem writer or explain a historical generation rebind.

`resource_claim_release` reports completed, canceled or unknown with a reason.
Unknown outcomes and lost attachments retain resources as uncertain; a matching agent
name or address alone never grants anything (a fresh conversation reuses the address).
An exact original native attachment may recover a disconnected/owner-restart claim, also
after a rebind of the same launch to a newer binding generation while it reports the
claim in `active_claim_ids`. The same agent may continue it explicitly once the claim's
own binding is detached: the same launch (session) at a newer binding generation after a
client restart, or another lifecycle with the same native transcript, address, host,
username, engine and host-credential fingerprint whose predecessor is no longer attached
(it need not have reported completion). Use the existing claim ID with
`resource_claim_status({claim_id, renew:true})`; read-only status never transfers it.
The same agent may instead release it with `resource_claim_release`.
Operator decision 2026-11-29: when an agent is the only one present, it may release an
`uncertain` or `waiting` claim of any owner itself (outcome completed or canceled): the
owner and its transcript successors are not attached and were last seen 60+ seconds ago,
the API has been up for the 5-minute reconnect grace, no other agent is attached or was
seen within 60 seconds on a host the claim names (the whole fleet for a remote target),
and no other agent holds a live merge lease there. It is audited
(`agent_coordination.sole_agent_release`) and the owner gets a `CLAIM/1` notice. An
active claim of a connected agent is never released by anyone but its owner or an
operator. See `docs/interface-api.md` for the refusal codes.

`claim_connection_required` retains HTTP 409 and includes `extra.claim_connection`
with the caller's session ID, binding generation, authenticated host ID/FQDN, engine,
a native-transcript-bound flag, proof state and safe recovery instructions. Proof
states distinguish missing session attachment, missing native instance, a missing
original instance and a currently present native connection; the last state alone
does not authorize adopting an older claim. No credential, native-instance UUID or
foreign owner's proof is exposed. The session `cxx-agent` MCP (all four engines)
passes these fields through: an error carrying fields beyond message and code keeps
its readable text as the first content item and adds `{error:{message,code,...}}`
as a second text item and as `structuredContent` (cxx 0.9.159+; older wrappers
showed the message only). Run `cxx communicator status` and the engine's
`cdx doctor`/`clx doctor`/`cgx doctor` read-only on that host. A stale owner is a
possible diagnosis, not proof: coordinate any shared-owner restart with its users.
Session naming/context updates do not create attachment proof. After reconnect,
retry acquire with its original request UUID, or renew the existing claim ID.

Git Director takes the same coordination gate before clone locks. It rejects
conflicting/uncertain claims and requires live path and target-branch claims from
bound protocol-1 sessions before granting or renewing merge leases. A worktree
registration without a live bound session cannot own claims, so its own live
claims still block; that refusal names the missing binding and the repair
(re-register with `username`/`engine`, after `agent_context_update` if needed)
instead of implying a foreign owner. Existing
legacy merge leases also block new resource claims. Shell/SSH file writes are not
OS-fenced; agents must follow the claim contract. This is not a sandbox and cannot
prove a remote process stopped. Claims grant no permission to execute an action.

Disabling coordination rejects new acquisitions and new rooms/chat operations.
Existing claims may be checked/renewed/released while messaging remains enabled;
waiting claims cannot promote while coordination is off. Uncertain claims still
block Git merges even with the feature disabled. Drain operations before disabling
Agent Messaging itself. No rollback drops claim/history tables.

## Operator API and UI

All endpoints use existing admin authentication/capabilities:

The state GET/POST responses are the lightweight `{enabled, protocol:1,
shell_enforcement:false}` setting, independent of room/member snapshots. Operator
setting changes and their audit event commit together; a failed audit leaves the
old setting intact. WebSocket invalidation happens after commit. A failed room
refresh does not undo a successful setting change; read the state endpoint to
reconcile an uncertain response before retrying.

- GET/POST `/admin/agent-messaging/scopes/state`: status/toggle (read/manage).
- GET `/admin/agent-messaging/scopes`: rooms, members and claims (read).
- GET `/admin/agent-messaging/scopes/:scopeId/members?offset=N`: paged metadata (read).
- Operator scope chat uses the shared `/admin/agent-messaging/chats/read` and `/chats/send` with the scope ID as `room_id` (the `scopes/read` and `scopes/send` routes were removed 2026-11-20).
- POST `/admin/agent-messaging/scopes/resolve`: explicit claim outcome/reason (manage).

Session bridge routes under `/host/agent-sessions/:id/agent-messaging/` are
`context/get`, `context/update`, `rooms/list`, `rooms/read`, `rooms/send` (alias of `chats/send`),
`claims/acquire`, `claims/status`, `claims/release`. No host-wide credential can
impersonate a session through these routes. Broker tools remain session-scoped.

Agents → Graph defaults to the original Connection topology. Project/Host grouping
adds translucent cloud outlines and room buttons while preserving the radial graph,
connections, zoom and selection. Project + Host displays overlapping clouds for
shared membership, like a Venn diagram. Missing assignments remain ordinary graph nodes. Each agent appears once; legacy sessions remain visible.
Group chat includes membership, resources and conflict resolution. Rooms with unresolved claims remain accessible even after their last member leaves. Search, shared
filters and list layout apply. `agent_coordination.changed` centrally invalidates
scope and topology queries; periodic refresh also catches missed socket events.

## Storage and rollout

Migration 0078 adds `agent_scopes`, `agent_scope_bindings`, `agent_scope_members`,
`agent_scope_events`, and `agent_resource_claims`; baseline and Drizzle mirror match.
Migration 0089 aligns only `agent_scope_members.session_id` and
`agent_resource_claims.session_id` with the installed `agent_sessions.id` charset
and collation. This repairs membership and retention joins on upgraded databases
whose defaults changed, preserving rows, indexes and all other column collations.
No existing session or manual subscription is rewritten. Deploy API/schema and
wrapper together before enabling. Protocol 0 remains observable but cannot acquire
claims. Revert by disabling the feature after operations drain; preserve uncertain
claims for explicit resolution. Production rollout requires its own authorization.

## Claim and workspace refinements

Claims are connection-owned and keep their native attachment fence (migration 0196 released the older timed claims). Negotiation remains 120 seconds; uncertain claims cannot be taken over; only the reconnect or same-agent continuation described above may renew them, and only the same agent or the sole-agent release may release them without an operator. Blockers include overlapping waiting claims ahead in arrival order (`state: "waiting"`). Blockers carry purpose, resources, owner address/name and, for uncertain outcomes, the supported audited operator endpoint `/admin/agent-messaging/scopes/resolve`. Owner metadata is loaded only for overlapping claims. A live same-session Git lease does not block its own claims.

Unmanaged SSH targets use `{kind:"remote",fqdn:"mx1.example.org",service:"mail"}`.
The compatibility field `fqdn` also accepts a single-label hostname such as
`host01`, an IPv4 address such as `192.0.2.10`, or an unbracketed IPv6
address. Hostname case and one trailing dot normalize; IPv6 text is compressed
and lowercased. The operator-chosen canonical target is the shared key across
caller hosts; DNS aliases and hostname-to-IP mappings are not inferred.
`service:"*"` reserves all services of that target. These claims do not create
fleet membership or access credentials, and do not permit worktree isolation
on a system target.

An origin-omitting workspace refresh preserves repository identity only when its canonical common directory is unchanged. Explicit null/empty origin clears it. Project discovery without Git includes local descendant directories with path-segment boundaries; missing peer metadata still marks coverage limited.

Use `agent_git_remote` for a fleet SSH target whose own path and target-branch claims belong to the calling managed session. Supply actual absolute checkout/common-directory facts. The authenticated bridge carries origin provenance to the remote registration without a helper identity or remote host-key impersonation. It never executes Git, SSH or deployment commands.


Local `path`, `git` and `service` resources may omit `host_id`; only the
authenticated caller's host is used as the default. An explicit positive fleet
host is preserved. `remote` resources still require their explicit canonical
FQDN/service and never inherit a fleet host. Null, zero and malformed explicit
host IDs remain invalid. Defaulted and explicit-current-host retries normalize
to the same resources under the same request UUID.

Git registration without proven native broker scope now names
`cxx communicator status` and the original managed native connection as recovery.
A checkout/workspace mismatch instead names `agent_context_update`, including
the actual absolute root/common directory for a nested repository. None of
these diagnostics bypasses a registration, claim or merge exclusion.

## Claim reconnect waiting (cxx 0.9.147)

The shared Codex, Claude, Grok and Kimi MCP client keeps retrying after a
`503 native_attachment_unavailable` response from the private session broker on
claim acquire, status or release. From cxx 0.9.255 the wait is bounded at 20
seconds (before: two minutes, which outlived the native client's 35-second
tool-call timeout and showed as a silent hang). Acquire, status and release
then return the typed not-sent error described under [Claims](#claims)
(`retryable: true`, `not_sent: true`; acquire also its `client_request_id`).
The broker rejects this request before
upstream dispatch while the exact native process attachment reconnects. Before
it does, it asks the server read-only whether it still accepts the session
(the `agent_self` read). When the server refuses it (for example
`403 agent_messaging_host_ineligible` or `agent_messaging_insecure_window_closed`),
the broker returns that refusal at once with `not_sent: true` instead of the
503, because waiting for the attachment cannot help; no claim was changed.
Retries
retain the original operation body, request UUID and claim ID, with delays from
250 ms to two seconds. Every attempt must pass the broker's live proof check;
waiting neither grants a claim nor restores an uncertain claim.

The caller's cancellation/deadline takes precedence. A different response ends
this reconnect wait immediately. Generic transport failures, authorization
failures and unknown mutation outcomes are not eligible for this retry; existing
bounded retries for pure status/renewal remain separate. A longer outage still
returns a failure and requires fresh claim verification before any mutation.

This is client behavior: an already running MCP process retains its binary.
Installing cxx or restarting only the shared communicator does not update that
process. Adopt through a managed MCP client restart or a new managed launch of
the same native conversation; preserve its transcript and existing work receipts.
