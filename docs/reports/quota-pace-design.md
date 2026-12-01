# Quota pace across accounts and resets: design proposal

> **Correction (2026-11-29).** The closed-form ceiling in section 2.3 (D_hi = min over refill
> times of current capacity plus refills before t_k, over t_k − now) is wrong whenever quota still
> expires at the ceiling rate: it counts capacity that is lost at a reset as if it carried over.
> Example with T = 95: account A at 45 % resetting in 10 h, account B at 85 % resetting in 100 h.
> The formula gives (50 + 10 + 95) / 100 = 1.55 points/h, but at that rate most of A's 50 points
> expire at 10 h and the pool runs dry; the true ceiling is 105/90 ≈ 1.17 points/h (A's refill plus
> B's 10 points over the 90 h after A's reset). The implementation does not use the closed form:
> `paceBand` in `api/src/services/quota-pace.ts` finds floor and ceiling by bisection on the
> simulation, and that search is authoritative (pinned in `api/test/unit/services/quota-pace.test.ts`;
> contract in `docs/interface-api.md` → *Quota pace*). The design shipped in cxx 0.9.219; where
> this proposal and the code differ, the code is right. Companion design:
> [account-drain-design.md](account-drain-design.md).

Status: proposal, not approved, not implemented. Written 2026-11-28 from a read of `main` 0b40c83af (source-inspected, nothing run).


## Summary

- **Model.** A new server module (`quota-pace`) answers, per engine: "at the pool's current burn rate, routed expiring-first, how much quota expires unused at each account's reset, and when does the pool run dry?" It returns:
  - a verdict: Room to spare, On course, Too hot or Unknown;
  - a band: the lowest rate that wastes nothing and the highest rate that never runs dry, in percentage points per hour and, as a rough figure, in agents;
  - per account: position against linear pace and the points that expire at its reset.
- **Delivery.** An owner worker computes it and caches it. The WebUI, `/auth` (and with it the wrapper), `GET /auth/accounts`, `quota_get`, the statusline report response and the Drain effort all read that cache. There is no pacing math in Svelte or Go.
- **v1 needs no migration.** Codex and Claude already keep change-point history. Grok and Kimi fall back to a window-average rate.

## 1. Current-state map

### Quota data by engine

| Engine | Source and cadence | Stored | History |
|---|---|---|---|
| Codex | Server poll, `ops/chatgpt-usage-worker.ts:18` every 900 s, minimum gap 300 s (`chatgpt-usage.ts:46`) | `chatgpt_usage_snapshots` (`schema.ts:1284`): primary/secondary used %, `limit_seconds`, `reset_at`, status, fetched_at | Append-only, but in owner mode an unchanged reading on the same UTC day updates RAM only (`chatgpt-usage.ts:869-879`). The DB therefore holds change points plus one row per day. Failed polls are rows too (filter on `ok`/`rate_limited`). |
| Claude | Push from the statusline: report on a changed rounded % or a 5-minute heartbeat (`claudequota/statusline.go:52`, 800 ms budget at line 59). Route `/claude/usage/report` (`routes/auth/index.ts:774`) | `claude_usage_snapshots` (`schema.ts:1344`): integer 5h/7d % plus resets | Change points only: the same reading on the same day is a RAM-only upsert (`claude-usage.ts:278-286`). Merge rule: usage only grows within one window, and a held high reading can later step down (`claude-usage.ts:152-180`), so negative steps exist. |
| Grok | Server poll every 5 min, stale after 10 min (`grok-usage.ts:16-17`) | `grok_usage_snapshots`: one row per account, one period (weekly or monthly; monthly has no `limit_seconds`, use `period_starts_at`) | None |
| Kimi | Server poll every 5 min (`kimi-usage.ts:14-15`) | `kimi_usage_snapshots`: one row per account, 5h, weekly and monthly | None |

**Owner RAM** keeps only the newest rows per account (`control-plane/state/quota.ts:22-53`; hydration predicates in `catalog.ts:371-406`). Older rows are cold DB rows, read directly as `ClaudeUsageService.history` (`claude-usage.ts:335`) and `ChatGptUsageService.history` (`chatgpt-usage.ts:479`) already do. Both methods are unused by any route.

**Retention** covers the `quota` family (`server-retention/cold.ts:40-55`): `quota_days` defaults to 7, but only once `armed` is true. `armed` defaults to false (`policy.ts:13-15`), so history is kept indefinitely by default.

`dashboard_graph_quota_snapshots` is written only for the legacy Codex account with no `accountId` (`chatgpt-usage.ts:918`). `DashboardStatsService.quotaSnapshots` (`dashboard-stats.ts:29`) is never called. It is dead.

### Freshness and state

- `quotaSnapshot` (`quota-observation.ts:27-78`) marks a window `fresh` only if observed within 600 s and its reset lies ahead.
- The list marks usage `stale` after 600 s (`provider-accounts.ts:586-587`, `612-613`). For Claude that flags every idle account. Within one window usage never falls, so an old reading is still a valid lower bound until its reset.
- Pool position (`account-switch.ts:118-140`): score is max(short, long). A passed reset counts as no reading; unlimited scores 0; an emulated block or an exhaustion marker scores 100. `usable` means enabled and verified.
- **Gap:** an account with `refresh_state: login_required` (`provider-accounts.ts:530-541`) can still count as usable.
- Exhaustion markers come from `quota-exhaustion.ts`. Recovery runs through `quota-pool.ts:55-231`; that is the other effort's ground.

### Existing pacing logic

- **Week partition** (Codex only). `ChatGptUsageService.dailyUsage` (`chatgpt-usage.ts:554-634`) computes weekly used now minus the first usable reading of the UTC day. `cdx` compares it against `100 / partition` (docs: `interface-api.md:4283`). It uses a UTC-day baseline and no reset awareness.
- **Expiring-first (`reset_aware`)**: `account-policy.ts:152-186`. It orders accounts earliest weekly deadline first, below the soft ceiling, then the hard one. The code comment already reasons in earliest-deadline-first terms. The ceiling is `policyCeiling` (`account-policy.ts:202`): the hard ceiling for exhaust and reset_aware, otherwise `quota_limit_percent`.
- **Recommendation**: `poolRecommendation` (`account-policy.ts:358-418`), built by `AccountSwitchService.poolView` (`account-switch.ts:787-829`). It reaches the wrapper through:
  - `quota_pool` on `/auth` (`withPoolExtras`, `routes/auth/index.ts:431-470`);
  - `GET /auth/accounts` (`routes/auth/index.ts:474-500`);
  - `quota_get` (`routes/quota.ts:85-116`).
  `clx accounts list` prints it at `internal/app/claude/accounts.go:189`.
- **Advice projection**: `quota-advice.ts` settings, evaluated in Go by `quotaadvice/evaluate.go:89-142` with `terminalui.ProjectUsage`/`ProjectionReady` (`terminalui/quota.go:268-293`). That is a linear window-average projection, used + (used / elapsed) × remaining, gated on at least 5 minutes and 1 % of the window elapsed.
- **Frontend helpers that do the math themselves**:
  - `poolQuotaRows`, means and mean elapsed (`dashboard/account-usage.ts:59-95`);
  - `expiringAtNextReset`, 100 − used at the first weekly reset (`account-usage.ts:114-139`, DESIGN.md:793);
  - `periodElapsedPercent` (`utils/format.ts:63`).
- **Go `poolview.ceiling`** (`poolview.go:173-178`) handles only exhaust, not reset_aware, so it disagrees with `policyCeiling` when an older server sends no `headroom`.

### Surfaces showing quota today

- **Overview → Provider usage**: `UsageTable.svelte` with `UsageMeter` (elapsed marker), `AccountGroupRow` pool meters and the "Expires at the next reset" caption (`UsageTable.svelte:120-161`).
- **Accounts**: `AccountUsage.svelte`, plus the policy form.
- **Limits**: quota policy editor and `QuotasSection` (week partition, advice).
- **TUI**: `poolview` drives the card, `status` and `doctor` for all four personas (`app/codex/main.go:1534`, `app/claude/main.go:1592`, `grok/startup.go:175`, `kimi/startup.go:164`, plus the doctors). `clx accounts list` (`accounts.go:157-190`). The statusline (`claudequota/statusline.go:175-218`) shows `5h N% · 7d N%` and the account.
- **Charts**: none. `frontend/package.json` has no chart library; only xyflow, used for topology.
- **Live updates**: owner-state tables named `*UsageSnapshots` map to `accounts.updated` (`ws/events.ts:51`, `227`). `claude.usage.updated` is published (`routes/auth/index.ts:822`) but mapped to nothing in the frontend, so outside owner mode the UI misses it.

## 2. Pacing model

### 2.1 Per account and window (descriptive)

Notation:

- **T**: the target, `policyCeiling(policy, quota_limit_percent)`. It is the routing ceiling, not 100.
- **L**: window length, `limit_seconds`. For Grok monthly, L = R − `period_starts_at`. Unknown length means unknown pace.
- **R**: reset time. **S** = R − L, the window start. **u**: used %.

Formulas:

- Elapsed fraction e = clamp((now − S) / L, 0, 1).
- Linear expected value = T·e. Delta = u − T·e.
- Rate needed to land on T at reset: (T − u) / hours to R.
- Rate, by basis:
  - `recent`: from history (2.2);
  - `window_average`: u / hours since S. Use the same readiness gate as Go's `ProjectionReady` (at least max(5 min, 1 % of L) elapsed), so the two forecasts cannot disagree.
- Projection at the account's own rate = u + rate × hours to R. It also gives the time the account reaches T.
- Mark (long window only): `ahead` if delta > +5 pp, `behind` if delta < −5 pp, otherwise `on_pace`. Under expiring-first routing, "behind" on a late-reset account is intended, so the mark is descriptive only. The verdict comes from 2.3.

**Freshness classes.** These replace the 600 s gate for pacing; the routing gate is unchanged.

| Class | Condition | Treatment |
|---|---|---|
| `fresh` | Observed within 10 min | Used as is |
| `aged` | Older, reset still ahead | Used as a lower bound (`≥86 %`) with its age shown. Confidence drops to low only if sessions are bound to the account and the reading is more than 1 h old. |
| `reset_passed` | Reset has passed | Unmeasured. Never 0 % used, never full capacity. Not counted, and named. |
| `unavailable` | Never read | Unmeasured. Not counted, and named. |

### 2.2 Burn rate from change-point history (pure function)

Input: the account's rows from cold DB over the lookback (only `ok`/`rate_limited` for Codex), plus the newest RAM row.

1. Segment the rows by reset identity: the same window if the resets differ by 10 min or less (the `RESET_SLACK_MS` already used in `claude-usage.ts:81`).
2. For each segment, the increase is max(0, last − value at the lookback start). If the window began inside the lookback, its start value is 0. Taking max(0, …) per segment, rather than summing positive steps, absorbs held-reading corrections and readings filed under the wrong account after a switch.
3. Rate = sum of segment increases / hours covered.
4. Coverage rule: the covered span is the full lookback if a reading exists at or before its start. Otherwise it runs from the first reading, and must be at least 2 h. Otherwise fall back to `window_average`.
5. No new row inside the lookback, with an older reading present, means an increase of 0. That follows from change-point storage.

Lookbacks:

- 7d window: 24 h. This is the **demand** basis; it includes nights. **Superseded 2026-12-01:** 72 h, each step weighted 2^(−age / 12 h) and divided by the weighted length of the covered span (`history_weighted`); strays filed under another account are dropped before segmenting (`withoutStrays`), and each segment sums its signed steps (unweighted equal to step 2). The flat 24 h basis stays available as `FLAT_24H_RATE` for the worked examples below.
- 5h window: 60 min. This is the "right now" basis and is used for the per-agent rate.

Grok and Kimi always use `window_average`, so their confidence is `low`.

### 2.3 Pool model, per engine and never across engines

**Accounts that are counted:** enabled, verified, `refresh_state` not `login_required`, engine switched on fleet-wide, not unlimited, and measured (`fresh` or `aged`) in the long window.

**Accounts that are excluded** are listed with a reason code: `paused`, `removing`, `unverified`, `login_required`, `unlimited`, `no_reading`, `reset_passed`. Excluded accounts are not counted as unused. This deliberately diverges from routing's `score ?? 0`, which exists to trigger a trial launch.

Emulated windows are excluded; they are a local budget, not provider quota.

**Units.** Capacity c_a = w_a·(T − u_a), using the long window only. The weight w_a defaults to 1 in v1 (see open decision 1). Pool demand D = Σ w_a·rate_a, expressed in points per hour.

**Simulation** (event-driven fluid earliest-deadline-first; pure, exact, deterministic):

- Horizon H = the latest current long reset among counted accounts, capped at 35 days (Grok monthly).
- Demand D is spent on the counted account with the earliest deadline that still has capacity and is not blocked. An exhaustion marker blocks an account until its `until` time.
- At each reset R_a, any capacity left over is **waste** for account a. The account then refills to w_a·T with deadline R_a + L.
- Any time with no capacity left is **dry**. Output: dry intervals and their total hours.
- Each account also gets a simulated trajectory (used by the v2 chart).
- v1 has no per-account rate caps.

**Band:**

- Floor D_lo is the smallest D with waste no greater than 0.5 pp. Ceiling D_hi is the largest D with no dry time. Both come from bisection on the simulation, which is monotone in D.
- Without caps they have closed forms, used as test oracles:
  - D_lo = max over deadlines d_k of (capacity due by d_k) / (d_k − now);
  - D_hi = min over refill times t_k up to H, and over H itself, of (current capacity + refills before t_k) / (t_k − now).
- If D_lo > D_hi, some waste cannot be avoided without running dry somewhere. Report both numbers and the trade-off.

**Agents, as an approximation:**

- Per-agent rate r_s = pool 60-min rate / active sessions on the engine (`provider_account_sessions` leases).
- Agents to reach the floor = ceil((D_lo − D) / r_s). Agents up to the ceiling = floor((D_hi − D) / r_s).
- Shown only if sessions ≥ 1, r_s > 0 and plans are not mixed. Wording: "about N more agents running continuously".

**How the 5 h and 7 d windows combine:**

- The 7d window is the budget. It drives the verdict, the band and waste.
- The 5h window is a short-term throttle:
  - per-account caption: "5 h limit in about 40 min" at the 60-min rate;
  - pool "right now" line: counted accounts with both windows below T, and the next 5h reset among blocked accounts.
- If the verdict is Room to spare but every counted account is at its 5h limit, the sentence adds "but every counted account is at its 5-hour limit until 14:20", so nobody adds agents that would only stall.
- There is no conversion from 5h points to 7d points in v1 (v2 adds k, the ratio of 7d change to 5h change).

**Routing assumption.** The model assumes expiring-first routing. If the policy is `balanced`, `exhaust` or `manual`, the result sets `assumes_expiring_first: true`, and the UI says real losses will be higher and links to the policy form.

### 2.4 Verdict, thresholds and hysteresis

C is the total counted capacity, W the simulated waste, S_dry the total dry hours.

| Verdict | Enter when | Leave when |
|---|---|---|
| `hot` | S_dry ≥ 1 h. Escalation is immediate. | S_dry = 0 and D ≤ 0.95·D_hi |
| `room` | W ≥ max(10 pp, 10 % of C) | W < max(5 pp, 5 % of C) |
| `on_course` | Otherwise | — |
| `unknown` | No counted account, or no rate basis | — |

- **Dwell**: a displayed verdict holds at least 15 min, except a move to `hot` or `unknown`.
- **Confidence** is `low` for: partial coverage (excluded unmeasured accounts), `window_average` basis, mixed plan names, or aged readings on an account with sessions. Low confidence never changes the verdict; it adds named reasons.
- **Hysteresis is a function input**: `paceVerdict(metrics, previous: {verdict, since} | null, now)`. The previous state lives in the owner worker's in-memory cache, one per engine. All readers (admin, every host's `/auth`, `quota_get`) read the same cache entry, so they agree. A restart starts again from the raw verdict.

### 2.5 Worked examples

**Inputs (Claude):**

- T = 95, 7d windows, now = t0. All three accounts are fresh, verified and counted. Private and DLS have no 5h reading; ICS has 5h 16 % with its reset in 4 h.
- Demand D = 0.667 pp/h: over the last 24 h Private gained 10 pp, ICS 6 pp, DLS 0, so 16/24.
- Last 60 min: 1.2 pp/h with 2 sessions, so r_s = 0.6 pp/h.

| Account | 7d used | Reset in | Elapsed e | Linear 95·e | Delta | Mark | Capacity T − u | Needed alone |
|---|---|---|---|---|---|---|---|---|
| Private | 86 | 24 h | 6/7 = 0.857 | 81.4 | +4.6 | on pace | 9 | 0.375 pp/h |
| ICS | 52 | 72 h | 4/7 = 0.571 | 54.3 | −2.3 | on pace | 43 | 0.597 pp/h |
| DLS | 15 | 120 h | 2/7 = 0.286 | 27.1 | −12.1 | behind | 80 | 0.667 pp/h |

H = 120 h, C = 132 pp.

**Band:**

- D_lo = max(9/24, 52/72, 132/120) = max(0.375, 0.722, **1.10**) = **1.10 pp/h**.
- D_hi = min(132/24, (132+95)/72, (132+95+95)/120) = min(5.5, 3.15, **2.68**) = **2.68 pp/h**. The refills are Private at 24 h and ICS at 72 h.

**Case A, D = 0.667: Room to spare.**

- Private is empty at 13.5 h, before its reset, so nothing is lost there.
- ICS runs from 13.5 h to 72 h and uses 39 pp; **4 pp expire** at 72 h.
- DLS runs from 72 h to 120 h and uses 32 pp; **48 pp expire**.
- W = 52 ≥ 13.2, so the verdict is Room to spare. Agents: floor (1.10 − 0.667) / 0.6 = 0.72, so about 1; ceiling (2.68 − 0.667) / 0.6 = 3.36, so up to 3.
- Sentence: "Room to spare: at 0.67 points/h (last 24 h) 52 points expire unused, 4 on ICS in 3 d and 48 on DLS in 5 d. At least 1.1 points/h (+0.43, about 1 more agent running continuously) uses them; above 2.7 points/h (+2.0, about 3 more) the pool runs dry before DLS resets."
- Right-now line: "5 h: ICS 16 % has room; Private and DLS have no 5-hour reading (not counted for right now)." This is the unknown path; neither shows as 0 %.

**Case B, D = 1.5: On course.**

- Private is empty at 6 h, ICS at 34.7 h, DLS at 88 h. Private's new window (refilled at 24 h) then covers until 120 h.
- W = 0, dry time 0. Ceiling headroom is +1.18 pp/h.

**Case C, D = 3.5: Too hot.**

- Private is empty at 2.6 h, ICS at 14.9 h, DLS at 37.7 h. Private's new window then lasts until 64.9 h.
- **Dry 64.9–72 h**, until ICS refills. ICS's new window lasts until 99.1 h. **Dry 99.1–120 h.** S_dry = 28 h.
- Sentence: "Too hot: at 3.5 points/h the pool runs dry in 2 d 17 h, until ICS resets 7 h later. Stay below 2.7 points/h (−0.8, about 1–2 fewer agents)."

**Hysteresis.** Starting in Room to spare, W falls to 12: it stays Room to spare, because the exit level is max(5, 6.6). W falls to 6: it becomes On course once the 15-minute dwell has passed.

## 3. Where it is computed

### Server files

- **`api/src/services/quota-pace.ts`**: the pure facade. It exports:
  - `windowPace`;
  - `historyRate` (2.2);
  - `simulatePool` (EDF);
  - `paceBand` (bisection);
  - `paceVerdict(metrics, previous, now)`;
  - `paceText` (headline, sentence, TUI line, statusline token of at most 24 characters, per-account cell text of at most 14 characters, all in English as in the CLI);
  - the type `EnginePace`.
- **`api/src/services/quota-pace/inputs.ts`**: reads accounts, policy, ceiling and exhaustion markers through the same paths as `poolQuotaState`/`poolView`. It reads cold history rows directly from the DB, as the existing `history()` methods do, merges the newest RAM row, and counts leases.
- **`api/src/services/quota-pace/cache.ts`**: one `{pace, previous}` entry per engine. `readEnginePace(engine)` never computes.
- **`api/src/ops/quota-pace-worker.ts`**: built on `startOwnerWorker`, like `account-policy-worker.ts`.
  - Dependency tables: `versions`, `providerAccounts`, `authPayloads` and the four `*UsageSnapshots`. It deliberately does not watch `providerAccountSessions`, to avoid churn.
  - `dueAt` is the earlier of now + 5 min and the next reset or marker end + 60 s.
  - It runs every enabled engine with at least one account. It publishes `quota.pace.updated {engine, verdict}` only when the rendered text or verdict changes, at most once per minute per engine.

### Routes and payloads

| Consumer | Field, read from the cache only |
|---|---|
| `GET /admin/accounts/pace` (new, `requireAdmin`, literal path for `frontend-path-coverage.test.ts`) | `{computed_at, engines: {[engine]: EnginePace}}`. Switched-off engines are omitted. On a cold cache it computes once. |
| `/auth`, `/sync/bootstrap` (`withPoolExtras`) | `quota_pool.pace: {verdict, headline, line, statusline, computed_at}` and `quota_pool.accounts[].pace` (cell text). Omitted on a cold cache, so the hot path never reads history. |
| `GET /auth/accounts` | Same `pace` and `accounts[].pace`. |
| `quota_get` (`routes/quota.ts:85`) | Top-level `pace: {verdict, sentence, confidence, band}` whenever cached, even for a single account. It is advisory: "room" means fan-out is fine, "hot" means defer optional fan-out. It never says pause; `recommendation` keeps that meaning. |
| `/claude/usage/report` response | `{status, pace?: {statusline, computed_at}}` for the statusline. |
| WebSocket | Add `quota.pace.updated` to `ws/events.ts` and to the frontend's `DEFAULT_INVALIDATIONS` as `[["accounts","pace"]]`. The query key sits under `["accounts"]`, so `accounts.updated` also refreshes it. This covers the non-owner path. |

### `EnginePace` shape (load-bearing)

```ts
{ engine, computed_at, horizon_until, target_percent, strategy, assumes_expiring_first,
  verdict: 'room'|'on_course'|'hot'|'unknown', raw_verdict, verdict_since,
  confidence: 'normal'|'low', reasons: string[],          // codes: partial_coverage, window_average, mixed_plans, aged_with_sessions
  demand: { per_hour: number|null, basis: 'history_24h'|'history_partial'|'window_average'|null,
            recent_per_hour: number|null, active_sessions: number, per_agent_per_hour: number|null },
  band: { floor_per_hour, ceiling_per_hour, add_to_floor, add_to_ceiling, agents_to_floor, agents_to_ceiling }, // nullable
  waste: { total, by_account: [{ account_id, points, at }] },
  dry: [{ from, until }],
  now: { with_room: number, counted: number, next_short_reset_at: string|null },
  accounts: [{ account_id, label, mark, mark_text, cell,
     long: WindowPace, short: WindowPace|null,
     expiring_points: number, required_per_hour: number }],   // the Drain input
  excluded: [{ account_id, label, reason }],
  text: { headline, sentence, line, statusline } }
// WindowPace: { used_percent, observed_at, freshness, resets_at, starts_at, elapsed, expected,
//   delta, rate_per_hour, rate_basis, required_per_hour, projected_own, reaches_target_at }
```

### Drain compatibility

Drain reads `readEnginePace(engine).accounts[].expiring_points`, `long.resets_at` and `required_per_hour`, which answer "is there headroom that will be wasted at reset?". It does not re-derive them. Drain's routing is the expiring-first assumption, so once Drain exposes "active", `assumes_expiring_first` can clear.

Exhaustion markers from the quota-abort work already block capacity in the simulation. The `login_required` exclusion links to the Accounts row, where the web-login effort's "Renew login" lives. No action is added here.

## 4. WebUI (DESIGN.md)

The frontend uses one query, `["accounts","pace"]` via `accountsApi.pace()`. It only formats and scales numbers; it does no pacing math.

### Overview (`/admin/dashboard`, Provider tab)

- A new `Section id="pace"`, "Quota pace", above "Provider usage". Overview pattern (DESIGN.md:69): context after Needs you, linking to the owner page.
- Content: a `<ul>` with one row per engine with a counted account. Each row shows:
  - the engine name via `engineLabel`;
  - a verdict `Badge` whose word carries the meaning (VIS-4);
  - the server sentence;
  - "Updated" `Timestamp`;
  - "Details in Accounts" (NAV-1).
- Badge variants:
  - Room to spare: `info`. Expiring quota is information, not a fault (DESIGN.md:795).
  - On course: `secondary`. It is a projection, not a confirmed success.
  - Too hot: `warning`.
  - Unknown: `outline` with "Usage unavailable".
- No tiles (VIS-5). Not added to Needs you in v1.

### Accounts (`/admin/accounts`)

A `PacePanel` `Section` for the selected engine (all engines stacked when the filter is "All"), between the table and `AccountPolicy`, because the policy is the lever. It holds a flat `<dl>` (no nested cards):

- current pace: points per hour, basis and lookback;
- "To use what expires" (floor) and "Before the pool runs dry" (ceiling), each with the agents figure when present;
- "Expires unused": per account, with its reset as a `Timestamp`;
- "Right now (5 h)": the counted accounts with room;
- "Not counted": accounts with their reason.

A `Collapsible` "How this is calculated" carries the assumptions: linear pace, expiring-first routing, unweighted points, the 24 h basis (S11 disclosure). When the strategy is not expiring-first, a muted note links to the policy form.

### Per account

- `AccountUsage.svelte` and `UsageTable` account rows get one muted caption from `mark_text`, for example "Behind linear pace by 12 points · 48 points expire at reset".
- In `UsageTable.svelte:134-139`, the frontend `expiringAtNextReset` caption is **replaced** by the server's `waste` ("Expires at the next reset at the current pace: …"). The helper and its test are removed, and the 2026-11-26 DESIGN slice (DESIGN.md:793) is superseded.
- `poolQuotaRows` stays: it averages current readings for display and projects nothing. It is recorded as debt.

### States (INT-6, INT-7)

- Loading: skeleton.
- Load failure: "Could not load quota pace" with Retry, prior data kept and labelled stale.
- Unknown: names what is missing.
- Aged readings: shown as "≥86 %, reported 2 h ago".
- Low confidence: reasons in words.
- A disconnected live transport keeps the shell's stale chip.

### Accessibility, dark mode, reflow

- Text and badge words always accompany tone.
- Tokens only, so dark mode follows.
- The `<dl>` stacks below 640 px, with no page-wide horizontal scroll at 320 px (ACC-4).
- Updates are announced through a polite live region only on a verdict change (INT-5).

### v2 timeline graph

- A new shared primitive `frontend/src/lib/components/ui/chart/TimeStrip.svelte` plus `scale.ts`. Display scaling only (VIS-1); there is no chart library today.
- Small multiples: one strip per account on a shared time axis from now − 2 d to H. Small multiples avoid categorical colours per account, which are hard to read and not status colours (VIS-4).
- Each strip draws:
  - observed used % as a solid step line;
  - the ideal 0 → T line as a thin muted line;
  - a dashed T rule;
  - the server-simulated trajectory dashed, with resets drawn as vertical drops to 0;
  - expiring points labelled at the reset;
  - dry spans as a hatched band labelled "Pool dry".
- `role="img"` with a summary `aria-label`, plus the per-account `<dl>` or table as the equivalent list (Board/graph pattern).
- No animation. A named, keyboard-scrollable local region at 320 px.
- The chart data endpoint is listed in section 6.

## 5. TUI (`wrappers/cxx`)

Go only renders server strings. Older servers omit `pace` and the output is unchanged.

- **`internal/poolview/poolview.go`**:
  - `Account` gains `Pace string \`json:"pace,omitempty"\``.
  - `QuotaPool` and `View` gain `Pace *Pace` with `{Verdict, Headline, Line, Statusline, ComputedAt}`.
  - `State` carries it, and `(*State).PaceLine()` returns "Pace: Room to spare. …".
  - The card and `status` print it as a dim line under `Note`; the minimal form adds `pace | verdict=room | …`.
  - `doctor`'s Accounts row appends `pace room` and keeps its severity (pace is advisory).
  - This covers cdx, clx, cgx and ckx (engine parity).
  - Also fix `ceiling()` so it handles reset_aware like `policyCeiling`.
- **`internal/app/claude/accounts.go`**: a PACE column after 7D, holding `accounts[].pace` or `–` (values such as `on pace`, `ahead +5`, `behind -12`, `expires 48`, `not counted`). After the Recommendation line it prints `Pace (<verdict>): <line>`. `--json` already passes the raw response through.
- **Statusline** (`claudequota/statusline.go`):
  - Decode the report response; `client.JSON(..., nil, 0)` currently discards it.
  - Store `pace` and `pace_at` in the existing report state file.
  - `renderStatusLine` appends e.g. `pool room +0.4/h` while the cached token is at most 30 min old.
  - No extra network call and no change to the 800 ms budget. The token lags by at most one report.
- **Go forecast**: `ProjectUsage` stays for the single-account card. The server's `window_average` uses the same formula and gate.
- **Version**: bump `VERSION` in `wrappers/Makefile` (currently 0.9.218) to the next free version, and run `go build ./...` and `go vet ./...`.

## 6. Implementation plan

### v1 (no migration)

**1. Server**
- `quota-pace.ts`, `quota-pace/inputs.ts`, `quota-pace/cache.ts`, `ops/quota-pace-worker.ts`, registered in `server.ts` next to the account-policy worker.
- `GET /admin/accounts/pace` in `routes/admin/accounts/index.ts`.
- Payload fields in `routes/auth/index.ts` (`withPoolExtras`, `/auth/accounts`, `/claude/usage/report`) and `routes/quota.ts`.
- `ws/events.ts`: `quota.pace.updated`.
- One advisory sentence on `pace` in `managed-account-switch-skill.ts`.

**2. Tests (api)**
- `test/unit/services/quota-pace.test.ts`:
  - worked examples A, B and C with exact waste, dry intervals and band;
  - simulation against the closed form, as property tests over random pools;
  - exhaustion marker, unlimited, reset passed, aged versus fresh, single account, mixed plans, strategy flag;
  - a hysteresis sequence.
- `quota-pace-history.test.ts`: segmenting by reset, a negative held step, a reset inside the lookback, the coverage fallback, merging the RAM row.
- Route tests:
  - admin gating and shape, switched-off engine omitted;
  - `/auth` `quota_pool.pace` present when cached and absent when cold;
  - `/auth/accounts` and `quota_get` fields;
  - the report response;
  - the worker publishes only on change.

**3. Frontend**
- `api/accounts.ts`: `pace` call and types.
- `components/accounts/PacePanel.svelte`, `components/dashboard/PaceSummary.svelte`.
- Captions in `AccountUsage.svelte` and `UsageTable.svelte`; remove `expiringAtNextReset`.
- `ws/events.ts` mapping.
- Tests: node tests for formatting helpers; `admin-accounts.spec.ts` and `admin-console.spec.ts` cases for Room to spare, Too hot, Unknown, stale, Not counted, light and dark at 1440 px and 390 px, 320 px, Axe.
- `npm run check`; rebuild `public/admin`.

**4. Go**
- poolview, accounts and statusline changes with tests:
  - pace line rendering, including the older-server case;
  - PACE column;
  - statusline cache freshness.

**5. Docs**
- `docs/interface-api.md`: a "Quota pace" subsection under Provider quota recommendation; the `/auth`, `/auth/accounts`, `quota_get`, `/claude/usage/report` and WS event additions.
- `docs/interface-clx.md`: "Pools on the card…" section (around line 2285), statusline (around 1576), `accounts list`.
- `docs/interface-cdx.md`, `docs/interface-cgx.md`, `docs/interface-ckx.md`: the pool card line.
- `docs/interface-db.md`: no schema change; pacing reads cold history; history must cover at least 1 day (2 days recommended) when retention is armed.
- `docs/OVERVIEW.md`.
- DESIGN.md: inventory rows for `/admin/dashboard` and `/admin/accounts` (lines 284 and 310), a new slice record naming its rule IDs (NAV-1/3, VIS-1/4/5, INT-5/6/7, ACC-1/4), and the supersede note on 793.
- `CHANGELOG.md` entry.

### Later

- **v2 chart**: `GET /admin/accounts/pace/:engine/timeline?days=7` returning `{from, until, now, target_percent, accounts:[{account_id, label, observed:[{t,p}], ideal:[{t,p}], projected:[{t,p}], resets:[t]}], dry:[{from,until}]}`, with at most 200 points per account, thinned server-side without losing steps. Plus `ui/chart/TimeStrip.svelte`.
- **5h-to-7d ratio k**: estimated from co-observed 5h/7d increases, with at least 20 pp of 5h change. Then per-account caps of 20·k 7d-points per hour, `drainable_before_reset`, unavoidable waste and band bisection with caps.
- **History for Grok and Kimi**:
  - migration `0154_quota_usage_history.sql`: `CREATE TABLE IF NOT EXISTS`, rows (account_id, engine, kind, used_percent DOUBLE, resets_at, observed_at), written on change;
  - catalog entry `'cold'` and a retention task in the quota family, and add it to the compaction list in `ops/retention-maintenance.ts:47`;
  - update `schema.ts` in the same commit.
- **Session-count samples** for an agents estimate over 24 h.
- **Per-account `capacity_weight`** in the Accounts quota override.
- **Thresholds editable** on `/admin/limits`.
- **Needs you** entry for Too hot with dry time within 24 h.
- **Single-account TUI pace line.**
- **Strategy-aware simulation** (balanced) to quantify the loss.
- **Retire week partition** in favour of pace.

## 7. Risks and open decisions (recommended default in bold)

1. **Plans of different sizes** (Pro, Max 5×, Max 20×). **Unweighted points; `mixed_plans` gives low confidence and hides the agents figure; weights in v2.** Deriving weights from the plan name contradicts `provider-plan.ts:1` ("never infer").
2. **Target T.** **`policyCeiling`, the routing ceiling.** Drain may use its own ~95 % target.
3. **Steady-demand assumption** (nights, weekends). **A 24 h basis, which includes idle time, plus the stated assumption.** A 7-day option comes later. *Decided 2026-12-01 by the operator:* recent behaviour weighs more, so a 12 h half-life over 72 h (section 2.2); a flat 24 h basis lagged a heavy burst by a day and averaged a burst and the quiet after it.
4. **Claude is push-only.** Use outside the fleet (claude.ai) is invisible until a fleet session reports, so demand is underestimated. **Mark aged readings; low confidence only when sessions are bound.**
5. **Integer % resolution.** **Lookbacks of at least 2 h for long-window rates.**
6. **Hysteresis kept in RAM.** **Accept that a restart resets it.** Persisting in `versions` would trigger `settings.changed` on every verdict change.
7. **Replacing `expiringAtNextReset` changes its meaning**, from 100 − used to waste at the current pace up to the ceiling. **Replace it; one rule.**
8. **Unknown accounts.** **Exclude and name them; never count as zero, never as full.** Too hot on partial coverage says "on the counted accounts".
9. **`login_required` counts as usable in `poolPosition`.** **Pace excludes it; flag the routing gap to the web-login effort; do not fix it here.**
10. **The agents figure is soft.** **Show it only with live sessions, a recent rate basis and uniform plans; word it "running continuously".**
11. **`/auth` load.** **Cache only; `pace` is omitted when the cache is cold.**
12. **Feedback with Drain.** Drain moves demand. **Drain uses its own thresholds and dwell on `expiring_points`; pace stays routing-agnostic at pool level.**
13. **Grok monthly windows** stretch the horizon. **Cap at 35 days; low confidence (window average).**
14. **Retention set very short.** **Docs plus fallback to window average; no new validation in v1.**

### Critical Files for Implementation
- /home/chris/Documents/Projects/AI/codex-orchestrator/api/src/services/account-policy.ts
- /home/chris/Documents/Projects/AI/codex-orchestrator/api/src/routes/auth/index.ts
- /home/chris/Documents/Projects/AI/codex-orchestrator/api/src/services/claude-usage.ts
- /home/chris/Documents/Projects/AI/codex-orchestrator/frontend/src/lib/components/dashboard/UsageTable.svelte
- /home/chris/Documents/Projects/AI/codex-orchestrator/wrappers/cxx/internal/poolview/poolview.go