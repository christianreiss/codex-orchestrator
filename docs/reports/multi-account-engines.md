# Multiple accounts with live switching for Codex, Grok and Kimi — consolidated plan

Status: recorded 2026-11-26 at `main` 742d209ba (cxx 0.9.211) as research and design; phase 1 (the
shared foundation, order-of-work steps 1–4) implemented 2026-11-28, see *Implementation state* at the end. Per-engine evidence (source references, upstream citations, lab checks) lives in
`multi-account-codex.md`, [multi-account-grok.md](multi-account-grok.md) and
`multi-account-kimi.md`. Items marked † or [LAB] there are not verified facts.
The Codex, Kimi and account drain designs are in the git history only: `git show 5114b2c4f:docs/reports/NAME`.

## Where each engine stands today

All four engines already lease one pool account per launch (`wrappers/cxx/internal/accountpool`) and
show pool advice on the card, `status` and `doctor`. Only Claude switches a running scope
(`LIVE_SWITCH_ENGINES = {'claude'}` in `api/src/services/account-switch.ts`). Codex, Grok and Kimi
apply policy moves at the next launch and have no `accounts list|add|use`, no `account_status` /
`account_switch` MCP tools and no quota-limit producer for quota-continue.

| Engine | How the native CLI takes credentials mid-session | Feasible switch | Gate before rollout |
|---|---|---|---|
| Codex | Caches `auth.json` in memory; every reload refuses another `account_id` and fails the turn. The in-process token swap is internal-only upstream. | Supervised **restart** of the wrapper-owned `codex app-server` at an idle point; the `--remote` TUI reconnects and resumes the same thread. Workers and `cdx exec` switch at their next launch. | Lab test with two ChatGPT accounts: cross-account thread continuation (`invalid_encrypted_content`), TUI reconnect under restart, `cli_resume_account_check` pinned off. |
| Grok | The private leader watches `$GROK_HOME/auth.json` (1 s debounce) and hot-swaps the credential; requests are stateless. | **Live**: write the target account's full access-only projection into the launch's private home at an all-idle boundary; headless and `--no-leader` runs switch at the next launch. | Live test with two subscriptions: native release drift (source 1.0.46+ vs fleet 1.0.92), history with `encrypted_content` replaying on account B, a captured credit-exhaustion error. |
| Kimi | Re-reads `credentials/kimi-code.json` on every LLM request, no cache; projection `expires_at: 0` never refreshes. | **Live** rewrite of the access-only projection, but `X-Msh-Device-Id` is fixed at process start and differs per account. Until proven, **restart** (resume with `-S`) at an idle turn. | Live test with two subscriptions: does the provider accept B's token with A's device id? Region and `base_url` are fixed at start, so a cross-region switch is never live. |

## One shared design (reconciles the three proposals)

1. **Capability per lease.** One lease column `switch_modes` (set of `live`, `restart`; empty = the
   launch cannot switch, which is every older wrapper). The launch advertises what it can do; the
   policy worker and reaper only move or reap leases that advertise a mode. Codex advertises
   `restart`, Grok `live` (leader launches only), Kimi `restart` until the device-id test passes,
   then `live` for compatible pairs. Supersedes the three per-engine shapes (Codex `apply|transient`,
   Kimi `switch_modes`, Grok boolean `live_switch`). The migration number is assigned when the work
   starts (0151 and 0152 are taken by provider keys and quota-continue).
2. **Scope unit is the engine's credential home.** Grok and Kimi: one scope per launch (each has a
   private home). Codex: the auth directory (`~/.codex` is shared), so any session there that cannot
   restart its backend blocks commits while it runs, exactly like Claude siblings.
3. **Commit response per engine (prerequisite, must land first).** `POST /auth/sessions/switch` returns
   the full canonical credential today. That is correct for Claude and Codex (host-owned refresh) and
   would break the single-refresher contract for Grok and Kimi. Each engine gets its own branch: Grok
   and Kimi return the access-only projection; the route refuses an engine without a branch. Today the
   route is safe only because `commitSwitch` is gated to Claude (`account-switch.ts:561`).
4. **Supervisor core moves into `accountpool`** (heartbeat → directive → idle gate → flush → commit →
   CAS write → confirm), with engine adapters: Claude (existing), Codex (restart app-server), Grok
   (write projection, confirm over the leader ACP socket, re-bind the auth watcher), Kimi (rewrite
   projection or restart with `-S`).
5. **Identity rules match Claude's** for every engine: refuse an unattributable login, keep a removed
   account removed until an explicit enrolment, no enrolment of a new identity from an insecure host.
   Identity keys: Codex `account_id` (plus `chatgpt_user_id` if workspace seats are pooled), Grok
   `user_id`, Kimi `/me` `user_id`.
6. **Quota-continue producers.** Codex: the structured `usageLimitExceeded` error only. Grok: the
   credit-exhaustion text on `rate_limit` corroborated by the billing reading (needs a captured sample).
   Kimi: HTTP 429 `exceeded_current_quota_error` (`APIProviderQuotaExhaustedError` in the hook).
   "At capacity"/"overloaded" never mark an account exhausted. Kimi cannot inject a prompt while idle,
   so an interactive Kimi session switches and shows a notice instead of continuing on its own.
7. **Usage attribution** is exact by construction for all three (the server pulls each account's usage
   with its own token); the gap is freshness (Codex up to 15 min, Kimi 5 min). Trigger a refresh after
   each committed switch.

## Order of work once the decisions below are made

1. Commit-response branches per engine and the `switch_modes` column (no behaviour change).
2. Identity hardening per engine.
3. Supervisor extraction into `accountpool`; Claude stays byte-for-byte equivalent (its tests guard it).
4. `cdx|cgx|ckx accounts list|add|use` and the MCP account tools for every engine (`add` logs in
   through an isolated temporary home and uploads with `enroll: true`).
5. Per engine, after its live test passes: adapter, turn on `account_live_switch_<engine>` (phase 1 replaced `LIVE_SWITCH_ENGINES`), quota
   producer, docs (`interface-cdx|cgx|ckx|api|db`), CHANGELOG, VERSION.

## Decisions for the operator

1. **Live tests.** Each engine needs a test with two real subscriptions on a disposable host user
   (real credits). Who provides the second Codex, Grok and Kimi account, and is the test approved?
2. **Restart cost.** Is a visible backend restart (Codex app-server, Kimi `-S` resume) acceptable for
   every automatic policy move, or only for urgent moves (account exhausted, paused, unverified)?
3. **Codex enrolment rule.** Adopt Claude's rule (no automatic enrolment of a new identity from a plain
   host sync)? It changes documented behaviour in `docs/interface-cdx.md`.
4. **Codex workspace seats.** Are several seats of one ChatGPT Business/Team workspace pooled? Then the
   identity key must include `chatgpt_user_id`.
5. **Grok plan mismatch.** Switch only to an equal-or-higher plan, or allow and accept that the current
   model may be unavailable?
6. **Scoring.** Should Grok's billing window and Kimi's monthly windows drive balancing (today Grok's
   reading is observation only and Kimi's monthly windows are not scored)?
7. **Kimi device id** if the provider binds it: switch live only between accounts sharing a device id,
   or pre-seed one fleet device id at enrolment (risks provider-side account linking)?

## Pre-existing defects found by the research

| Defect | State |
|---|---|
| `ckx login` refuses a dashed-UUID device id (`app/kimi/login.go` `validDeviceID`), while the server (`kimi-auth.ts`), the runtime (`kimi/runtime.go`) and the runner accept it. kimi-code mints a dashed UUID when no `device_id` file exists. | Fixed: `validDeviceID` delegates to `native.ValidDeviceID` (checked 2026-11-28). |
| A second Kimi subscription logged in with `ckx login` replaces the only Kimi account's credentials: Kimi logins carry no identity, so the sole account takes the upload (`provider-accounts.ts`), and the login retries its generation conflict against it. | Fixed in phase 1: `/me` identity, another user gets 409 `account_enroll_required`, a `/me` outage gets a retryable 503. |
| The switch-commit route returns the full canonical credential. | Fixed in phase 1: Grok/Kimi get the access-only projection (`switchCommitShape`). |
| The Kimi poll hook reports `Stop` activity before deciding to block (`agentbus/kimi.go`). | Fixed in phase 2: a blocking `Stop` reports nothing; only a `Stop` that ends the turn reports idle. |
| `docs/interface-cdx.md` said leases heartbeat every 30 s; the code uses 90 s (`accountpool/context.go`). | Corrected with this report. |

## Implementation state (2026-11-28)

Phase 1 (order-of-work steps 1–4 plus notification parity, docs and dashboard) and phase 2 (the
Codex, Grok and Kimi switch adapters, below) are merged into main (2026-11-28; correction
2026-11-29: this section said "not merged"). Operator decisions 2–7 are applied as recorded below;
decision 1 (live tests with two real accounts) is still open, which is why every non-Claude switch
path ships switched off. Claude's behaviour is unchanged.

### What landed

- **Gate.** `LIVE_SWITCH_ENGINES` is gone. A running scope switches only when (a) the engine's fleet
  setting `account_live_switch_<engine>` (`versions` row, `'1'` on, `'0'` off; default off at phase 1, **since 2026-11-30 default on**: unset reads as on, see the addendum below; Claude always on,
  `ALWAYS_LIVE_SWITCH_ENGINES`) is on and (b) every live lease of the scope advertised `switch_modes`
  (`live`, `restart`) on acquire; the scope's modes are the intersection (`scopeSwitchModes`). Admin:
  `GET|POST /admin/accounts/live-switch/:engine`, toggle on the Accounts policy form ("Not yet verified
  with two real accounts"). Migration **0155** adds `provider_account_sessions.switch_modes`.
- **Directive.** `account_switch` carries `urgent` (every reason except a policy move of a usable,
  below-ceiling account; `switchUrgent`) and, for non-Claude engines, `mode` (`live` when the scope
  can, else `restart`). A restart-only scope is moved only by urgent directives and explicit requests;
  balancing waits for the next launch (decision 2). A commit may report `switch_mode: "restart"`, which
  selects the restart wording of the session notice.
- **Drains** (merged from `main` 2026-11-29): drain moves (`reason: "drain"`) are re-derived like policy
  moves and count as not urgent, so a restart-only scope is never moved by a drain; drain `pull` needs the
  engine's live switching (`readLiveSwitch`), and drains latch for every engine before the gate.
  Design: `account-drain-design.md`; pacing: [quota-pace-design.md](quota-pace-design.md).
- **Commit answers.** `POST /auth/sessions/switch` answers Claude/Codex with the full head and
  Grok/Kimi with the access-only projection from the central owner (`switchCommitShape`); an unknown
  engine is refused before the commit. Proven over MySQL for Grok (`live-switch-gate.test.ts`).
- **Target rules.** `SWITCH_TARGET_RULES` in `account-policy.ts` (empty) can refuse a target per
  engine; both `requestSwitch` and the rebalancer consult it.
- **Soft preference.** Acquire takes `prefer_account_id` (honoured inside the admitted pool, never an
  override); `accounts use` without a live scope records it in `~/.cxx/accounts/<engine>.desired`.
- **Identity** (decisions 3, 4): Codex `codex:<account_id>[:<chatgpt_user_id>]`, Grok `grok:<user_id>`,
  Kimi `kimi:<oauth_host>:<user_id>` via `/me`. Codex, Grok and Kimi never enroll from a host sync
  (409 `account_enroll_required`); Claude keeps auto-enrolling on a secure host (deliberate delta).
  A Kimi login during a `/me` outage gets 503 `account_identity_unavailable` (retryable), also for a
  sole account.
- **Wrapper.** `accountpool.Supervisor[G]` drives every engine through `SwitchAdapter[G]`; Claude's
  lifecycle is the first adapter (its tests unchanged). Codex, Grok and Kimi carry stub adapters on
  `accountpool.NoSwitchAdapter[G]` and are not started. `cdx|cgx|ckx accounts list|add|use` and the
  MCP tools `account_status` / `account_switch` exist for every engine.

### Extension points for phase 2

Go (`wrappers/cxx/internal/accountpool/supervisor.go`):

```go
type SwitchAdapter[G any] interface {
	SwitchModes() []string                  // what this launch advertises: "live", "restart"
	Heartbeat(ctx context.Context) error
	Idle() bool                             // a turn boundary: safe to move now
	Flush(ctx context.Context, relaxed bool) (FlushResult[G], error)
	Commit(ctx context.Context, d SwitchDirective) (*LeaseResponse, error)
	Report(ctx context.Context, d SwitchDirective) error
	MarkRepair(); ClearRepair(); RepairPending() bool
	Apply(res *LeaseResponse) (int64, string, error)
	Write(ctx context.Context, res *LeaseResponse, expected G) (G, bool, error)
	Matches(ctx context.Context, res *LeaseResponse) (G, bool)
	PauseSync(); ResumeSync()
	Done(previousID int64, previousLabel string, res *LeaseResponse, generation G, reason string)
	PauseRound() (string, bool)
	ReportPause(ctx context.Context, round, state, reason string)
	ReportRepair(ctx context.Context) error
	RepairSince() time.Time
}
```

Wiring per launch: embed `accountpool.NoSwitchAdapter[G]`, override what the engine can do, set
`pool.SwitchModes = adapter.SwitchModes()` before `pool.Start…`, then
`stop := accountpool.StartSupervisor(ctx, pool, adapter, logger)`. A restart-only adapter drops a
non-urgent directive (`d.Urgent == false`) and reports the commit with `switch_mode: "restart"`.
Notices: `accountpool.SwitchNotice`, `accountpool.RepairNotice`.

Server: add the engine's rule to `SWITCH_TARGET_RULES`; feed quota exhaustion through the existing
`quota-exhaustion.ts` path (it already reads `readLiveSwitch`); scoring lives in `quota-pool.ts`.
Turning an engine on is the setting, not code: `POST /admin/accounts/live-switch/<engine>`.

### Per-engine phase-2 brief

- **Codex** — restart adapter: at an idle point stop the app-server, write the new head into
  `CODEX_HOME/auth.json` under the generation CAS, restart and resume the thread; advertise `restart`
  (urgent only). Quota producer: `usageLimitExceeded` from the app-server stream. Handle
  `presented_account_id` on the commit. Done 2026-11-28 (branch `task/ma-codex-…`): restart adapter
  (`persona/codex/lifecycle/account_switch_adapter.go`, backend handle `codex.ReceiverBackend`),
  idle read over `thread/loaded/list`, `usageLimitExceeded` producer (`quota_limit: true`),
  `presented_account_id` repair, server accepts a switching lease's moved binding. No target rule
  (none decided). Still lacks: the two-account live test (TUI reconnect after the restart, cross-account
  thread resume), upstream `auth.lock` cooperation.
- **Grok** — live adapter in the leader (projection swap, no restart); target rule: equal-or-higher
  plan (decision 5). Producer: credit exhaustion. Scoring: billing window as the long window
  (decision 6). Implemented 2026-11-28 (branch `task/ma-grok-…`): adapter
  (`internal/grok/account_switch_adapter.go`, per-launch scope, all-idle leader roster gate, native
  flock then broker lock, digest CAS, `create_time` = now, broker 503 while the disk lags the
  binding), `grokPlanRule`, the credit-exhaustion producer (`agentbus/watchdog_grok.go`), billing
  scoring at all four sites, identity refusal (`account_identity_missing`), and agent-session moves by
  lease (migration 0161, shared with Kimi). Still lacks: the live test with two subscriptions (step 0 of
  multi-account-grok.md, including the exhaustion wording), `VERSION` bump.
- **Kimi** — restart via `-S <session>` resume; `live` only between accounts sharing a device id
  (decision 7), never a pre-seeded fleet device id. Producer: 429
  `exceeded_current_quota_error`. Scoring: weekly window long, 5h short, monthly observation only.
  Phase 2 (branch `task/ma-kimi-…`, merged into main 2026-11-28 with the Codex and Grok phase 2,
  `f49dd0560`, `feb98bc11`): restart adapter (`internal/kimi/account_switch_adapter.go`,
  urgent directives only, interactive launches only), per-launch scope, the live-versus-restart decision
  made on the host after the commit (same device id, OAuth host and base URL: rewrite in place; so no
  server target rule), `StopFailure` → `agent watchdog-event` producer, scoring tests, migration 0161
  (`agent_sessions.provider_session_id`, the switching launch's agent session moves alone), `/me` shape
  confirmed against kimi-code 2.8.1 source. Still lacks: the two-account live test
  (`docs/interface-ckx.md`, post-deploy live check).
- **All three** — refresh usage after a switch; `VERSION` bump at merge; flip the setting only after
  the engine's two-account live test passes.

### Known gaps and risks

- Phase 2 launches advertise a switch mode: interactive `cdx` TUI and `ckx` launches `restart`, Grok
  interactive private-leader launches `live` (2026-11-28); headless and `--no-leader` runs advertise
  nothing. Every engine's setting stays off until its two-account live test passes.
- Kimi `/me`: shape confirmed against kimi-code's own parser (`parseManagedUserInfoPayload`, top-level
  `user_id`, optional `email`; 2.8.1), not yet against the live API.
- Grok logins without `user_id` (decided 2026-11-28): refused with 409 `account_identity_missing`
  in a pool with an attributed account and for an enrolment next to an existing account; an operator
  naming the account and a pool of unattributed legacy accounts keep the old rules.
- Grok scopes are per launch for interactive private-leader runs, so concurrent `cgx` launches are no
  longer pinned to one account, also with live switching off. Headless and `--no-leader` runs keep
  the home scope and the next-launch switch. The agent-session move uses Kimi's
  `agent_sessions.provider_session_id` (migration 0161); Grok adds no migration.
- Grok's credit-exhaustion phrase set (`ran out of credits`, `out of credits`, `spending-limit`,
  `spending limit`, `usage limit`) comes from upstream fixtures; the SuperGrok wording is unverified.
- The `account_switch` communicator push is still relayed for Claude only; Grok launches see a
  directive at the next 60 s poll (or an `/auth` answer).
- A Codex host whose native login is another identity now gets its assigned account served on
  bootstrap instead of enrolling it.

## Addendum 2026-11-30: live switching is on by default

Operator decision: `account_live_switch_codex|grok|kimi` now reads as on when the `versions` row is
unset (`liveSwitchOn`: on unless the stored value is `'0'`; Claude stays always on). Reason: the fleet
owner gets no second Codex, Grok or Kimi accounts to run the two-account live test; the other
installations and users exercise it. A stored `'0'` (`POST /admin/accounts/live-switch/<engine>` with
`{live_switch: false}`) still switches an engine off. Unchanged: a scope moves only when every lease
advertises `switch_modes`, and `fullDrainAllowed` (drain past the hand-over ceiling) stays Claude-only
because a refused running session on the other engines is still not shown to continue elsewhere.
Without a second account nothing moves. The "default off" wording above describes phase 1.
