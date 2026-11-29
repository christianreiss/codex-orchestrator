# Account drain and quota-stop resume: design proposal

> **Note (2026-11-29).** Archived design proposal. Account drain and quota stops have since been
> implemented; the contract is `docs/interface-api.md` → *Account drain* and *Quota stops*, and
> where this proposal and the code differ, the code is right. Line references are to `main`
> 0b40c83af. Companion design: [quota-pace-design.md](quota-pace-design.md).

Status: proposal, not approved, not implemented. Written 2026-11-28 from a read of `main` 0b40c83af (source-inspected, nothing run). Operator request: a per-account Drain that loads one account up to ~95 % and then returns its sessions to the pool, plus detection of agents that stopped at a usage limit and a way to resume them.

**Three findings that shape the design**
- **Drain is an override, not a fourth strategy.** `reset_aware` already orders by expiry. Drain adds an operator-chosen account, a per-account target, a pull of running scopes without the `RESET_*` guards, and a limited life. It plugs into `api/src/services/account-policy.ts` alone and needs no table.
- **Most of part 3 already exists for Claude** (cxx 0.9.213): refusal marker, continuation on another account, reset recovery, pool-aware gate. The work is a gap list: no per-session record, no operator action, Claude-only detection.
- **One existing hazard gets more frequent with drain.** A live session on a host without a resident daemon can be terminated by reset recovery and then never resumed (section 5). Whether interactive launches run that watcher is not verified.

## 1. Current-state map

| Topic | Where |
|---|---|
| Policy schema, defaults (`auto`/`balanced`/90/99/15, pause off) | `api/src/services/account-policy.ts:29-61`; stored in `versions` as `account_policy_<engine>` (:63) |
| Launch decision | `selectForLaunch` `account-policy.ts:189-199` |
| Running-scope decision | `rebalanceTarget` `:264-298`: manual returns null (:272), at-ceiling move ignores dwell (:279-285), dwell (:286-287), `resetAwareMove` (:230-249, guards :126-128) |
| Hand-over ceiling | `policyCeiling` `:202-204` (`hard_ceiling` for exhaust/reset_aware, else `quota_limit_percent`) |
| Score = max(short, weekly); 100 when refused or emulation-blocked | `poolPosition` `api/src/services/account-switch.ts:118-141` |
| Candidate builders (three; they carry only `score`) | `account-switch.ts:736-746`; owner `api/src/control-plane/streams/provider-leases.ts:187-226`, `:256-283` (Grok unscored, :191); legacy `api/src/services/provider-accounts.ts:694-715` |
| Evaluator | `account-switch.ts:867-886` (returns 0 for non-live engines, :868); `rebalance` `:889-923` (manual returns 0, :890; non-`policy` requests stand, :901; 24 h TTL, :849) |
| Evaluator triggers | `api/src/ops/account-policy-worker.ts:26-42` (60 s, only while a live Claude lease exists) |
| Switch request / commit | `account-switch.ts:485-557`, `:586-671`; scope columns `api/src/db/schema.ts:244-258` |
| Pause rounds; urgent only when unusable or `score >= ceiling` | `api/src/services/account-switch/pause.ts:417-466` (:459-462); owner runtime only (:23-26) |
| Refusal marker (Claude only) | `api/src/services/quota-exhaustion.ts:209-257` (:215); a second session on the same account returns the existing marker (:231-238) |
| Failure intake | `WatchdogsService.activity` `api/src/services/watchdogs.ts:511-539`; owner path `:638-725` |
| Continuation on another account (non-terminating) | `watchdogs.ts:659-673`, `api/src/services/watchdog-lifecycle.ts:27-90`, `api/src/services/schedules/owner.ts:302-320`, `:352` |
| Recovery gate, attempt budget | `api/src/services/quota-pool.ts:172-231`; `api/src/services/quota-observation.ts:95-114` |
| Auto-resume switches (`short` on, `long` off by default) | `api/src/services/quota-policy.ts:8-19` |
| Dormant resume needs a resident daemon | `api/src/services/schedules.ts:206-215`; `schedules/owner.ts:289-298` (`schedule_host_not_persistent`) |
| Native resume argv per engine | `wrappers/cxx/internal/agentbus/worker.go:754-803` |

**Plug-in point:** `selectForLaunch`, `rebalanceTarget`, `preferredTarget` and `poolRecommendation` in `account-policy.ts`. Carry active drains inside the policy object the three call sites already pass, so signatures stay. Candidates gain a scored `weekly` field in the three builders.

## 2. Drain semantics

**Shape.** A per-account action, at most one per account, several per engine allowed (earliest weekly reset first, then ID).
- Stored in `versions` as `account_drain_<id>`, the precedent set by `account_quota_exhausted_<id>`; readable through `s.setting()` in the owner path, and `versions` already wakes the policy worker.
- Fields: `{target_percent, pull, started_at, started_by, long_resets_at, until, state: active|returning|ended, ended_at, ended_reason}`. The ended marker stays 24 h so the row can show the result.

**Target.** Used percent of the long (weekly) window as scored, null after its reset.
- Open: `weekly < target` and `score < policyCeiling`. The 5-hour window, the refusal marker and an emulation block gate through `score`.
- Not open but below target: "waiting for the 5-hour window" (derived, not an end).
- Bounds: 50 up to `policyCeiling`. For Codex also at most `quota_limit_percent`, because Codex refuses launches there (`wrappers/cxx/internal/persona/codex/lifecycle/run.go:670`); Claude's limit is advisory (`wrappers/cxx/internal/persona/claude/summary/quota.go:12-17`). Default `min(95, max)`.
- Start is refused without a current weekly reading and a proven reset (`weeklyDeadline`, `api/src/services/account-selection.ts:26-29`), for unlimited or unusable accounts, and for Grok.

**Rules** (pure, applied before the `mode` check so they hold in `manual` too):
1. **Launch:** the open draining account wins; otherwise today's strategy.
2. **Hold:** a scope on an open draining account stays, against spread and reset-aware moves. The ceiling rule still applies.
3. **Return:** when the scope's account has reached the target or is `returning`, move to `preferredTarget(others)` at once. No dwell, same in every strategy and mode. With no headroom anywhere it stays, and existing pool-full handling applies.
4. **Pull** (Claude, `pull: true`): a scope elsewhere moves to the draining account when the account is open with 5 points of room below target and ceiling, the scope's dwell has passed, and the scope was not moved by an admin, agent or host since the drain began (new scope column `bound_reason`). After a 5-hour block, scopes come back under the same rule: at most one round trip per short window, dwell-limited.

**Requests.** Moves come out of `rebalanceTarget`, so `rebalance` re-derives and withdraws them every pass. Add reason `drain` and treat it like `policy` at `account-switch.ts:849` and `:901`. The wrapper passes the reason through as a string (`wrappers/cxx/internal/poolview/poolview.go:298`).

**Bounding the return.** Change the pause-round urgency at `pause.ts:459-460` from `score >= ceiling` to a callback that is also true for a reached or returning drain account. With `pause: on`, the return takes about one hold (90 s by default). With `pause: off`, it waits for a natural gap (the 0.9.216 changelog measured 6 h 35 min on one host); overshoot is then bounded only by the policy ceiling and the provider's refusal. The dialog says so.

**Interactions**

| With | Behaviour |
|---|---|
| `soft_ceiling` / `hard_ceiling` | Target replaces the soft ceiling for that account; the hand-over ceiling still wins |
| `manual` mode | Drain moves (pull and return) still happen: starting a drain is the explicit instruction. Nothing else moves |
| Standing admin/agent/host requests | Stand. `account_switch auto` resolves to "stay" because rule 2 feeds `requestSwitch` (`account-switch.ts:503-514`) |
| Agent advice | `poolRecommendation` gains a `continue` message: "being drained to N % on purpose; keep working; you are moved at the target" |
| VIP / hard-fail | Unchanged |
| `quota_week_partition` (Codex) | Suspended for a draining account in `readQuotaControls` (`api/src/routes/auth/index.ts:1924-1946`); otherwise the daily gate blocks the drain |
| Codex / Kimi | Launch-only: new scopes land on the account; running sessions stay until they exit, also past the target. A launch joining a live scope keeps its account |
| Grok | Not offered (unscored in owner selection) |

**Ends** (latched with an audit row): `target_reached` and `provider_limit` (a marker whose window is not `short`) go to `returning`. `window_reset` (a later weekly reset than `long_resets_at`, or `until` passed), `account_unusable` and `stopped` end without a forced move. Selection is correct before the latch, because "open" is derived from live readings.

**Latching.** A `settle` step in `evaluate`, placed before the live-engine guard at `:868`. The worker's `select` also wakes on an active drain key. v1 targets the owner runtime; the legacy path gets launch steering and lazy latching only.

**Audit and events.** `provider_account.drain_started|updated|ended`; switch audits carry `reason: "drain"`. WebSocket `accounts.updated` already invalidates accounts, policy, scopes and overview (`frontend/src/lib/ws/events.ts:227`).

**Accounts page** (reuses existing components; new DESIGN.md slice record):
- **Row action** "Drain…" in `RowActions` (`frontend/src/lib/components/accounts/AccountRow.svelte:41-48`), disabled with a reason when not possible; "Stop drain" while active.
- **Start dialog** (`md`): field "Stop at (weekly usage)" with bounds in the hint; for Claude a switch "Move running sessions onto this account now" with the scope count and cache consequence; for Codex/Kimi a note that running sessions keep their account. One line gives the current weekly and 5-hour usage and the weekly reset as a `Timestamp`. Confirm label "Start drain".
- **Row state:** `Badge` "Draining" plus "to 95 % weekly · now 71 % · ends <Timestamp>". Sub-state "Waiting for the 5-hour window, back <Timestamp>". After the end, "Drain ended: target reached <Timestamp>" for 24 h.
- **Not a warning:** a draining account must not read "Near quota". Exclude it in `isNearQuota`, `enginePools.high`, `poolState`, `entryRank` and `nearQuotaCounted` (`frontend/src/lib/components/accounts/account-state.ts:35`, `:105`, `:124-129`, `:167-170`, `:209-211`).
- **Group header:** "Draining: <account>".
- **Stop:** `ConfirmDialog` "Stop drain" naming the account and that its scopes stay until the policy moves them.
- **Scopes table:** add "a drain" to the reason map (`frontend/src/lib/components/accounts/AccountScopes.svelte:41`).
- **Cheap fix in the same slice:** `quota_exhausted` is served (`provider-accounts.ts:555`) but never rendered. Add the status "Usage limit reached · back <Timestamp>".

## 3. Quota-stop detection and resume

**Detection today**

| Engine | Signal | `quota_limit` + reset | Marker |
|---|---|---|---|
| Claude | `StopFailure`/`SessionEnd` hooks to `cxx agent watchdog-event` (`wrappers/cxx/internal/agentportal/receiver.go:94-97`), classified in `wrappers/cxx/internal/agentbus/watchdog_event.go:14-56`, `:106-122` | Yes; reset parsed from "resets 3pm (Europe/Berlin)" (`wrappers/cxx/internal/agentbus/quota_reset.go:10-19`) | Yes |
| Codex | Newest app-server turn `failed` plus error text (`wrappers/cxx/internal/agentbus/native_queue.go:302-324`, `receiver_failure.go:39-48`); worker exit output (`worker.go:726-744`) | No; `capacity` only, structured retry hints only | No |
| Grok | Same hook command (`wrappers/cxx/internal/grok/runtime.go:682-685`) | No (`usageLimitHook` is Claude-only, `watchdog_event.go:69-71`) | No |
| Kimi | `StopFailure` goes to `activity-event` only (`wrappers/cxx/internal/kimi/runtime.go:543-549`) | Nothing reported | No |

Server-side proof exists as a fresh 100 % window (`quotaInterruption`, `quota-observation.ts:81-93`). Unverified, needs captured fixtures: the Codex 0.172.0 usage-limit error shape, whether Grok's `rate_limit` means a plan limit, and the Kimi `StopFailure` payload.

**Gaps**
1. No per-session record. The marker is per account, and a failure without a watchdog is dropped (`watchdogs.ts:600`, `:705`). The end reason sits only in an encrypted event payload (`api/src/services/agent-portal.ts:566`).
2. Often nothing is armed: weekly window (`long_auto_resume` off), unknown window, `manual` policy, non-Claude engines.
3. No one-click. `POST /admin/watchdogs` needs a live session and a hand-typed continuation, and refuses an ended one.

**Design: one record, existing primitives**
- New table `agent_quota_stops`, written in `activity()` whenever `failure=capacity` comes with proof (`quota_limit`, the marker, or a fresh full window). Not for `peer_delivery` sessions; their delivery ACK owns recovery.
- States: `open → recovering → resumed | dismissed | superseded | expired`.
- Idempotence: one open row per session and native session through a unique `open_key`. Resume is a versioned transition, and the watchdog task key carries the stop id (`uq_agent_watchdog_task`).
- Already-armed recovery: created as `recovering` and linked, never double-armed.

**Resume (operator click), three cases**

| Case | What happens | Engines |
|---|---|---|
| Live session, receiver attached | One continuation through the existing non-terminating quota-switch watchdog (extract the arming at `watchdogs.ts:665` and `:691-695` into one function). Under `manual`, the click also requests the scope switch with reason `admin`. Waits per `quotaRecoveryGate`: at once after the committed switch, else earliest reset + 60 s | Claude |
| Ended session, resident-daemon host | Once the gate is ready: a `once` persistent schedule with a 600 s progress timeout and 3 recovery attempts. Exact transcript; a missing transcript blocks, never a fresh session. The launch takes an account with room | All four (`resume <id>`, `exec resume <id>`, `--resume <id>`, `-S <id>`) |
| Ended elsewhere, or live Codex/Grok/Kimi on a non-resident host | No remote resume. Row shows host, user, cwd and the command (`clx|cdx|cgx|ckx resume <id>`) to copy; marked `resumed` when a launch registers with that native id | All |

Codex changes account only through a new launch, and only when its scope has no other live session.

**Operator override.** The click is the explicit intent AGENTS.md asks for, so it bypasses only the auto-resume switch. Carried as `agent_watchdogs.quota_stop_id` and `QuotaRecovery.stop_id`; honoured at `quota-observation.ts:13-16` and `:97-99`, `quota-pool.ts:226-227`, `api/src/control-plane/streams/policies.ts:93-97`, `watchdogs.ts:492` and `:750`, `api/src/services/schedules/watchdog-owner.ts:44`, `api/src/services/agent-messaging.ts:1764` and `:1966`, `api/src/services/agent-messaging/owned-delivery.ts:397`. Still fenced: native session identity (`quota-pool.ts:186-187`), attempt budget (`quota-observation.ts:107-114`), unlimited and disabled accounts (:96), deadlines, user stop, reboot handoff.

**Fence time.** `quotaContinueFence` must measure from the stop's time, not the watchdog's `createdAt` (`schedules/owner.ts:304`); a newer turn marks the stop `superseded`.

**Automatic resume.** No new switch: continuing on another account follows `mode: auto`; waiting for a reset follows `short_auto_resume` / `long_auto_resume`. The stop list makes visible what those leave to the operator.

**What the agent sees.** The existing texts (`watchdog-lifecycle.ts:35-38`, `watchdogs.ts:679`), prefixed "An operator asked to resume this session."

**UI.** Section "Sessions stopped at a usage limit" on Accounts: agent, host, account, stopped (`Timestamp`), limit and reset, state in words. Row actions "Resume…" (dialog names the case; confirm "Resume session") or the copyable command; "Mark handled". Overview "Needs you" row with the open count. Event `quota.stops.changed`.

## 4. Implementation cut

**v1 (owner runtime)**
- Migrations (numbers at merge): `provider_account_sessions.bound_reason VARCHAR(16) NULL`; table `agent_quota_stops` (add to `TABLE_POLICY` in `api/src/control-plane/state/catalog.ts`); `agent_watchdogs.quota_stop_id CHAR(36) NULL`. Idempotent, `schema.ts` in the same commit.
- API: `POST /admin/accounts/:id/drain` `{target_percent?, pull?}` (409 `account_drain_unsupported_engine|unavailable|no_reading|at_target`, 422 on target); `DELETE /admin/accounts/:id/drain`; `drain` on `GET /admin/accounts` rows, `quota_pool` and `GET /auth/accounts`; read-only `drains` on the policy GET (strip in `writeAccountPolicy`, `account-policy.ts:96`); `GET /admin/quota-stops`, `POST /admin/quota-stops/:id/resume` `{expected_version, client_request_id}`, `POST …/dismiss`.
- Server: drain rules and service, `settle`, worker wake, pause urgency callback, `drain` reason, recommendation text, partition exemption, stop recording, three resume cases, operator override, fence time, resident guard (section 5).
- Wrapper: none needed for drain or Claude stops. Optional cxx bump so Codex sends `quota_limit` (`native_queue.go:316-320`, `receiver_failure.go:41-46`), only after a real fixture.
- Docs and tests: interface-api/db/clx/cdx, OVERVIEW, `#account-switch` skill, DESIGN.md slice, CHANGELOG; `account-policy.test.ts` (open, hold, return in every strategy and manual, pull with dwell, exemption, 5-hour waiting, two drains), drain and quota-stops service tests, `account-switch-owner.test.ts`, `quota-continue.test.ts`, `account-state.test.ts`, `admin-accounts.spec.ts` at 1440 and 320 px, Go tests next to `native_queue_test.go` / `receiver_failure_test.go`.

**Later:** Grok and Kimi detection and Grok drain; in-place continuation after a reset without a resident daemon; scope cap or burn-rate-aware pull (see the quota pacing design); `clx accounts drain` and wrapper display; retention for stops; "stuck at a full account" heuristic.

## 5. Risks and open decisions

| Topic | Recommended default |
|---|---|
| **Termination hazard.** `watchdogs.ts:679` arms the terminating `quota:` recovery on a fresh 100 % reading with no resident check (the check at :648-649 covers only the marker path); `terminate_requested` follows (`policies.ts:139-144`), the wrapper sends TERM (`wrappers/cxx/internal/schedulewatch/watch.go:234-262`), and the run then blocks (`schedules/owner.ts:295-297`) | Apply the resident condition to arming or to `terminate_requested`, prove it with a test before drain ships |
| Overshoot: readings lag (`quota-exhaustion.ts:14-19`), many scopes burn at once | Target means "stop preferring", default 95 with a 5-point pull margin; a refusal ends the drain, and the existing continuation carries the failed turn |
| Return with `pause: off` | Respect the setting; the dialog states the consequence. Alternative: let the return force a round |
| Drain under `manual` | Drain moves happen; dialog names the scope count |
| Several drains per engine | Allowed, earliest weekly reset first (one per engine is the simpler alternative) |
| Operator stop | Ends the preference only; no forced move |
| Explicit switch away during a drain | Never pulled back (`bound_reason`) |
| Drain storage in `versions` | No table; history is the audit log |
| Resume on hosts without a resident daemon | Show the command; never start processes there (`docs/host-runtime-policy.md`) |
| Codex marker without a stated reset | Fall back to the server's ChatGPT reading, capped as `window_reset` (`quota-exhaustion.ts:134-142`) |
