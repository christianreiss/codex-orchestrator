/**
 * The provider account pool as the owner snapshot holds it: one projection of
 * an engine's accounts (`projectPool`: usable, proven, quota position, emulated
 * admission, live leases) and the one launch pick on top of it
 * (`pickLaunchAccount`), plus the per-account readers both are built from.
 * Pure reads of a snapshot: callable inside an owner command.
 *
 * Two other pool readers stay separate on purpose, because their rules
 * differ from the pick's (docs/interface-api.md -> Pool readers):
 * `AccountSwitchService.pool` reads the console's account list (credential
 * metadata from the body, an emulated block as full), and
 * `poolQuotaState` scores the windows of `quotaSnapshot`.
 */
import type { OwnerStateSnapshot } from '../state/store.js';
import { ConflictError } from '../../http/errors.js';
import { accountScore, quotaWindowScore } from '../../services/account-selection.js';
import { accountPolicyKey, drainReserveRelease, parseStoredPolicy, reserveRelease, selectForLaunch, softPreference, withDrains, type AccountPolicy, type PolicyCandidate } from '../../services/account-policy.js';
import { accountDrainKey, effectiveReserve, ownedDrains, parseDrain } from '../../services/account-drain/store.js';
import { quotaUnlimited } from '../../services/quota-policy.js';
import { ownedQuotaExhaustion } from '../../services/quota-exhaustion.js';
import { assertEmulationAdmission } from '../../services/quota-emulation.js';
import { grokPoolWindow } from '../../services/grok-usage.js';
import type { Engine } from '../../util/engine.js';
import { accountProof, accountUsable, proofInput, type Proof } from '../../services/account-proof.js';
import { isLiveLease } from './provider-lease-rules.js';
import { accountHasMythos } from '../../services/model-entitlements.js';

export function ownedAccount(s: OwnerStateSnapshot, id: number, engine?: Engine) {
  const seen = new Set<number>();
  while (!seen.has(id)) {
    seen.add(id);
    const row = s.accounts.get(id);
    if (!row || (engine && row.engine !== engine)) return undefined;
    if (!row.mergedIntoAccountId) return row;
    engine = row.engine as Engine;
    id = row.mergedIntoAccountId;
  }
  throw new ConflictError('Invalid account merge reference', 'account_merge_cycle');
}
type OwnedAccountRow = NonNullable<ReturnType<typeof ownedAccount>>;

/** The Grok/Kimi central refresh row of an account (undefined for Claude and Codex, or none recorded). */
export function ownedRefreshRow(s: OwnerStateSnapshot, account: Pick<OwnedAccountRow, 'id' | 'engine'>) {
  if (account.engine === 'grok') return s.table('grokAuthRefreshState').get(account.id);
  if (account.engine === 'kimi') return s.table('kimiAuthRefreshState').get(account.id);
  return undefined;
}

/** The Grok/Kimi central refresh state of an account (null for Claude and Codex, or none recorded). */
export function ownedRefreshState(s: OwnerStateSnapshot, account: Pick<OwnedAccountRow, 'id' | 'engine'>): string | null {
  return ownedRefreshRow(s, account)?.state ?? null;
}

/** Whether an account's login is proven right now (services/account-proof.ts), from the owner snapshot. */
export function ownedAccountProof(s: OwnerStateSnapshot, account: OwnedAccountRow, now: number = Date.now()): Proof {
  const payload = account.payloadId ? s.table('authPayloads').get(account.payloadId) : undefined;
  return accountProof(proofInput(account.state, payload, ownedRefreshState(s, account)), now);
}

/** Enabled, verified head, no `login_required`: may carry on and take launches (`accountUsable`). */
export function ownedAccountUsable(s: OwnerStateSnapshot, account: OwnedAccountRow): boolean {
  if (!account.payloadId) return false;
  return accountUsable({
    state: account.state,
    verificationState: s.table('authPayloads').get(account.payloadId)?.verificationState ?? null,
    refreshState: ownedRefreshState(s, account),
  });
}

/** Where an account stands for the launch pick (`ownedPoolPosition`). */
export interface OwnedPoolPosition {
  score: number | null;
  weekly: number | null;
  weeklyResetsAt: string | null;
  reserve: number;
  fiveHour: boolean;
}

/**
 * Quota position of an account for selection: the score (`accountScore`, the
 * quota reserve included, as `poolPosition`), the weekly window as scored
 * (drains) and the weekly reset the policy may race.
 */
export function ownedPoolPosition(s: OwnerStateSnapshot, engine: Engine, id: number, now: number = Date.now()): OwnedPoolPosition {
  const configured = s.accounts.get(id)?.reservePercent;
  const drain = parseDrain(s.setting(accountDrainKey(id)), id);
  // Unlimited quota never expires, so it has no reset to race.
  if (quotaUnlimited((key) => s.setting(key), engine, id)) return { score: 0, weekly: null, weeklyResetsAt: null, reserve: effectiveReserve(configured, drain), fiveHour: false };
  // The provider refused a turn on this account with its usage limit: a new
  // launch goes elsewhere while any other account has room.
  const exhausted = !!ownedQuotaExhaustion(s, id, now);
  let values: Array<number | null>;
  let weeklyResetsAt: string | null;
  // Grok has one window; it counts as weekly (drains) only for a weekly period.
  let grokWeekly: number | null | undefined;
  // A 5-hour window on record in the newest reading (`rankDeadline`); Grok has none.
  let fiveHour = false;
  if (engine === 'grok') {
    // The billing window is the long window (operator decision 6), as in `poolPosition`.
    const r = s.table('grokUsageSnapshots').get(id);
    const billing = grokPoolWindow(
      r?.usedPercent == null ? null : { used_percent: r.usedPercent, period: r.periodType === 'weekly' || r.periodType === 'monthly' ? r.periodType : null, resets_at: r.periodResetsAt },
      now,
    );
    values = [billing.score];
    grokWeekly = billing.weekly;
    weeklyResetsAt = billing.weekly_resets_at;
  } else if (engine === 'kimi') {
    // A failed fetch keeps the last reading and only sets `errorCode`
    // (kimi-usage.ts): it is scored like the last good reading of the other engines.
    const r = s.table('kimiUsageSnapshots').get(id);
    values = [quotaWindowScore(r?.fiveHourUsedPercent ?? null, r?.fiveHourResetsAt ?? null, now), quotaWindowScore(r?.weeklyUsedPercent ?? null, r?.weeklyResetsAt ?? null, now)];
    fiveHour = r?.fiveHourUsedPercent != null;
    weeklyResetsAt = r?.weeklyResetsAt ?? null;
  } else if (engine === 'claude') {
    const r = [...s.table('claudeUsageSnapshots').by('accountId', id)].sort((a, b) => b.id - a.id)[0];
    values = [
      quotaWindowScore(r?.fiveHourUsedPercent ?? null, r?.fiveHourResetsAt ?? null, now),
      quotaWindowScore(r?.sevenDayUsedPercent ?? null, r?.sevenDayResetsAt ?? null, now),
    ];
    weeklyResetsAt = r?.sevenDayResetsAt ?? null;
    fiveHour = r?.fiveHourUsedPercent != null;
  } else {
    const r = [...s.table('chatgptUsageSnapshots').by('accountId', id)]
      .filter((r) => r.status === 'ok')
      .sort((a, b) => b.id - a.id)[0];
    const windows = [
      { used: r?.primaryUsedPercent, reset: r?.primaryResetAt, limit: r?.primaryLimitSeconds },
      { used: r?.secondaryUsedPercent, reset: r?.secondaryResetAt, limit: r?.secondaryLimitSeconds },
    ];
    const short = windows.find((w) => w.used != null && (w.limit ?? 0) < 604800);
    const weekly = windows.find((w) => w.used != null && (w.limit ?? 0) >= 604800);
    values = [
      quotaWindowScore(short?.used ?? null, short?.reset ?? null, now),
      quotaWindowScore(weekly?.used ?? null, weekly?.reset ?? null, now),
    ];
    weeklyResetsAt = weekly?.reset ?? null;
    fiveHour = !!short;
  }
  // An active overdrive drain suspends the reserve; the release before the weekly reset shrinks it (`effectiveReserve`).
  const reserve = effectiveReserve(configured, drain, reserveRelease(parseStoredPolicy(s.setting(accountPolicyKey(engine))), weeklyResetsAt, now));
  const { score } = accountScore({ windows: values, unlimited: false, full: exhausted, reserve });
  return { score, weekly: grokWeekly !== undefined ? grokWeekly : (values[1] ?? null), weeklyResetsAt, reserve, fiveHour };
}

/** One account of the pool as the launch pick sees it. */
export interface PoolMember {
  account: OwnedAccountRow;
  /** Enabled, verified head, no `login_required` (`ownedAccountUsable`). */
  usable: boolean;
  /** Its login is proven right now (`ownedAccountProof`). */
  proven: boolean;
  /** Its emulated budget admits a launch (`assertEmulationAdmission`). */
  admitted: boolean;
  position: OwnedPoolPosition;
  /** Live leases on the account. */
  active: number;
}

/** An engine's pool at one instant: its members in snapshot order and the policy a launch follows. */
export interface PoolProjection {
  engine: Engine;
  now: number;
  /** The stored policy with the engine's drains (`withDrains`). */
  policy: AccountPolicy;
  members: PoolMember[];
}

/** The pool of `engine` from the snapshot (every account of the engine, removed and merged ones included). */
export function projectPool(s: OwnerStateSnapshot, engine: Engine, now: number = Date.now()): PoolProjection {
  const leases = s.table('providerAccountSessions').all().filter((r) => isLiveLease(r, now));
  const drains = ownedDrains(s, engine);
  const stored = parseStoredPolicy(s.setting(accountPolicyKey(engine)));
  const policy = withDrains(stored, drains, (id) => {
    const drain = drains.find((d) => d.account_id === id);
    return effectiveReserve(s.accounts.get(id)?.reservePercent, drain, drain ? drainReserveRelease(drain, stored, now) : null);
  });
  const members = s.accounts.by('engine', engine).map((account) => {
    const usable = ownedAccountUsable(s, account);
    return {
      account,
      usable,
      proven: usable && ownedAccountProof(s, account, now).proven,
      admitted: admits(s, engine, account.id),
      position: ownedPoolPosition(s, engine, account.id, now),
      active: leases.filter((r) => r.accountId === account.id).length,
    };
  });
  return { engine, now, policy, members };
}

function admits(s: OwnerStateSnapshot, engine: Engine, id: number): boolean {
  try {
    assertEmulationAdmission(s, engine, id);
    return true;
  } catch {
    return false;
  }
}

export interface LaunchPickOptions {
  /** The fleet quota limit (`quota_limit_percent`). */
  threshold: number;
  /** A hard choice: this account (or the account it was merged into) when usable, else none. */
  preferred?: number;
  /** A soft choice (`softPreference`): wins when that account can take the launch at all. */
  prefer?: number;
  /** Accounts a retried launch must not get again (routes/auth). */
  exclude?: readonly number[];
  /**
   * The launch runs a Claude Mythos model: only accounts marked CVP-verified
   * may take it (`accountHasMythos`), before every other rule, so neither a
   * soft preference nor the policy can land it elsewhere. A hard preference
   * for another account picks nothing (the caller refuses the launch).
   */
  requireMythos?: boolean;
}

/**
 * The account a new launch gets (`POST /auth/sessions`, server-side runs):
 * among the usable accounts, those the emulated budget admits (all of them
 * when it admits none: the launch is then refused by the caller's admission
 * check), of those the proven ones (all of them when none is proven:
 * `proofFallback`), then the soft preference or the policy. A hard
 * preference takes that account whatever its proof or budget.
 */
export function pickLaunchAccount(s: OwnerStateSnapshot, pool: PoolProjection, options: LaunchPickOptions): { account: OwnedAccountRow | undefined; proofFallback: boolean } {
  const { engine, policy, now } = pool;
  const excluded = new Set(options.exclude ?? []);
  const usable = pool.members.filter((m) => m.usable && !excluded.has(m.account.id) && (!options.requireMythos || accountHasMythos(m.account)));
  const candidates: Array<PolicyCandidate & OwnedPoolPosition & { member: PoolMember }> = usable.map((m) => ({
    id: m.account.id,
    ...m.position,
    active: m.active,
    lastSelectedAt: m.account.lastSelectedAt,
    member: m,
  }));
  // A pool only refuses a launch when every account is blocked by its
  // emulated budget; blocked accounts are skipped while others remain.
  const admitted = candidates.filter((c) => c.member.admitted);
  const admissible = admitted.length ? admitted : candidates;
  // Launch selection prefers proven accounts (docs/interface-api.md →
  // Account switch safety); with none proven it keeps the stored rule.
  const provenPool = admissible.filter((c) => c.member.proven);
  const chosen = provenPool.length ? provenPool : admissible;
  const proofFallback = options.preferred === undefined && !provenPool.length && admissible.length > 0;
  const soft = options.prefer === undefined ? undefined : (ownedAccount(s, options.prefer, engine)?.id ?? options.prefer);
  const preferred = options.preferred;
  const selected =
    preferred === undefined
      ? (soft !== undefined ? softPreference(policy, chosen, soft, options.threshold) : undefined) ?? selectForLaunch(policy, chosen, options.threshold, now)
      : candidates.find((c) => c.id === (ownedAccount(s, preferred, engine)?.id ?? preferred));
  return { account: candidates.find((c) => c.id === selected?.id)?.member.account, proofFallback };
}
