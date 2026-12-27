import { z } from 'zod';
import type { Database } from '../db/client.js';
import type { PersistenceTransaction } from '../control-plane/persistence.js';
import { ValidationError } from '../http/errors.js';
import type { Engine } from '../util/engine.js';
import { SettingsService } from './settings.js';
import { appendAuditLog } from './audit-log.js';
import { nowIso } from '../util/timestamp.js';
import { reservePercentOf, selectAccount, selectionOrder, trialDue, weeklyDeadline, type AccountChoice, type ReserveRelease } from './account-selection.js';
import { ownerRuntimeFor } from '../control-plane/state/runtime.js';
import { effectiveReserve, readStoredDrains, type StoredDrain } from './account-drain/store.js';

/**
 * Per-engine distribution policy for a provider account pool.
 * - balanced: keep every account within `spread` points of the others; a scope
 *   moves once its account is more than the band above the least-used one.
 * - exhaust: use accounts in ID order up to the soft ceiling, then the next;
 *   when all are above it, fill up to the hard ceiling.
 * - reset_aware: like exhaust, but in the order of the weekly resets: the
 *   account whose weekly quota expires first is used first, a freshly reset
 *   one last. Quota left at a reset is lost; quota in a new window keeps.
 * - manual: no automatic moves; only explicit switches.
 *
 * `pause` is independent of the mode: with it on, a switch that has waited
 * `pause_after_seconds` for a gap between turns (or cannot wait, because its
 * account is at the limit or unusable) gets one made. No session is held
 * longer than `pause_hold_seconds`. See services/account-switch/pause.ts.
 */
export const SPREAD_POINTS = { eng: 10, normal: 20, locker: 30 } as const;

const policySchema = z
  .object({
    mode: z.enum(['auto', 'manual']),
    strategy: z.enum(['balanced', 'exhaust', 'reset_aware']),
    spread: z.enum(['eng', 'normal', 'locker']),
    soft_ceiling: z.number().int().min(50).max(99),
    hard_ceiling: z.number().int().min(50).max(100),
    min_dwell_minutes: z.number().int().min(0).max(240),
    // Pause rounds: the server asks the sessions of a scope to hold at their
    // hooks so a pending switch does not have to wait for a gap between turns.
    pause: z.enum(['off', 'on']),
    pause_after_seconds: z.number().int().min(0).max(3600),
    pause_hold_seconds: z.number().int().min(30).max(300),
    // Reset-aware only: an account whose proven weekly reset is this close is
    // used up to the hard ceiling, the soft ceiling does not hold it back. 0: off.
    use_up_before_reset_hours: z.number().int().min(0).max(72),
    // Every strategy: an account's quota reserve shrinks linearly to its floor
    // over this many hours before its proven weekly reset (`releasedReserve`). 0: off.
    reserve_release_hours: z.number().int().min(0).max(72),
    // The points of a reserve the release never frees (`reserveFloorOf`): what
    // stays for the operator's own use, such as the web chat. 0: the whole reserve is released.
    reserve_floor_percent: z.number().int().min(0).max(20),
  })
  .strict()
  .refine((p) => p.hard_ceiling >= p.soft_ceiling, { message: 'hard_ceiling must be at least soft_ceiling' });

export type StoredAccountPolicy = z.infer<typeof policySchema>;
export interface AccountPolicy extends StoredAccountPolicy {
  spread_points: number;
  /**
   * The engine's account drains that still steer (active or returning),
   * read from `versions` with the policy and never stored with it. Read-only
   * on the policy GET; see `drainOf` and services/account-drain.ts.
   */
  drains?: PolicyDrain[];
  /**
   * Stopped drains still handing their account's scopes back (`hand_back_until`
   * on the stored drain), read with the drains and never stored. See `handBackOf`.
   */
  hand_backs?: PolicyHandBack[];
  /**
   * Auto-drain (`account_auto_drain_<engine>`, read and written with the policy,
   * never inside the stored policy JSON): only where `autoDrainEngine` holds;
   * false elsewhere. See services/account-drain.ts `startAutoDrain`.
   */
  auto_drain?: boolean;
}

/** A stopped drain that hands its scopes back (services/account-drain.ts `stopDrain`). */
export interface PolicyHandBack {
  account_id: number;
  /** Always true since every drain pulls (2026-11-30); kept on the wire, the rules do not read it. */
  pull: boolean;
  /** Scopes bound to the account before this move to the policy's pick, without the dwell. */
  ended_at: string;
  /** Until then no move goes onto the account (one dwell period, at least HAND_BACK_MIN_MS). */
  until: string;
}

/** What the rules need of an account drain (services/account-drain/store.ts). */
export interface PolicyDrain {
  account_id: number;
  target_percent: number;
  /** Always true since every drain pulls (2026-11-30); kept on the wire, the rules do not read it. */
  pull: boolean;
  state: 'active' | 'returning';
  started_at: string;
  /** The operator's last start or change: scopes bound before it are pulled without the dwell. */
  changed_at?: string;
  /**
   * The drain's target replaces the pool ceiling for its account
   * (`drainCeiling`): set where a drain may go to 100 % (`fullDrainAllowed`),
   * so a turn the provider refuses continues on another account.
   */
  past_ceiling?: boolean;
  /**
   * The drained account's quota reserve. The target is a raw weekly reading
   * and the score carries the reserve, so a drain past the ceiling raises its
   * account's ceiling to target + reserve (`drainCeiling`), never past 100.
   */
  reserve?: number;
}

/**
 * Whether an engine's drain may take its account past the pool ceiling, up to
 * 100 %: the provider's refusal at the limit is then the end of the drain
 * (`provider_limit`), and the session it stopped goes on by itself because the
 * engine switches running sessions (Claude) and the `auto` policy moves them
 * and arms one continuation (watchdogs.ts, quota-switch watchdog). Codex,
 * Grok and Kimi keep the ceiling: a refused running session there is not yet
 * shown to continue on another account.
 */
export function fullDrainAllowed(engine: Engine, policy: Pick<AccountPolicy, 'mode'>): boolean {
  return ALWAYS_LIVE_SWITCH_ENGINES.has(engine) && policy.mode === 'auto';
}

/** The steering part of stored drains: ended ones have no effect. */
export function policyDrains(stored: StoredDrain[], policy?: Pick<AccountPolicy, 'mode'>, reserveOf?: (accountId: number) => number): PolicyDrain[] {
  return stored
    .filter((d) => d.state === 'active' || d.state === 'returning')
    .map((d) => {
      const reserve = reserveOf ? reservePercentOf(reserveOf(d.account_id)) : 0;
      return {
        account_id: d.account_id,
        target_percent: d.target_percent,
        pull: true,
        state: d.state as 'active' | 'returning',
        started_at: d.started_at,
        changed_at: d.changed_at,
        ...(policy && fullDrainAllowed(d.engine, policy) ? { past_ceiling: true } : {}),
        ...(reserve ? { reserve } : {}),
      };
    });
}

/** Stopped drains whose hand-back still applies: on record (24 h) with `hand_back_until`. */
export function policyHandBacks(stored: StoredDrain[]): PolicyHandBack[] {
  return stored
    .filter((d) => d.state === 'ended' && d.ended_reason === 'stopped' && d.hand_back_until && d.ended_at)
    .map((d) => ({ account_id: d.account_id, pull: true, ended_at: d.ended_at!, until: d.hand_back_until! }));
}

/** The policy with the engine's drains attached (owner snapshot readers parse the policy themselves). */
export function withDrains(policy: AccountPolicy, stored: StoredDrain[], reserveOf?: (accountId: number) => number): AccountPolicy {
  const drains = policyDrains(stored, policy, reserveOf);
  const handBacks = policyHandBacks(stored);
  return drains.length || handBacks.length
    ? { ...policy, ...(drains.length ? { drains } : {}), ...(handBacks.length ? { hand_backs: handBacks } : {}) }
    : policy;
}

export const DEFAULT_ACCOUNT_POLICY: StoredAccountPolicy = {
  mode: 'auto',
  strategy: 'balanced',
  spread: 'normal',
  soft_ceiling: 90,
  hard_ceiling: 99,
  min_dwell_minutes: 15,
  pause: 'off',
  pause_after_seconds: 120,
  pause_hold_seconds: 90,
  use_up_before_reset_hours: 24,
  reserve_release_hours: 24,
  reserve_floor_percent: 3,
};

export const accountPolicyKey = (engine: Engine) => `account_policy_${engine}`;

/**
 * Live switching: whether a running scope of an engine may be moved to another
 * account. Claude always may (its wrapper adopts new credentials at a turn
 * boundary). Codex, Grok and Kimi may unless the operator stored `'0'` for the
 * engine (`account_live_switch_<engine>`; unset reads as on since 2026-11-30:
 * no second test accounts exist for these engines, so the other installations
 * verify it) AND every lease of the scope advertises a switch mode
 * (`switch_modes`, migration 0155). With the setting off every engine but
 * Claude keeps launch-time selection exactly as before.
 */
export const ALWAYS_LIVE_SWITCH_ENGINES: ReadonlySet<Engine> = new Set<Engine>(['claude']);
export const SWITCHABLE_ENGINES: readonly Engine[] = ['claude', 'codex', 'grok', 'kimi'];
export const liveSwitchKey = (engine: Engine) => `account_live_switch_${engine}`;

/** The engine-level half of the gate, from a stored setting value. */
export function liveSwitchOn(engine: Engine, stored: string | null | undefined): boolean {
  return ALWAYS_LIVE_SWITCH_ENGINES.has(engine) || stored !== '0';
}

/** Engines whose running scopes may be moved, read through a synchronous setting lookup (owner snapshot). */
export function liveSwitchEnginesFrom(setting: (key: string) => string | null | undefined): Set<Engine> {
  return new Set(SWITCHABLE_ENGINES.filter((engine) => liveSwitchOn(engine, setting(liveSwitchKey(engine)))));
}

export async function readLiveSwitch(db: PersistenceTransaction, engine: Engine): Promise<boolean> {
  if (ALWAYS_LIVE_SWITCH_ENGINES.has(engine)) return true;
  return liveSwitchOn(engine, await new SettingsService(db).getString(liveSwitchKey(engine)));
}

/** Stores the operator's live-switching setting of a non-Claude engine (audited). */
export async function writeLiveSwitch(db: Database, engine: Engine, on: unknown, actor: string | null = null): Promise<boolean> {
  if (typeof on !== 'boolean') throw new ValidationError('live_switch must be true or false', { param: 'live_switch' });
  if (ALWAYS_LIVE_SWITCH_ENGINES.has(engine)) {
    if (!on) throw new ValidationError('Claude always switches accounts live', { param: 'live_switch' });
    return true;
  }
  const before = await readLiveSwitch(db, engine);
  await new SettingsService(db).set(liveSwitchKey(engine), on ? '1' : '0');
  if (before !== on)
    await appendAuditLog(db, {
      action: 'account.live_switch.updated',
      details: JSON.stringify({ engine, actor, before, after: on }),
      createdAt: nowIso(),
    });
  return on;
}

/**
 * What a launch can do when its scope is asked to change account:
 * - live: the native CLI adopts the new credentials in place (Claude, and in
 *   phase 2 Grok leader launches and Kimi between accounts sharing a device id);
 * - restart: the wrapper restarts its backend at an idle point (Codex
 *   app-server, Kimi `-S`). A restart is visible, so a scope that can only
 *   restart is moved only for urgent reasons (`switchUrgent`); balancing waits
 *   for the next launch.
 */
export const SWITCH_MODES = ['live', 'restart'] as const;
export type SwitchMode = (typeof SWITCH_MODES)[number];

/** Validates a wrapper's `switch_modes` and stores it as a sorted list (null: cannot switch). */
export function encodeSwitchModes(input: unknown): string | null {
  if (input === undefined || input === null) return null;
  if (!Array.isArray(input) || input.length > SWITCH_MODES.length * 2)
    throw new ValidationError('switch_modes must be a list of "live" and "restart"', { param: 'switch_modes' });
  const modes = new Set<SwitchMode>();
  for (const mode of input) {
    if (!(SWITCH_MODES as readonly unknown[]).includes(mode))
      throw new ValidationError('switch_modes must be a list of "live" and "restart"', { param: 'switch_modes' });
    modes.add(mode as SwitchMode);
  }
  return modes.size ? SWITCH_MODES.filter((m) => modes.has(m)).join(',') : null;
}

/**
 * The stored `switch_modes` of a lease from an acquire: the stated modes, or
 * for a launch that sends `switch_modes_pending: true` and no modes the empty
 * string (cxx 0.9.222: "my switch supervisor states them once it runs"); null
 * for a launch that cannot switch (an older wrapper). No migration: the
 * column stays nullable VARCHAR, and every reader decodes '' to no modes.
 */
export function encodeLeaseModes(modes: unknown, pending: unknown): string | null {
  if (pending !== undefined && pending !== null && typeof pending !== 'boolean')
    throw new ValidationError('switch_modes_pending must be true or false', { param: 'switch_modes_pending' });
  const stated = encodeSwitchModes(modes);
  if (stated) return stated;
  return pending === true ? SWITCH_MODES_PENDING : null;
}

/** Stored `switch_modes` of a lease whose launch will state its modes once its switch supervisor runs. */
export const SWITCH_MODES_PENDING = '';

/**
 * How long a lease that announced its modes as pending is left out of its
 * scope's intersection (from the lease's `createdAt`). After it a lease that
 * never stated modes counts as unable to switch, so a supervisor that crashed
 * before arming never lets its scope be switched without it.
 */
export const SWITCH_MODES_ARMING_MS = 5 * 60_000;

/** A lease whose modes are still pending inside the arming window. */
export function switchModesArming(lease: { switchModes?: string | null; createdAt?: string | null }, now = Date.now()): boolean {
  if (lease.switchModes !== SWITCH_MODES_PENDING) return false;
  const created = Date.parse(lease.createdAt ?? '');
  return Number.isFinite(created) && now - created < SWITCH_MODES_ARMING_MS;
}

export function decodeSwitchModes(stored: string | null | undefined): SwitchMode[] {
  if (!stored) return [];
  const parts = new Set(stored.split(','));
  return SWITCH_MODES.filter((m) => parts.has(m));
}

/**
 * The modes every lease of a scope advertises. A Claude scope always switches
 * live; any other scope with one lease that advertises nothing (an older
 * wrapper, a launch without an adapter) cannot be switched at all, exactly like
 * an older Claude sibling that cannot reach a turn boundary blocks a turn-gated switch. A lease
 * whose modes are still pending (`switch_modes_pending`, inside
 * `SWITCH_MODES_ARMING_MS`) is left out; a scope of only such leases cannot
 * switch.
 */
export function scopeSwitchModes(
  engine: Engine,
  leases: readonly { switchModes?: string | null; createdAt?: string | null }[],
  now = Date.now(),
): SwitchMode[] {
  if (ALWAYS_LIVE_SWITCH_ENGINES.has(engine)) return ['live'];
  const counted = leases.filter((lease) => !switchModesArming(lease, now));
  if (!counted.length) return [];
  let common: SwitchMode[] = [...SWITCH_MODES];
  for (const lease of counted) {
    const own = decodeSwitchModes(lease.switchModes);
    common = common.filter((m) => own.includes(m));
  }
  return common;
}

/**
 * Whether a move must happen in the running session rather than at the next
 * launch: an explicit request (operator, host, agent), the account the scope
 * runs on cannot carry on (paused, removed, unverified, exhausted or at the
 * policy ceiling), or a drain move (`drainPulls`): every drain pulls (operator
 * decision 2026-11-30), the operator's instruction to move running sessions
 * onto the drained account and back off it, also where that means a restart.
 * Balancing moves (re-derived from the readings) are not urgent. Live switching still gates every move: an engine with it off has
 * no switchable scopes.
 */
export function switchUrgent(
  reason: string | null | undefined,
  boundUsable: boolean,
  boundScore: number | null,
  ceiling: number,
  drainPulls = false,
): boolean {
  if (reason === 'drain' && drainPulls) return true;
  // The policy's move off a bound account that cannot carry on, or that may
  // not serve the model the scope runs (Claude Mythos on an account without
  // the CVP flag: every model request is refused).
  if (reason === 'unusable' || reason === 'model') return true;
  const derived = reason === 'policy' || reason === 'drain';
  return !derived || !boundUsable || (boundScore ?? 0) >= ceiling;
}

/**
 * Whether a move between these accounts belongs to a drain: the drain of the
 * target (a pull onto it), or the drain or hand-back of the bound account (a
 * return off it). Every drain pulls since 2026-11-30, so the stored `pull` is
 * not read. Only steering drains (active, returning) are on the policy.
 */
export function drainPulls(policy: AccountPolicy, boundId: number, targetId: number | null | undefined): boolean {
  return [boundId, targetId].some(
    (id) =>
      typeof id === 'number' &&
      (policy.drains?.some((d) => d.account_id === id) === true ||
        (id === boundId && policy.hand_backs?.some((h) => h.account_id === id) === true)),
  );
}

/**
 * Per-engine rule whether a running scope may move from one account to
 * another (phase 2: Grok equal-or-higher plan when plans are known, Kimi live
 * only between accounts sharing a device id). Absent: every usable account.
 */
export type SwitchTargetRule = (input: {
  engine: Engine;
  from: number;
  to: number;
  modes: readonly SwitchMode[];
  /** What the pool knows about its accounts (absent: nothing beyond the ids). */
  pool?: readonly SwitchTargetAccount[];
  /**
   * The scope runs a Claude Mythos model (`scopeRequiresMythos` in
   * model-entitlements.ts): only an account that may serve it is a target.
   */
  requiresMythos?: boolean;
}) => boolean;
/** One account as a target rule sees it. */
export interface SwitchTargetAccount {
  id: number;
  /** The provider plan's name (`ProviderPlan.name`) while it is trusted; null: unknown. */
  plan?: string | null;
  /** Claude: the account is marked CVP-verified and may serve Mythos (`accountHasMythos`). */
  cvp_verified?: boolean;
}

/** Grok plan tiers, lowest first, by the names `grokPlanName` stores (tier slug names or the provider's display text). */
const GROK_PLAN_RANK: Record<string, number> = { free: 0, premium: 1, supergrok: 2, supergrokheavy: 3 };

/** The tier of a stored Grok plan name, or null for an unknown or unmapped one ("Premium+" stays unmapped). */
export function grokPlanRank(name: string | null | undefined): number | null {
  if (!name) return null;
  const key = name.toLowerCase().replace(/[\s_-]/g, '');
  return Object.hasOwn(GROK_PLAN_RANK, key) ? GROK_PLAN_RANK[key]! : null;
}

/**
 * Grok (operator decision 5): a running session moves only to an account of
 * an equal or higher plan, since the model it runs may not exist on a lower
 * one. Only known plans decide: an unknown or unmapped plan on either side
 * allows the move, so a settings outage never blocks failover.
 */
export const grokPlanRule: SwitchTargetRule = ({ from, to, pool }) => {
  const rank = (id: number) => grokPlanRank(pool?.find((a) => a.id === id)?.plan);
  const current = rank(from);
  const target = rank(to);
  return current === null || target === null || target >= current;
};

/**
 * Claude (operator decision 2026-12-20): while a scope runs a Mythos model,
 * a target must be an account marked CVP-verified, since Anthropic serves
 * Mythos only to organizations verified in its Cyber Verification Program.
 * Fail-closed, unlike the Grok rule: an account the rule knows nothing about
 * is no target for such a scope. A scope without the requirement may go
 * anywhere, as before.
 */
export const claudeMythosRule: SwitchTargetRule = ({ to, pool, requiresMythos }) =>
  !requiresMythos || pool?.find((a) => a.id === to)?.cvp_verified === true;

export const SWITCH_TARGET_RULES: Partial<Record<Engine, SwitchTargetRule>> = { grok: grokPlanRule, claude: claudeMythosRule };
// Kimi needs no rule: its launches advertise `restart` only, so every usable
// account is a target, and the wrapper itself adopts a same-device-id pair in
// place instead of restarting (docs/interface-ckx.md, account switching).

/** Options of a launch reservation (`POST /auth/sessions`). */
export interface AcquireOptions {
  /** The launch's `switch_modes` (validated by `encodeSwitchModes`). */
  switchModes?: unknown;
  /** `switch_modes_pending: true`: the launch states its modes once its switch supervisor runs (`encodeLeaseModes`). */
  switchModesPending?: unknown;
  /** Soft account preference (`prefer_account_id`): used when that account can take the launch. */
  prefer?: number;
  /**
   * Accounts a NEW scope must not get (a launch retried after its first pick
   * could not be used, routes/auth `POST /auth/sessions`). A launch joining a
   * live scope keeps the scope's account regardless.
   */
  exclude?: readonly number[];
  /**
   * The model the launch runs (Claude, `POST /auth/sessions` `model`, or the
   * gateway's resolved model for a server lease); null or absent: keep what
   * the lease stored. A Mythos model in a NEW scope picks only among accounts
   * marked CVP-verified (409 `mythos_account_unavailable` otherwise).
   */
  model?: string | null;
}

function withPoints(policy: StoredAccountPolicy): AccountPolicy {
  return { ...policy, spread_points: SPREAD_POINTS[policy.spread] };
}

/** Parses a stored value; an unreadable setting falls back to the default. */
export function parseStoredPolicy(raw: string | null | undefined): AccountPolicy {
  if (!raw) return withPoints(DEFAULT_ACCOUNT_POLICY);
  try {
    const parsed = policySchema.safeParse({ ...DEFAULT_ACCOUNT_POLICY, ...JSON.parse(raw) });
    return withPoints(parsed.success ? parsed.data : DEFAULT_ACCOUNT_POLICY);
  } catch {
    return withPoints(DEFAULT_ACCOUNT_POLICY);
  }
}

export async function readAccountPolicy(db: PersistenceTransaction, engine: Engine): Promise<AccountPolicy> {
  const stored = await readStoredDrains(db, engine);
  const parsed = parseStoredPolicy(await new SettingsService(db).getString(accountPolicyKey(engine)));
  const reserves = drainReserves(db, stored, parsed);
  const policy = withDrains(parsed, stored, (id) => reserves.get(id) ?? 0);
  return { ...policy, auto_drain: await readAutoDrain(db, engine) };
}

/**
 * The reserve release of a drained account: a drain lives within one weekly
 * window (it ends `window_reset`), so its `long_resets_at` is that window's reset.
 */
export function drainReserveRelease(drain: Pick<StoredDrain, 'long_resets_at'>, policy: Pick<AccountPolicy, 'reserve_release_hours' | 'reserve_floor_percent'>, now: number): ReserveRelease {
  return reserveRelease(policy, drain.long_resets_at, now);
}

/** The quota reserves of the drained accounts (`PolicyDrain.reserve`); none without a running drain. */
function drainReserves(db: PersistenceTransaction, stored: StoredDrain[], policy: Pick<AccountPolicy, 'reserve_release_hours' | 'reserve_floor_percent'>, now = Date.now()): Map<number, number> {
  const running = stored.filter((d) => d.state === 'active' || d.state === 'returning');
  if (!running.length) return new Map();
  // An active overdrive drain suspends its account's reserve, and the release before the reset shrinks it (`effectiveReserve`).
  const owner = ownerRuntimeFor(db);
  const accounts = owner.state.snapshot().accounts;
  return new Map(running.map((d) => [d.account_id, effectiveReserve(accounts.get(d.account_id)?.reservePercent, d, drainReserveRelease(d, policy, now))]));
}

/** The reserve release of an account under an engine policy (`releasedReserve`). */
export function reserveRelease(policy: Pick<AccountPolicy, 'reserve_release_hours' | 'reserve_floor_percent'>, weeklyResetsAt: string | null | undefined, now: number): ReserveRelease {
  return { weeklyResetsAt, releaseHours: policy.reserve_release_hours ?? 0, floor: policy.reserve_floor_percent ?? 0, now };
}

/**
 * Auto-drain (operator decision 2026-11-30): an account whose weekly reset is
 * near is drained to 100 % on its own (services/account-drain.ts
 * `startAutoDrain`). Only where a drain may run past the ceiling: Claude
 * (under the `auto` policy, checked when it starts). On unless the operator
 * stored `'0'`.
 */
export const autoDrainKey = (engine: Engine) => `account_auto_drain_${engine}`;
export const autoDrainEngine = (engine: Engine) => ALWAYS_LIVE_SWITCH_ENGINES.has(engine);
export const autoDrainOn = (engine: Engine, stored: string | null | undefined) => autoDrainEngine(engine) && stored !== '0';

export async function readAutoDrain(db: PersistenceTransaction, engine: Engine): Promise<boolean> {
  return autoDrainEngine(engine) && autoDrainOn(engine, await new SettingsService(db).getString(autoDrainKey(engine)));
}

async function writeAutoDrain(db: Database, engine: Engine, on: unknown, actor: string | null): Promise<void> {
  if (typeof on !== 'boolean') throw new ValidationError('auto_drain must be true or false', { param: 'auto_drain' });
  if (!autoDrainEngine(engine)) {
    if (on) throw new ValidationError('Auto-drain is available for Claude only', { param: 'auto_drain' });
    return;
  }
  const before = await readAutoDrain(db, engine);
  await new SettingsService(db).set(autoDrainKey(engine), on ? '1' : '0');
  if (before !== on)
    await appendAuditLog(db, { action: 'account.auto_drain.updated', details: JSON.stringify({ engine, actor, before, after: on }), createdAt: nowIso() });
}

export async function writeAccountPolicy(
  db: Database,
  engine: Engine,
  patch: unknown,
  actor: string | null = null,
): Promise<AccountPolicy> {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch))
    throw new ValidationError('policy must be an object');
  // `drains` is read-only (account drains have their own routes): a console
  // that sends back what it read must not fail the strict schema.
  const { drains: _readOnly, hand_backs: _readOnlyHandBacks, auto_drain: autoDrain, ...input } = patch as Record<string, unknown>;
  const current = await readAccountPolicy(db, engine);
  const { spread_points: _ignored, drains: _drains, hand_backs: _handBacks, auto_drain: _autoDrain, ...stored } = current;
  const parsed = policySchema.safeParse({ ...stored, ...input });
  if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? 'Invalid account policy');
  if (autoDrain !== undefined) await writeAutoDrain(db, engine, autoDrain, actor);
  await new SettingsService(db).set(accountPolicyKey(engine), JSON.stringify(parsed.data));
  // The policy moves running sessions between subscriptions: who changed it,
  // and from what, belongs in the audit log like a quota policy change.
  if (JSON.stringify(stored) !== JSON.stringify(parsed.data))
    await appendAuditLog(db, {
      action: 'account.policy.updated',
      details: JSON.stringify({ engine, actor, before: stored, after: parsed.data }),
      createdAt: nowIso(),
    });
  const written = withPoints(parsed.data);
  return {
    ...written,
    ...(current.drains ? { drains: current.drains } : {}),
    ...(current.hand_backs ? { hand_backs: current.hand_backs } : {}),
    auto_drain: await readAutoDrain(db, engine),
  };
}

export interface PolicyCandidate extends AccountChoice {
  /** Unmeasured accounts count as unused for comparisons. */
  score: number | null;
  /** The weekly window as scored (null: no current reading). Only drains read it. */
  weekly?: number | null;
  /** The account's quota reserve (already added to `score`); absent: none. Only the soft preference reads it. */
  reserve?: number;
  /** The account has a 5-hour window on record (`rankDeadline`). Every candidate builder sets it. */
  fiveHour?: boolean;
}

const effective = (score: number | null) => score ?? 0;
const exhausts = (policy: AccountPolicy) => policy.mode === 'auto' && policy.strategy === 'exhaust';
const resetAware = (policy: AccountPolicy) => policy.mode === 'auto' && policy.strategy === 'reset_aware';

/**
 * Reset-aware guards for moving a running scope (a launch has no prompt cache
 * to lose and ignores them): the target's weekly reset must be at least
 * RESET_LEAD_MS earlier than the current account's, at least RESET_HORIZON_MS
 * away, and the target needs RESET_ROOM_POINTS of room below its ceiling.
 */
export const RESET_LEAD_MS = 3_600_000;
export const RESET_HORIZON_MS = 1_800_000;
export const RESET_ROOM_POINTS = 5;

interface Ranked {
  id: number;
  score: number | null;
  weeklyResetsAt?: string | null;
  active?: number;
  /** The weekly window as scored; account drains and `rankDeadline` read it. */
  weekly?: number | null;
  /** The account has a 5-hour window on record (`rankDeadline`). */
  fiveHour?: boolean;
}

/** Why a sign-in is not proven (`proof_gap`), finishing "its sign-in needs a check: …". */
const PROOF_GAP_WORDS: Record<string, string> = {
  access_expired: 'its access token has expired',
  check_stale: 'its last check is older than 30 minutes',
  never_checked: 'it has never been checked',
  not_verified: 'it is not verified',
};

/**
 * How soon a 5-hour account behind its weekly pace ranks in the reset-aware
 * order (`rankDeadline`): as if its week ended this soon.
 */
export const FIVE_HOUR_RANK_MS = 24 * 3_600_000;
/**
 * Weekly points one full 5-hour window can spend, measured on a Claude Max
 * account 2026-12-03 to 12-09 (59 % of 5 h -> +16 weekly, 95 % -> +24,
 * 100 % -> +23). A 5-hour account stays preferred while it is less than one
 * such window ahead of its weekly pace, so every fresh window gets used.
 */
export const FIVE_HOUR_WINDOW_WEEKLY_POINTS = 25;
const WEEK_MS = 7 * 86_400_000;

/**
 * The deadline the reset-aware order compares. Usually the weekly reset
 * (`weeklyDeadline`). An account with a 5-hour window can spend only one
 * window's worth at a time (FIVE_HOUR_WINDOW_WEEKLY_POINTS), and a window
 * left unused is gone. Kept for the end of its week, its quota runs dry
 * against the 5-hour limit while the accounts without one are already full
 * (operator report 2026-12-09). So while such an account is less than one
 * window ahead of its weekly pace (weekly used below the share of its week
 * that has passed plus one window), it ranks as if its week ended within
 * FIVE_HOUR_RANK_MS. An account without a 5-hour window that resets sooner
 * still goes first. Further ahead the preference ends, so the 5-hour
 * account is spread over its week instead of being run dry early. A full
 * 5-hour window puts it behind the ceilings by its score anyway, and only
 * until that window resets.
 *
 * `preferred` are the accounts of the pool that hold this preference
 * (`fiveHourPreferred`); by default the account is judged on its own.
 */
export function rankDeadline(account: Ranked, now: number, preferred: ReadonlySet<number> = fiveHourPreferred([account], now)): number | null {
  const deadline = weeklyDeadline(account.weeklyResetsAt, now);
  return deadline !== null && preferred.has(account.id) ? Math.min(deadline, now + FIVE_HOUR_RANK_MS) : deadline;
}

/**
 * The accounts of a pool that hold the 5-hour preference of `rankDeadline`:
 * every 5-hour account less than one window ahead of its weekly pace, and
 * every 5-hour account whose week ends before such a one. Among 5-hour
 * accounts the one that expires first is used first, until it is full
 * (operator decision 2026-12-27): without the second half it would lose its
 * place to the later one at the pace line and get it back an hour later, and
 * the running scopes would move back and forth. They tie in `rankDeadline`,
 * so their real weekly resets decide (`resetAwareOrder`, `resetLead`).
 */
export function fiveHourPreferred(pool: readonly Ranked[], now: number): ReadonlySet<number> {
  const dated = pool.flatMap((a) => {
    const reset = a.fiveHour && typeof a.weekly === 'number' ? weeklyDeadline(a.weeklyResetsAt, now) : null;
    if (reset === null) return [];
    const elapsed = Math.min(1, Math.max(0, 1 - (reset - now) / WEEK_MS));
    return [{ id: a.id, reset, onPace: a.weekly! < elapsed * 100 + FIVE_HOUR_WINDOW_WEEKLY_POINTS }];
  });
  const last = Math.max(-Infinity, ...dated.filter((a) => a.onPace).map((a) => a.reset));
  return new Set(dated.filter((a) => a.reset <= last).map((a) => a.id));
}

/**
 * How much earlier `target` expires than `current` for a move of a running
 * scope (ms; negative: later), or null when the target has no proven weekly
 * reset. It compares the deadlines of the order (`rankDeadline`), but two
 * accounts that both hold the 5-hour preference by their real weekly resets:
 * the preference puts both at "within 24 h", and that tie kept every running
 * scope on the later one while the earlier one expired unused (incident
 * 2026-12-27: 4 % used and 17 h earlier, against 33 %).
 */
function resetLead(current: Ranked, target: Ranked, now: number, preferred: ReadonlySet<number>): number | null {
  const real = preferred.has(current.id) && preferred.has(target.id);
  const deadline = (a: Ranked) => (real ? weeklyDeadline(a.weeklyResetsAt, now) : rankDeadline(a, now, preferred));
  const to = deadline(target);
  return to === null ? null : (deadline(current) ?? Infinity) - to;
}

/** Whether `rankDeadline` moved the account forward: a 5-hour account within one window of its weekly pace. */
export function fiveHourAhead(account: Ranked, now: number): boolean {
  const deadline = weeklyDeadline(account.weeklyResetsAt, now);
  return deadline !== null && (rankDeadline(account, now) ?? deadline) < deadline;
}

/**
 * Account drains (services/account-drain.ts). A drain is an operator override
 * on top of the strategy, applied before the mode check so it holds under the
 * manual policy too: starting a drain is the explicit instruction.
 * 1. Launch: the open drained account wins.
 * 2. Hold: a scope on an open drained account stays; the ceiling still applies.
 * 2b. Leave: a scope whose account is at or above the soft ceiling, and which
 *    the strategy moves anyway, goes to the open drained account first (the
 *    one with the earliest weekly reset), in every strategy; the dwell rules
 *    of that move are the strategy's. Where the strategy keeps the scope only
 *    the pull (rule 4, with its room and dwell guards) moves it, and under the
 *    manual policy the strategy moves nothing.
 *    The hard-ceiling move already prefers the open drain (`preferredTarget`).
 *    Both, like the pull, prefer the drain only with DRAIN_PULL_ROOM_POINTS
 *    of room (`drainRoom`): a running scope moved onto the last few points
 *    is refused within minutes, background subagents included (report
 *    2026-12-09). Without that room the drain is an account like the others
 *    to the strategy, and launches still take it while it is open.
 * 3. Return: once the account reached its target (or was latched returning) its
 *    scopes move to the policy's pick among the other accounts at once, without
 *    the dwell; with no headroom elsewhere they stay.
 * 4. Pull (every drain since 2026-11-30; the stored `pull` is no longer a
 *    choice): a scope elsewhere moves onto the open drained account when
 *    it has DRAIN_PULL_ROOM_POINTS of room below its target and the ceiling,
 *    the scope's dwell has passed or the scope was bound before the operator
 *    last started or changed the drain (`changed_at`: an operator action is not
 *    held by the dwell), and nobody (admin, host, agent) moved that scope since
 *    the drain began.
 * 5. Hand-back: every stopped drain (before 2026-11-30: one with `pull`, or
 *    one returning; older stops keep what they recorded) moves the
 *    scopes bound to its account before the stop to the policy's pick, without
 *    the dwell, and no move goes onto that account for one dwell period
 *    (`hand_backs`, at least HAND_BACK_MIN_MS).
 * A reached drain is no target of launches or moves while any other account
 * remains, so a target below the strategy's own thresholds cannot bounce a
 * scope back and forth. At most one drain per engine is active
 * (services/account-drain.ts); legacy duplicates: earliest weekly reset first, then ID.
 */
export const DRAIN_PULL_ROOM_POINTS = 5;
/** The shortest hand-back exclusion, also under a dwell of 0, so a stopped drain does not attract its scopes back at once. */
export const HAND_BACK_MIN_MS = 15 * 60_000;

/** The hand-back of a stopped drain on the account, while it is on record. */
export function handBackOf(policy: AccountPolicy, accountId: number): PolicyHandBack | undefined {
  return policy.hand_backs?.find((h) => h.account_id === accountId);
}

/**
 * The accounts without a hand-back exclusion now. A move has its own account
 * to stay on, so it never falls back; a launch takes an excluded account when
 * nothing else remains (`fallback`).
 */
function notHandedBack<T extends Ranked>(policy: AccountPolicy, accounts: T[], now: number, fallback = false): T[] {
  if (!policy.hand_backs?.length) return accounts;
  const rest = accounts.filter((a) => !policy.hand_backs!.some((h) => h.account_id === a.id && now < Date.parse(h.until)));
  return rest.length || !fallback ? rest : accounts;
}

export function drainOf(policy: AccountPolicy, accountId: number): PolicyDrain | undefined {
  return policy.drains?.find((d) => d.account_id === accountId);
}

/**
 * The ceiling of a drained account: the pool ceiling, or the drain's target
 * when it runs past the ceiling (`past_ceiling`, a target above it). The
 * target is a raw reading and the score carries the account's quota reserve,
 * so the raised ceiling is target + reserve (at most 100): the drain stops at
 * its target, which `drainMaxTarget` keeps below 100 - reserve.
 */
export function drainCeiling(drain: PolicyDrain | undefined, ceiling: number): number {
  return drain?.past_ceiling && drain.state === 'active' ? Math.max(ceiling, Math.min(100, drain.target_percent + (drain.reserve ?? 0))) : ceiling;
}

/** The ceiling that applies to `accountId`: the pool ceiling unless its drain runs past it. */
export function accountCeiling(policy: AccountPolicy, accountId: number, ceiling: number): number {
  return policy.drains?.length ? drainCeiling(drainOf(policy, accountId), ceiling) : ceiling;
}

/** The drained account takes work now: active, weekly reading below target, score below its ceiling. */
export function drainOpen(drain: PolicyDrain | undefined, account: Ranked, ceiling: number): boolean {
  return (
    !!drain &&
    drain.state === 'active' &&
    typeof account.weekly === 'number' &&
    account.weekly < drain.target_percent &&
    effective(account.score) < drainCeiling(drain, ceiling)
  );
}

/** The drain has done its work: target reached by the reading, or latched returning. */
export function drainReached(drain: PolicyDrain | undefined, account: Ranked): boolean {
  return !!drain && (drain.state === 'returning' || (typeof account.weekly === 'number' && account.weekly >= drain.target_percent));
}

const spent = (policy: AccountPolicy, account: Ranked) => drainReached(drainOf(policy, account.id), account);

function drainOrder<T extends Ranked>(accounts: T[], now: number): T[] {
  const deadline = (a: T) => weeklyDeadline(a.weeklyResetsAt, now) ?? Infinity;
  return [...accounts].sort((a, b) => (deadline(a) === deadline(b) ? a.id - b.id : deadline(a) < deadline(b) ? -1 : 1));
}

function openDrains<T extends Ranked>(policy: AccountPolicy, accounts: T[], ceiling: number, now: number): T[] {
  return drainOrder(accounts.filter((a) => drainOpen(drainOf(policy, a.id), a, ceiling)), now);
}

/** The open drain has DRAIN_PULL_ROOM_POINTS of room below its target and its ceiling: it may take a running scope. */
function drainRoom(drain: PolicyDrain | undefined, account: Ranked, ceiling: number): boolean {
  return (
    !!drain &&
    drainOpen(drain, account, ceiling) &&
    (account.weekly as number) <= drain.target_percent - DRAIN_PULL_ROOM_POINTS &&
    effective(account.score) <= drainCeiling(drain, ceiling) - DRAIN_PULL_ROOM_POINTS
  );
}

/** The open drains a running scope may move onto (`drainRoom`), earliest weekly reset first. */
function roomyDrains<T extends Ranked>(policy: AccountPolicy, accounts: T[], ceiling: number, now: number): T[] {
  return drainOrder(accounts.filter((a) => drainRoom(drainOf(policy, a.id), a, ceiling)), now);
}

/** The accounts other than reached drains, or all of them when nothing else remains. */
function unspent<T extends Ranked>(policy: AccountPolicy, accounts: T[]): T[] {
  if (!policy.drains?.length) return accounts;
  const rest = accounts.filter((a) => !spent(policy, a));
  return rest.length ? rest : accounts;
}

const explicitBinding = (reason: string | null | undefined) => reason === 'admin' || reason === 'host' || reason === 'agent';

function drainPull(
  policy: AccountPolicy,
  others: PolicyCandidate[],
  boundAt: string | null,
  boundReason: string | null,
  ceiling: number,
  now: number,
): PolicyCandidate | null {
  const bound = boundAt ? Date.parse(boundAt) : NaN;
  const dwelling = Number.isFinite(bound) && now - bound < policy.min_dwell_minutes * 60_000;
  const targets = others.filter((a) => {
    const drain = drainOf(policy, a.id);
    if (!drain || !drainRoom(drain, a, ceiling)) return false;
    // The dwell protects the strategy's own moves; the operator's start or change of the drain is not held by it.
    if (dwelling && bound > Date.parse(drain.changed_at ?? drain.started_at)) return false;
    // An explicit move away since the drain began is never undone.
    return !(explicitBinding(boundReason) && Number.isFinite(bound) && bound >= Date.parse(drain.started_at));
  });
  return drainOrder(targets, now)[0] ?? null;
}

/**
 * Whether the soft ceiling no longer holds an account back (reset-aware,
 * operator decision 2026-12-14): its proven weekly reset (`weeklyDeadline`,
 * never a guess or the 5-hour ranking) is within `use_up_before_reset_hours`.
 * The quota above the soft ceiling would expire unused at that reset. Its last
 * few points (`thinNearReset`) are left alone while another account has room:
 * a session that cannot switch live would run into the provider limit there.
 */
export function usesUpBeforeReset(policy: Pick<AccountPolicy, 'use_up_before_reset_hours'>, account: { weeklyResetsAt?: string | null }, now: number): boolean {
  const hours = policy.use_up_before_reset_hours ?? 0;
  if (hours <= 0) return false;
  const deadline = weeklyDeadline(account.weeklyResetsAt, now);
  return deadline !== null && deadline - now <= hours * 3_600_000;
}

/**
 * An account past its soft ceiling that only `usesUpBeforeReset` keeps in the
 * first group, with less than RESET_ROOM_POINTS left below the hard ceiling. A
 * running scope does not move onto it (the rebuilt cache is not worth a few
 * points; operator report 2026-12-09), and a launch takes it only when no other
 * account is below the hard ceiling: a launch that cannot switch live, or an
 * engine with live switching off, would run into the provider limit within
 * minutes (review AC-10, 2026-12-15).
 */
function thinNearReset(policy: AccountPolicy, account: Pick<Ranked, 'score' | 'weeklyResetsAt'>, now: number): boolean {
  const score = effective(account.score);
  return score >= policy.soft_ceiling && score > policy.hard_ceiling - RESET_ROOM_POINTS && usesUpBeforeReset(policy, account, now);
}

/**
 * 0: below the soft ceiling, 1: below the hard ceiling, 2: at or above it. An
 * account near its weekly reset (`usesUpBeforeReset`) is 0 up to the hard ceiling.
 */
function ceilingTier(policy: AccountPolicy, account: Pick<Ranked, 'score' | 'weeklyResetsAt'>, now: number): 0 | 1 | 2 {
  const score = effective(account.score);
  if (score >= policy.hard_ceiling) return 2;
  return score < policy.soft_ceiling || usesUpBeforeReset(policy, account, now) ? 0 : 1;
}

/**
 * The reset-aware order: accounts below the soft ceiling first, then those
 * below the hard ceiling, each group by weekly reset, earliest first. An
 * account whose proven weekly reset is within `use_up_before_reset_hours`
 * counts with the first group up to the hard ceiling (`ceilingTier`), so its
 * last points go before they expire. Accounts that tie because both hold the
 * 5-hour preference (`rankDeadline`) go by their real weekly reset. This is
 * earliest-deadline-first, which leaves the least quota to expire whatever the
 * demand turns out to be; the needed burn rate (unused share / time left) only
 * describes the urgency, sorting by it would strand a small early remainder
 * behind a large later one. An account without a proven reset
 * (`weeklyDeadline`) sorts after every dated one, so missing data never looks
 * urgent. Accounts at the hard ceiling come last, least used first.
 */
export function resetAwareOrder<T extends Ranked>(policy: AccountPolicy, accounts: T[], now: number, preferred = fiveHourPreferred(accounts, now)): T[] {
  const key = (a: T) => {
    const tier = ceilingTier(policy, a, now);
    const reset = tier === 2 ? null : weeklyDeadline(a.weeklyResetsAt, now);
    return { tier, deadline: reset === null ? Infinity : (rankDeadline(a, now, preferred) ?? reset), reset: reset ?? Infinity };
  };
  return accounts
    .map((account) => ({ account, ...key(account) }))
    .sort(
      (a, b) =>
        a.tier - b.tier ||
        (a.deadline === b.deadline ? 0 : a.deadline < b.deadline ? -1 : 1) ||
        (a.reset === b.reset ? 0 : a.reset < b.reset ? -1 : 1) ||
        effective(a.account.score) - effective(b.account.score) ||
        (a.account.active ?? 0) - (b.account.active ?? 0) ||
        a.account.id - b.account.id,
    )
    .map((entry) => entry.account);
}

function resetAwareLaunch(
  policy: AccountPolicy,
  candidates: PolicyCandidate[],
  threshold: number,
  now: number,
): PolicyCandidate | null {
  // No weekly reset is known anywhere in the pool (no readings yet, or an
  // engine that reports none): nothing can be ordered by expiry.
  if (!candidates.some((a) => weeklyDeadline(a.weeklyResetsAt, now) !== null))
    return selectAccount(candidates, threshold, now) as PolicyCandidate | null;
  // A never-measured idle account takes one launch to publish a reading. An
  // account whose recorded reset has passed is not tried: it is in a new
  // window and is the one to save.
  const trials = candidates.filter((a) => !a.weeklyResetsAt && trialDue(a, now));
  if (trials.length) return trials.sort(selectionOrder)[0]!;
  const order = resetAwareOrder(policy, candidates, now);
  return order.find((a) => ceilingTier(policy, a, now) < 2 && !thinNearReset(policy, a, now)) ?? order[0]!;
}

/** Account a new launch should take under the policy. */
export function selectForLaunch(
  policy: AccountPolicy,
  candidates: PolicyCandidate[],
  threshold: number,
  now: number,
): PolicyCandidate | null {
  if (!candidates.length) return null;
  candidates = notHandedBack(policy, candidates, now, true);
  if (policy.drains?.length) {
    const open = openDrains(policy, candidates, policyCeiling(policy, threshold), now);
    if (open.length) return open[0]!;
    candidates = unspent(policy, candidates);
  }
  if (exhausts(policy)) return exhaustTarget(policy, candidates);
  if (resetAware(policy)) return resetAwareLaunch(policy, candidates, threshold, now);
  return selectAccount(candidates, threshold, now) as PolicyCandidate | null;
}

/**
 * The account a soft launch preference (`prefer_account_id`, `<engine> accounts
 * use`) names, when it may take the launch: it is in the pool and, when it
 * keeps a quota reserve, its score with the reserve added is below its ceiling
 * (a soft choice never spends the operator's reserve). Undefined: the policy
 * chooses as if nothing had been asked. Without a reserve the preference wins
 * as before, whatever the account's usage.
 */
export function softPreference<T extends PolicyCandidate>(policy: AccountPolicy, pool: readonly T[], soft: number, threshold: number): T | undefined {
  const account = pool.find((a) => a.id === soft);
  if (!account || !(account.reserve ?? 0)) return account;
  return effective(account.score) < accountCeiling(policy, account.id, policyCeiling(policy, threshold)) ? account : undefined;
}

/** The usage ceiling an account may reach before it must hand over. */
export function policyCeiling(policy: AccountPolicy, limitPercent: number): number {
  return exhausts(policy) || resetAware(policy) ? policy.hard_ceiling : limitPercent;
}

/** The account the policy would move to among `others` (exhaust order, reset order or least used). */
function preferredTarget<T extends Ranked>(
  policy: AccountPolicy,
  others: T[],
  ceiling: number,
  now: number = Date.now(),
): T | undefined {
  let headroom = others.filter((a) => effective(a.score) < accountCeiling(policy, a.id, ceiling));
  if (policy.drains?.length) {
    // The callers move running scopes or say where one would go: the drain needs room for it.
    const open = roomyDrains(policy, headroom, ceiling, now);
    if (open.length) return open[0];
    headroom = unspent(policy, headroom);
  }
  if (resetAware(policy)) {
    // A running scope skips an account used up near its reset that has only a few points left.
    const order = resetAwareOrder(policy, headroom, now);
    return order.find((a) => !thinNearReset(policy, a, now)) ?? order[0];
  }
  if (exhausts(policy))
    return (
      [...headroom].sort((a, b) => a.id - b.id).find((a) => effective(a.score) < policy.soft_ceiling) ??
      [...headroom].sort((a, b) => a.id - b.id)[0]
    );
  return [...headroom].sort((a, b) => effective(a.score) - effective(b.score) || a.id - b.id)[0];
}

/**
 * Where a running scope moves under the reset-aware strategy once its dwell
 * has passed, or null to stay. Leaving an account that crossed a ceiling for
 * one still under it needs no further reason. Between accounts on the same
 * side of the ceilings the scope only moves towards a proven earlier weekly
 * reset, and only when the guards above say the cache rebuild is worth it.
 */
function resetAwareMove(
  policy: AccountPolicy,
  current: PolicyCandidate,
  others: PolicyCandidate[],
  now: number,
): PolicyCandidate | null {
  const tier = ceilingTier(policy, current, now);
  // Judged with the bound account, as a launch sees the pool.
  const preferred = fiveHourPreferred([current, ...others], now);
  for (const target of resetAwareOrder(policy, others, now, preferred)) {
    const targetTier = ceilingTier(policy, target, now);
    if (targetTier === 2 || targetTier > tier) return null;
    // A running scope goes onto an account past its soft ceiling (near its reset) only with
    // RESET_ROOM_POINTS left: a few points are not worth a rebuilt cache. Launches take them
    // only when nothing else is below the hard ceiling (`resetAwareLaunch`).
    if (targetTier < tier && thinNearReset(policy, target, now)) continue;
    if (targetTier < tier) return target;
    // The order's own deadlines, so a launch pick is also where a running scope settles.
    const lead = resetLead(current, target, now, preferred);
    // Sorted by deadline: no later entry of this tier has an earlier one.
    if (lead === null || lead < RESET_LEAD_MS) return null;
    const limit = tier === 0 && !usesUpBeforeReset(policy, target, now) ? policy.soft_ceiling : policy.hard_ceiling;
    const reset = weeklyDeadline(target.weeklyResetsAt, now);
    if (reset !== null && reset - now >= RESET_HORIZON_MS && effective(target.score) <= limit - RESET_ROOM_POINTS) return target;
  }
  return null;
}

function exhaustTarget(policy: AccountPolicy, candidates: PolicyCandidate[]): PolicyCandidate {
  const ordered = [...candidates].sort((a, b) => a.id - b.id);
  return (
    ordered.find((a) => effective(a.score) < policy.soft_ceiling) ??
    ordered.find((a) => effective(a.score) < policy.hard_ceiling) ??
    [...ordered].sort((a, b) => effective(a.score) - effective(b.score) || a.id - b.id)[0]!
  );
}

/** A move of a running scope and who asks for it: the strategy (`policy`) or an account drain (`drain`). */
export interface RebalanceMove {
  target: PolicyCandidate;
  reason: 'policy' | 'drain';
}

/**
 * Where a running scope should move, or null to stay. `boundAt` is when the
 * scope last changed account; moves wait for the minimum dwell. `boundReason`
 * is why it did (null: at launch); a drain never pulls a scope that was moved
 * explicitly after the drain began.
 */
export function rebalanceTarget(
  policy: AccountPolicy,
  currentId: number,
  candidates: PolicyCandidate[],
  boundAt: string | null,
  now: number,
  limitPercent = 100,
  boundReason: string | null = null,
): PolicyCandidate | null {
  return rebalanceMove(policy, currentId, candidates, boundAt, now, limitPercent, boundReason)?.target ?? null;
}

export function rebalanceMove(
  policy: AccountPolicy,
  currentId: number,
  candidates: PolicyCandidate[],
  boundAt: string | null,
  now: number,
  limitPercent = 100,
  boundReason: string | null = null,
): RebalanceMove | null {
  const current = candidates.find((a) => a.id === currentId);
  const ceiling = policyCeiling(policy, limitPercent);
  // A stopped drain hands back the scopes bound to it before the stop: the operator's action, so no dwell.
  const back = handBackOf(policy, currentId);
  if (back && !policy.drains?.some((d) => d.account_id === currentId) && !(boundAt && Date.parse(boundAt) > Date.parse(back.ended_at))) {
    const others = candidates.filter((a) => a.id !== currentId && !spent(policy, a));
    const target = preferredTarget(policy, others, ceiling, now);
    return target ? { target, reason: 'drain' } : null;
  }
  // No move goes onto an account handing back its scopes.
  const movable = notHandedBack(policy, candidates.filter((a) => a.id !== currentId), now);
  if (policy.drains?.length && current) {
    const others = movable;
    const own = drainOf(policy, currentId);
    if (drainReached(own, current)) {
      // Back to the pool at once; never onto another drain that is done.
      const target = preferredTarget(policy, others.filter((a) => !spent(policy, a)), ceiling, now);
      return target ? { target, reason: 'drain' } : null;
    }
    if (drainOpen(own, current, ceiling)) return null;
    const pulled = drainPull(policy, others, boundAt, boundReason, ceiling, now);
    if (pulled) return { target: pulled, reason: 'drain' };
  }
  let target = strategyTarget(policy, currentId, unspent(policy, movable), current, boundAt, now, limitPercent);
  if (!target) return null;
  // Rule 2b: a scope that must leave its account at the soft ceiling goes to the open drain first, when it has room.
  if (policy.drains?.length && current && effective(current.score) >= policy.soft_ceiling)
    target = roomyDrains(policy, movable, ceiling, now)[0] ?? target;
  // The strategy chose an open drain (the bound account left the pool, or is at a ceiling): the drain asks for it.
  return { target, reason: drainOpen(drainOf(policy, target.id), target, ceiling) ? 'drain' : 'policy' };
}

function strategyTarget(
  policy: AccountPolicy,
  currentId: number,
  others: PolicyCandidate[],
  current: PolicyCandidate | undefined,
  boundAt: string | null,
  now: number,
  limitPercent: number,
): PolicyCandidate | null {
  if (policy.mode !== 'auto') return null;
  const candidates = current ? [current, ...others] : others;
  if (!others.length) return null;
  // The bound account left the pool (paused or unverified): move to the best one.
  if (!current) return selectForLaunch(policy, others, policy.hard_ceiling, now);
  const currentScore = effective(current.score);
  // At the quota limit the dwell no longer protects the prompt cache: move to
  // the account the policy would pick, as long as it has headroom.
  const ceiling = policyCeiling(policy, limitPercent);
  if (currentScore >= ceiling) {
    const target = preferredTarget(policy, others, ceiling, now);
    return target && effective(target.score) < accountCeiling(policy, target.id, ceiling) ? target : null;
  }
  const bound = boundAt ? Date.parse(boundAt) : NaN;
  const dwelling = Number.isFinite(bound) && now - bound < policy.min_dwell_minutes * 60_000;
  // At or over the soft ceiling the account is about to fill: a move to an
  // account below it does not wait for the dwell (cxx 0.9.222 switches
  // mid-turn, so waiting only spends the last of the account). Only a move
  // below the soft ceiling skips it, so the scope then dwells on its new
  // account and cannot bounce straight back (the old one is at the ceiling).
  const atSoft = currentScore >= policy.soft_ceiling;
  if (dwelling && !atSoft) return null;
  // Reset-aware: an account near its weekly reset counts as below the soft ceiling (`ceilingTier`).
  const belowSoft = (t: PolicyCandidate | null): PolicyCandidate | null =>
    t && (effective(t.score) < policy.soft_ceiling || (resetAware(policy) && usesUpBeforeReset(policy, t, now))) && effective(t.score) < accountCeiling(policy, t.id, ceiling) ? t : null;
  if (policy.strategy === 'reset_aware') {
    const target = resetAwareMove(policy, current, others, now);
    return dwelling ? belowSoft(target) : target;
  }
  if (policy.strategy === 'exhaust') {
    if (!atSoft) return null;
    const target = exhaustTarget(policy, candidates);
    const moves = target.id !== currentId && effective(target.score) < currentScore ? target : null;
    return dwelling ? belowSoft(moves) : moves;
  }
  const byUse = [...others].sort(
    (a, b) => effective(a.score) - effective(b.score) || a.active - b.active || a.id - b.id,
  );
  // Balanced at the soft ceiling: the least used account below it, band or not.
  if (atSoft) {
    const room = byUse.find((a) => belowSoft(a));
    if (room) return room;
    if (dwelling) return null;
  }
  const lowest = byUse[0]!;
  return currentScore - effective(lowest.score) > policy.spread_points ? lowest : null;
}

export interface PoolAccountView {
  id: number;
  label: string;
  /** The pool score with the quota reserve added: what the rules compare. */
  score: number | null;
  /** The raw pool score, what messages say is used (absent: `score`). */
  used?: number | null;
  /** The account's quota reserve (absent: 0). */
  reserve_percent?: number;
  usable: boolean;
  /** Weekly reset of the newest reading (see `AccountChoice.weeklyResetsAt`). */
  weeklyResetsAt?: string | null;
  /** The weekly window as scored (account drains, `rankDeadline`). */
  weekly?: number | null;
  /** The account has a 5-hour window on record (`rankDeadline`). */
  fiveHour?: boolean;
  /**
   * The account is enabled and verified but its sign-in is not proven right now, so it is no
   * switch target (`usable` is false). The recommendation names it instead of calling it full.
   */
  unproven?: boolean;
  /** Why it is not proven (`proof_gap`), for the sentence naming it. */
  proofGap?: string | null;
}

export interface PoolRecommendation {
  action: 'continue' | 'switch' | 'pause';
  account_id: number | null;
  message: string;
  /**
   * Set while the bound account is drained on purpose: below its target
   * (`continue`, the ACCOUNT/1 switch notice explains the high usage) or at
   * it with the move back planned (`switch`, ACCOUNT/1 follows). Either way a
   * QUOTA/1 warning about the account asks nothing of the agent and is skipped.
   */
  drain_target_percent?: number;
}

/** "40 min", "9 h" or "2 d 3 h" until `at`. */
function untilText(at: number, now: number): string {
  const minutes = Math.max(1, Math.round((at - now) / 60_000));
  if (minutes < 90) return `${minutes} min`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} h`;
  return hours % 24 ? `${Math.floor(hours / 24)} d ${hours % 24} h` : `${hours / 24} d`;
}

/**
 * Why the reset-aware strategy takes `account` next, for messages to agents
 * and operators; empty for other strategies or without a proven weekly reset.
 */
export function resetAwareReason(policy: AccountPolicy, account: PoolAccountView, now: number): string {
  if (!resetAware(policy)) return '';
  const deadline = weeklyDeadline(account.weeklyResetsAt, now);
  if (deadline === null) return '';
  if (fiveHourAhead(account, now)) return `it has a 5-hour window, which is lost when unused, and is not ahead of its weekly pace (weekly quota resets in ${untilText(deadline, now)})`;
  return `its weekly quota resets in ${untilText(deadline, now)}, the soonest with room`;
}

/**
 * The usable account (enabled and verified) other than `excludeId` that the
 * policy would hand work to below its ceiling, or null when there is none.
 * This is the pool's headroom verdict: unmeasured accounts count as unused,
 * paused or unverified ones never count. `excludeId` is the bound account, or
 * null to ask whether any account of the pool can take a new launch.
 */
export function poolHeadroomTarget<T extends PoolAccountView>(
  policy: AccountPolicy,
  accounts: T[],
  excludeId: number | null,
  limitPercent: number,
): T | null {
  const others = accounts.filter((a) => a.usable && a.id !== excludeId);
  return preferredTarget(policy, others, policyCeiling(policy, limitPercent)) ?? null;
}

/**
 * The single source for quota warnings in a pool: agents keep working while
 * any usable account has headroom; pausing is advised only when the whole pool
 * is at its limit. `warnPercent` is the level from which the bound account
 * counts as high; `plannedTarget` is what the automatic policy will move to now
 * (null when it waits), so the message never promises a move that is not coming.
 */
export function poolRecommendation(
  policy: AccountPolicy,
  bound: PoolAccountView | null,
  accounts: PoolAccountView[],
  warnPercent: number,
  limitPercent: number,
  liveSwitch: boolean,
  plannedTarget: number | null,
): PoolRecommendation {
  const pct = (score: number | null) => (score === null ? 'no reading' : `${Math.round(score)}%`);
  // What is used (raw), and for an account with a quota reserve where the fleet stops on it.
  const usage = (a: PoolAccountView) => {
    const shown = pct(a.used !== undefined ? a.used : a.score);
    const reserve = a.reserve_percent ?? 0;
    if (!reserve) return shown;
    const limit = Math.max(0, accountCeiling(policy, a.id, policyCeiling(policy, limitPercent)) - reserve);
    return `${shown} (fleet limit ${limit}%, ${reserve}% reserved for the operator)`;
  };
  const others = accounts.filter((a) => a.usable && a.id !== bound?.id);
  const boundScore = bound ? effective(bound.score) : 0;
  // A drained account is high on purpose: no warning, and no advice to move.
  const drain = bound ? drainOf(policy, bound.id) : undefined;
  if (bound && drain && drainOpen(drain, bound, policyCeiling(policy, limitPercent)))
    return {
      action: 'continue',
      account_id: null,
      drain_target_percent: drain.target_percent,
      message: `Account ${bound.label} is being drained to ${drain.target_percent}% weekly usage on purpose (now ${pct(bound.weekly ?? null)}); keep working. ${
        liveSwitch ? 'The pool policy moves this session to another account when it reaches the target.' : 'Once it reaches the target, new launches use another account.'
      }`,
    };
  if (bound && drain && liveSwitch && drainReached(drain, bound)) {
    const planned = plannedTarget !== null ? others.find((a) => a.id === plannedTarget) : undefined;
    if (planned)
      return {
        action: 'switch',
        account_id: planned.id,
        drain_target_percent: drain.target_percent,
        message: `Account ${bound.label} reached its drain target of ${drain.target_percent}% weekly usage. The pool policy moves this session to ${planned.label} while it runs; keep working.`,
      };
  }
  // A reset-aware move comes while the bound account is still low: say that the
  // session changes accounts for the weekly reset, not because of its usage.
  const early = bound && boundScore < warnPercent && liveSwitch ? others.find((a) => a.id === plannedTarget) : undefined;
  const earlyReason = early ? resetAwareReason(policy, early, Date.now()) : '';
  if (bound && early && earlyReason)
    return {
      action: 'continue',
      account_id: null,
      message: `${bound.score === null ? `Account ${bound.label} has no usage reading yet` : `Account ${bound.label} is at ${usage(bound)}`}. The pool policy moves this session to ${early.label} while it runs: ${earlyReason}; keep working.`,
    };
  const pool = accounts
    .filter((a) => a.id !== bound?.id)
    .map((a) => `${a.label} ${usage(a)}`)
    .join(', ');
  if (!bound || boundScore < warnPercent)
    return {
      action: 'continue',
      account_id: null,
      message: !bound
        ? 'No account is bound.'
        : bound.score === null
          ? `Account ${bound.label} has no usage reading yet.`
          : `Account ${bound.label} is at ${usage(bound)}.`,
    };
  const best = poolHeadroomTarget(policy, accounts, bound.id, limitPercent);
  if (!best) {
    // An account with room that only lacks a proven sign-in is not at its limit: name it and the fix.
    const ceiling = policyCeiling(policy, limitPercent);
    const held = accounts.filter((a) => a.unproven && a.id !== bound.id && preferredTarget(policy, [{ ...a, usable: true }], ceiling));
    if (held.length) {
      const heldIds = new Set(held.map((a) => a.id));
      const full = accounts.filter((a) => a.id !== bound.id && !heldIds.has(a.id)).map((a) => `${a.label} ${usage(a)}`);
      const lines = held.map((a) => {
        const why = a.proofGap ? (PROOF_GAP_WORDS[a.proofGap] ?? a.proofGap.replaceAll('_', ' ')) : 'it is not proven';
        return `${a.label} has room (${pct(a.used !== undefined ? a.used : a.score)}) but its sign-in needs a check (${why}): an operator runs Accounts \u2192 ${a.label} \u2192 Verify`;
      });
      return {
        action: 'pause',
        account_id: null,
        message: `Account ${bound.label} is at ${usage(bound)}; no account with a proven sign-in has room. ${lines.join('; ')}.${full.length ? ` At their limit: ${full.join(', ')}.` : ''}`,
      };
    }
    return {
      action: 'pause',
      account_id: null,
      message: `Account ${bound.label} is at ${usage(bound)}; every account in the pool is at its limit${pool ? ` (${pool})` : ''}.`,
    };
  }
  const head = `Account ${bound.label} is at ${usage(bound)}; pool: ${pool}.`;
  if (!liveSwitch)
    return { action: 'continue', account_id: best.id, message: `${head} Keep working; the next launch uses the pool policy.` };
  if (policy.mode === 'auto') {
    const planned = plannedTarget !== null ? others.find((a) => a.id === plannedTarget) : undefined;
    // Reset-aware picks are not the least used account, so the message says why.
    const now = Date.now();
    const because = (account: PoolAccountView) => {
      const reason = resetAwareReason(policy, account, now);
      return reason ? ` (${reason})` : '';
    };
    const next = because(best) ? `, to ${best.label}${because(best)}` : '';
    return planned
      ? { action: 'switch', account_id: planned.id, message: `${head} The pool policy moves this session to ${planned.label}${because(planned)} while it runs; keep working.` }
      : { action: 'continue', account_id: null, message: `${head} Keep working; the pool policy moves this session before the limit${next}.` };
  }
  return { action: 'switch', account_id: best.id, message: `${head} Switch to ${best.label} with #account-switch; keep working.` };
}
