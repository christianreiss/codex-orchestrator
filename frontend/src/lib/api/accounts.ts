import { createQuery } from "@tanstack/svelte-query";
import { api } from "./client";
import type { AuthEngine } from "./auth";

export type LoginHealth = "ok" | "unchecked" | "rejected" | "failed" | "pending";
/** The outcome of a live login check (`live_check.code`). */
export type LiveCheckCode = "proven" | "rejected" | "login_required" | "unverifiable" | "rotated_elsewhere" | "unavailable" | "account_unusable" | "no_credentials";

export type BankedResetKind = "session" | "weekly" | "full" | "fable";
export type BankedResetState = "usable" | "held" | "pending" | "used_up" | "expired" | "gone";

/** Advice for one grant, computed by the server from the pool's pace (server text, never console math). */
export interface BankedResetAdvice {
  state: "use_now" | "window" | "hold" | "expires_unused" | "not_usable" | "on_demand";
  from: string | null;
  until: string | null;
  gain_hours: number | null;
  text: string;
}

export interface BankedResetGrant {
  grant_key: string;
  label: string;
  kind: BankedResetKind;
  state: BankedResetState;
  resets_total: number;
  resets_left: number;
  starts_at: string | null;
  ends_at: string | null;
  clears: string[];
  percent_used: Record<string, number>;
  paused: boolean;
  usable_now: boolean;
  use_requires_limit: boolean;
  unavailable_reason: string | null;
  first_seen_at: string;
  last_seen_at: string;
  advice?: BankedResetAdvice | null;
}

/** Claude's banked resets of one account; `checked_at` null means never checked (unknown, not none). */
export interface BankedResets {
  checked_at: string | null;
  eligible_at: string | null;
  source: "host" | "server_read" | null;
  eligible: boolean | null;
  ineligible_reason: string | null;
  cooldown_until: string | null;
  available: number;
  usable: number;
  used: number;
  next_expiry_at: string | null;
  likely_new_grant: { label: string; starts_at: string | null; seen_on_account_id: number } | null;
  grants: BankedResetGrant[];
}

export interface EarlyReset {
  engine: string;
  account_id: number;
  detected_at: string;
  observed_at: string;
  resets: Array<{ window: "short" | "long"; before: number; after: number; scheduled_reset_at: string; new_reset_at: string | null }>;
}

export interface ProviderAccount {
  quota_snapshot?: {
    emulation: { enabled: boolean; window_hours: 5 | 8; action: string; auto_resume: boolean };
    short: { source: string; used_percent: number; limit_seconds: number | null; resets_at: string | null; status: string } | null;
  } | null;
  quota_policy?: import("#lib/components/settings/QuotaPolicyEditor.svelte").QuotaPolicy;
  id: number;
  engine: AuthEngine;
  label: string;
  /** Provider login e-mail when the server could derive it (Claude profile). */
  email?: string | null;
  /** False when no provider identity was recorded yet, so re-logins cannot be matched to this account. */
  identity_known?: boolean;
  state: "enabled" | "paused" | "removing";
  verification_state: string;
  verification_reason: string | null;
  verification_checked_at: string | null;
  generation: number | null;
  refresh_state?: "idle" | "refreshing" | "pending_verification" | "uncertain" | "login_required";
  /** Why a refresh stopped; "refresh_rejected": a host reported the provider refused this Claude login's refresh. */
  refresh_error?: string | null;
  /** When the head's access token expires (every engine and state; null when unknown or an API key). */
  access_expires_at?: string | null;
  /** When the head's refresh token expires (Claude reports one), or null. */
  refresh_expires_at?: string | null;
  /** The head's `last_refresh`. */
  last_refresh?: string | null;
  /**
   * Server verdict on the login (docs/interface-api.md "Login health"): `ok` proven or recently checked
   * with a valid access token, `unchecked` verified but not checked since its access token expired,
   * `rejected` only a new sign-in helps, `failed` the last verification failed, `pending` never verified.
   * Absent on an older server; the console then derives it (`loginHealthOf`).
   */
  login_health?: LoginHealth;
  /** The last runner probe or provider-accepted traffic (same as `verification_checked_at`). */
  login_checked_at?: string | null;
  /** A host-reported Claude refresh rejection: when, and the reporting host's FQDN. */
  login_rejected_at?: string | null;
  login_rejected_host?: string | null;
  /** Proven to work right now (the switch-target rule), and why not. */
  proven?: boolean;
  proof_gap?: "account_unusable" | "not_verified" | "login_required" | "access_expired" | "check_stale" | "never_checked" | null;
  /**
   * The server's planned renewal of a resting Claude/Codex sign-in (`renewal`, 2026-12-15): it spends
   * the refresh token at `due_at`, once no host can still be renewing it. Null when it does not renew it.
   */
  renewal?: {
    state: "scheduled" | "overdue" | "failed";
    due_at: string;
    failure: { code: string; at: string | null; reason: string | null; attempts: number } | null;
  } | null;
  /** The provider's e-mail for this login, even when the label is custom ("Private"). */
  provider_email?: string | null;
  plan?: {
    name: string | null;
    source: "chatgpt_usage" | "claude_login" | "grok_settings" | "kimi_userinfo";
    observed_at: string | null;
    stale: boolean;
  };
  usage: {
    plan_name?: string | null;
    windows?: Array<{ kind: "five_hour" | "weekly" | "month_total" | "month_code"; used_percent: number; resets_at: string | null }>;
    supported?: boolean;
    fetched_at: string | null;
    stale: boolean;
    short_used_percent: number | null;
    short_resets_at: string | null;
    short_limit_seconds?: number | null;
    weekly_used_percent: number | null;
    weekly_resets_at: string | null;
    weekly_limit_seconds?: number | null;
    checked_at?: string | null;
    error_code?: string | null;
    /** Claude: who took the newest reading, `statusline` (a running session) or `server_read`. */
    source?: string | null;
    /** Claude: the server's last read after a reset while it still concerns the newest reading. */
    server_read?: { outcome: "read" | "no_window" | "access_expired" | "no_credentials" | "rejected" | "unavailable"; at: string; reason: string | null } | null;
    current_window?: {
      used_percent: number;
      period: "weekly" | "monthly" | null;
      starts_at: string | null;
      resets_at: string | null;
      shared: boolean | null;
    } | null;
  };
  /** `since`: when the session started; `host_reported_at`: its host's last Claude usage report, null: none (both absent on older servers). */
  sessions: Array<{ id: string; host_id: number; expires_at: string; since?: string | null; host_reported_at?: string | null; scope_id?: string; binding_generation?: number; account_switch?: AccountSwitchDirective | null; /** The model the session runs on, when known (a Mythos model needs a CVP-verified account). */ model?: string | null }>;
  /**
   * Claude: the account's organization is verified in Anthropic's Cyber Verification Program, so it may
   * serve the restricted Mythos models. Always false on other engines; absent on an older server.
   */
  cvp_verified?: boolean;
  /**
   * Claude: what Anthropic's model list said for the account's current login (the server reads it once per
   * login or token, never refreshing): `served` when it lists a Mythos model. While set, `cvp_verified`
   * follows it and the operator's switch is read-only; null: no decisive reading yet (the switch decides).
   * Absent on other engines and older servers.
   */
  cvp_detection?: { served: boolean; checked_at: string; mythos_models: string[] } | null;
  /**
   * Position in the engine's account pool, scored like live switching: `used` is max(short, weekly)
   * used percent (a passed reset is no reading, unlimited 0, an emulated block 100); `score` is `used`
   * plus the account's quota reserve (at most 100), what every ceiling compares; `short` and `weekly`
   * are the windows as scored (null without a current reading); `usable` means enabled and verified.
   * Older servers send `score` alone (then it is `used`).
   */
  pool?: { score: number | null; used?: number | null; reserve_percent?: number; reserve_releasing?: boolean; short?: number | null; weekly?: number | null; usable: boolean; emulation_blocked: boolean };
  /** Quota reserve (0-50 %): points of the subscription kept for the operator's own use. */
  reserve_percent?: number;
  /** The provider refused a turn at its usage limit: the account scores 100 until `until`. */
  quota_exhausted?: { at: string; until: string; window: "short" | "long" | null; source: string } | null;
  /** Claude: banked usage-limit resets (`cedar_ember`); absent on other engines. */
  banked_resets?: BankedResets | null;
  /** A reset before the window's schedule, detected within the last 24 h (null: none). */
  early_reset?: EarlyReset | null;
  /** The account's drain, running or ended within the last day (`POST /admin/accounts/:id/drain`). */
  drain?: AccountDrain | null;
  /** The highest drain target this account's engine allows; null where drains are not available (Grok). */
  drain_max_percent?: number | null;
  /** The highest target within the hand-over ceiling; above it (up to `drain_max_percent`) the account runs past the ceiling. */
  drain_ceiling_percent?: number | null;
  /** Overdrive: the highest target when the drain may run into the quota reserve; null without a reserve (older servers: absent). */
  drain_overdrive_max_percent?: number | null;
  /** An overdrive drain runs: the configured reserve does not count until it ends. */
  reserve_suspended?: boolean;
  /** The reserve is being released ahead of the weekly reset (`reserve_release_hours`): `pool.reserve_percent` is what still counts. */
  reserve_releasing?: boolean;
}

/**
 * An account drain: the pool loads this account up to a weekly target, then hands its sessions back.
 * At most one drain per engine is active; starting one ends the other (`superseded`).
 * `phase` is what the readings say now: `open` takes work, `queued` waits behind another engine drain,
 * `waiting` is held (`waiting_reason`, until `waiting_until` when known), `returning` is done and moves
 * sessions back, `ended` is on record for a day.
 */
export interface AccountDrain {
  account_id: number;
  target_percent: number;
  /** Every drain pulls running sessions since 2026-11-30: `true` (older records may still say `false`). */
  pull: boolean;
  started_at: string;
  /** Who started it: an operator's address, or `"auto"` for an auto-drain before the weekly reset. */
  started_by: string | null;
  /** The operator's last start or change (older servers: absent). */
  changed_at?: string;
  long_resets_at: string;
  until: string;
  state: "active" | "returning" | "ended";
  ended_at: string | null;
  ended_reason: "target_reached" | "provider_limit" | "window_reset" | "account_unusable" | "stopped" | "superseded" | null;
  /** A stop that hands the account's scopes back: no move goes onto the account until then. */
  hand_back_until?: string | null;
  phase: "open" | "queued" | "waiting" | "returning" | "ended";
  weekly_percent: number | null;
  waiting_until: string | null;
  /** Why a `waiting` drain takes no work (older servers: absent). */
  waiting_reason?: "no_reading" | "provider_limit" | "short_window" | "ceiling" | null;
  /** `queued`: the account whose drain goes first. */
  queued_behind?: number | null;
  /** Overdrive: while active the account's quota reserve does not count (absent: off). */
  overdrive?: boolean;
  /** While open: whether there is room to pull running sessions; null otherwise. */
  pull_room?: boolean | null;
  /** Handing back: running Mythos scopes stay because no other CVP-verified account can take them (older servers: absent). */
  blocked_reason?: "mythos_target_unavailable" | null;
  /** How many scopes `blocked_reason` holds on the account. */
  blocked_scopes?: number;
}

/** Who asked for a switch (`account_switch.reason`). */
export type SwitchReason = "policy" | "admin" | "host" | "agent" | "drain" | "unusable" | "model";

/** Why a pending switch of a scope ended without moving (`provider_account.switch_withdrawn`). */
export type SwitchWithdrawal = "requested" | "readings" | "expired" | "target_unavailable" | "target_unproven" | "manual" | "stale";

/** A pending account switch for one scope (host + user + native credential directory). */
export interface AccountSwitchDirective {
  account_id: number;
  account_label: string;
  /** The target's provider e-mail, when the server knows it. */
  account_email?: string | null;
  binding_generation: number;
  /** `unusable`: the policy moves the scope off an account that cannot carry on (paused, failed, sign-in needed). */
  reason: SwitchReason;
  requested_at: string;
  /** The move cannot wait for the next launch (explicit request, or the account being left cannot carry on). */
  urgent?: boolean;
}

/** How the last pause round of a scope ended. */
export interface AccountPauseOutcome {
  round: string;
  outcome: "switched" | "deadline" | "running" | "detached" | "failed" | "disabled";
  at: string;
  asked: number;
  paused: number;
  blocker: string | null;
  detail: string | null;
}

/** The pause side of a scope: whether its sessions can be held for a switch, and the running round. */
export interface AccountScopePause {
  pausable: boolean;
  blocked_by: Array<{ session_id: string; reason: "timed_lease" | "no_hooks" | "detached" | string }>;
  round: { id: string; deadline: string; ready_at: string | null; sessions: Array<{ session_id: string; state: string; reported_at: string | null }> } | null;
  last: AccountPauseOutcome | null;
  retry_at: string | null;
}

export type PolicyMode = "auto" | "manual";
export type PolicyStrategy = "balanced" | "exhaust" | "reset_aware";
export type PolicySpread = "eng" | "normal" | "locker";

/** Per-engine account distribution policy (`GET/POST /admin/accounts/policy/:engine`). */
export interface AccountPolicy {
  mode: PolicyMode;
  strategy: PolicyStrategy;
  spread: PolicySpread;
  spread_points: number;
  soft_ceiling: number;
  hard_ceiling: number;
  min_dwell_minutes: number;
  /** Pause rounds: hold a scope's sessions at their hooks so a pending switch does not wait for a gap between turns. */
  pause: "off" | "on";
  pause_after_seconds: number;
  pause_hold_seconds: number;
  /** Reset-aware: an account whose proven weekly reset is this many hours away is used up to `hard_ceiling`; 0 off. Absent on an older server. */
  use_up_before_reset_hours?: number;
  /** Every strategy: an account's quota reserve shrinks linearly to its floor over this many hours before its proven weekly reset; 0 off. Absent on an older server. */
  reserve_release_hours?: number;
  /** The points of an account's quota reserve the release never frees (0..20, default 3). Absent on an older server. */
  reserve_floor_percent?: number;
  /**
   * Auto-drain: the server drains an account to 100 % in the 24 h before its weekly reset (Claude only,
   * under the automatic policy; always false elsewhere). Absent on an older server.
   */
  auto_drain?: boolean;
}
export type AccountPolicyChanges = Partial<
  Pick<AccountPolicy, "mode" | "strategy" | "spread" | "soft_ceiling" | "hard_ceiling" | "min_dwell_minutes" | "pause" | "pause_after_seconds" | "pause_hold_seconds" | "use_up_before_reset_hours" | "reserve_release_hours" | "reserve_floor_percent" | "auto_drain">
>;

/** One live scope: every session of one user on one host shares this binding. */
export interface AccountScope {
  host_id: number;
  host_fqdn: string;
  scope_id: string;
  account_id: number;
  account_label: string;
  binding_generation: number;
  sessions: number;
  bound_at: string | null;
  /** Why the scope is on its account. A rollback after a rejected move arrives as `unusable`; `rollback` is understood but not sent today. */
  bound_reason?: SwitchReason | "rollback" | null;
  /** The account the scope was on before its last move, when known. */
  previous_account_id?: number | null;
  account_switch: AccountSwitchDirective | null;
  /**
   * The bound account cannot carry on and no account the scope may move to can take it: it stays.
   * `no_proven_target`: no other account's login is proven; `mythos_target_unavailable`: the scope
   * runs Mythos and no other CVP-verified account can take it.
   */
  attention?: { kind: "no_proven_target" | "mythos_target_unavailable"; at: string; bound_proof_gap: string | null } | null;
  /** The scope's most recent withdrawn switch within the last 6 hours. */
  last_withdrawal?: { withdrawn: SwitchWithdrawal; at: string; to_account_id: number | null; requested_reason: string | null; proof_gap: string | null } | null;
  /** Null when the server cannot pause at all (no owner runtime) or predates pause rounds. */
  pause?: AccountScopePause | null;
  /** The scope has a session on a Mythos model: it may only move to a CVP-verified account (absent on an older server). */
  requires_mythos?: boolean;
  /** What every launch of the scope can do on a switch; empty: the account changes at the next launch only. */
  switch_modes?: Array<"live" | "restart">;
}

/** Live switching of running scopes (`GET/POST /admin/accounts/live-switch/:engine`). Claude is always on. */
export interface AccountLiveSwitch {
  engine: AuthEngine;
  live_switch: boolean;
  always: boolean;
}

export type { PaceChart, PaceVerdict } from "./accounts-pace";

// policy/scopes sit under the "accounts" root, so every accounts.updated invalidation reaches them too.
export const accountsKeys = {
  all: () => ["accounts"] as const,
  pace: () => ["accounts", "pace"] as const,
  paceChart: () => ["accounts", "pace", "chart"] as const,
  policy: (engine: AuthEngine) => ["accounts", "policy", engine] as const,
  liveSwitch: (engine: AuthEngine) => ["accounts", "live-switch", engine] as const,
  scopes: (engine: AuthEngine) => ["accounts", "scopes", engine] as const,
};
export const accountsApi = {
  list: () => api.get<{ accounts: ProviderAccount[] }>("/admin/accounts"),
  update: (id: number, changes: { label?: string; state?: "enabled" | "paused"; reserve_percent?: number; cvp_verified?: boolean }) => api.patch(`/admin/accounts/${id}`, changes),
  remove: (id: number) => api.delete(`/admin/accounts/${id}`),
  policy: (engine: AuthEngine) => api.get<AccountPolicy>(`/admin/accounts/policy/${engine}`),
  setPolicy: (engine: AuthEngine, changes: AccountPolicyChanges) => api.post<AccountPolicy>(`/admin/accounts/policy/${engine}`, changes),
  liveSwitch: (engine: AuthEngine) => api.get<AccountLiveSwitch>(`/admin/accounts/live-switch/${engine}`),
  setLiveSwitch: (engine: AuthEngine, on: boolean) => api.post<AccountLiveSwitch>(`/admin/accounts/live-switch/${engine}`, { live_switch: on }),
  scopes: (engine: AuthEngine) => api.get<AccountScope[]>(`/admin/accounts/scopes?engine=${encodeURIComponent(engine)}`),
  switchScope: (input: { engine: AuthEngine; host_id: number; scope_id: string; account_id: number }) =>
    api.post<{ binding_generation: number; account_switch: AccountSwitchDirective | null }>("/admin/accounts/scopes/switch", input),
  /** A live check of the login (spends the refresh token only when no host can be using it); `live_check` is absent on an older server. */
  verify: (id: number) =>
    api.post<{ account_id?: number; verification_state: string; reason?: string | null; probe?: boolean; live_check?: { ok: boolean; code: LiveCheckCode; reason: string | null } | null; usage?: { outcome: "read" | "skipped" | "failed"; reason: string | null } | null }>(`/admin/accounts/${id}/verify`, {}),
  startDrain: (id: number, input: { target_percent?: number; overdrive?: boolean }) =>
    api.post<{ account_id: number; drain: AccountDrain; superseded?: { account_id: number; account_label: string | null }[] }>(`/admin/accounts/${id}/drain`, input),
  stopDrain: (id: number) => api.delete<{ account_id: number; drain: AccountDrain | null }>(`/admin/accounts/${id}/drain`),
  pace: () => api.get<import("./accounts-pace").QuotaPaceResponse>("/admin/accounts/pace"),
  paceChart: () => api.get<import("./accounts-pace").QuotaPaceChartResponse>("/admin/accounts/pace/chart"),
};
export function accountsQuery() {
  return createQuery(() => ({ queryKey: accountsKeys.all(), queryFn: accountsApi.list }));
}
/** Quota pace of every engine, from the server's cache (`quota.pace.updated` and `accounts.updated` refresh it). */
export function paceQuery() {
  return createQuery(() => ({ queryKey: accountsKeys.pace(), queryFn: accountsApi.pace }));
}
/** The 14-day pace charts (Accounts only); under the pace key, so the same events refresh them. */
export function paceChartQuery() {
  return createQuery(() => ({ queryKey: accountsKeys.paceChart(), queryFn: accountsApi.paceChart }));
}
