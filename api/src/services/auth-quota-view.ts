import { drainActive } from './account-drain.js';
import { quotaSnapshot } from './quota-observation.js';
import { ownerRuntimeFor } from '../control-plane/state/runtime.js';
import { readQuotaPolicy } from './quota-policy.js';
import { AccountSwitchService } from './account-switch.js';
import { advicePool, readQuotaAdvice, quotaAdviceSnapshot, type AdvicePool } from './quota-advice.js';
import { and, eq, inArray, isNull, desc } from 'drizzle-orm';
import { providerAccounts, authPayloads, type Host } from '../db/schema.js';
import { type Engine, ENGINES, ENGINE_CLAUDE, ENGINE_CODEX, ENGINE_GROK, ENGINE_KIMI } from '../util/engine.js';
import { accountQuotaLimit, readQuotaLimits } from './quota-limits.js';
import { SettingsService } from './settings.js';
import { ChatGptUsageService, normalizeChatGptUsageSnapshot } from './chatgpt-usage.js';
import { ClaudeUsageService, normalizeClaudeUsageSnapshot } from './claude-usage.js';
import { grokUsageAuthFields, readGrokUsage } from './grok-usage.js';
import { kimiUsageAuthFields, readKimiUsage } from './kimi-usage.js';
import { activeHostEngines } from './host-engine-policy.js';
import { readFleetEngineState } from './engine-switch.js';
import type { Database } from '../db/client.js';
import type { Env } from '../env.js';
import type { Keyring } from '../security/keyring.js';

/** What the quota readers need from the request context (a `RouteContext` satisfies it). */
export interface QuotaViewContext {
  db: Database;
  env: Env;
  keyring: Keyring;
}

export async function readQuotaControls(
  ctx: QuotaViewContext,
  vip: boolean,
  engine?: Engine,
  accountId?: number,
): Promise<{
  quota_hard_fail: boolean;
  quota_unlimited: boolean;
  quota_snapshot: Awaited<ReturnType<typeof quotaSnapshot>> | null;
  quota_limit_percent: number;
  quota_week_partition: 0 | 5 | 7;
}> {
  const settings = new SettingsService(ctx.db);
  const rawPartition = ((await settings.getString('quota_week_partition', 'off')) ?? 'off').trim();
  const unlimited = engine ? (await readQuotaPolicy(ctx.db, engine, accountId)).effective.unlimited : false;
  // A drained Codex account is meant to use its week now: the daily share
  // of the week partition would stop the drain on its first day.
  const drained = engine === 'codex' && accountId !== undefined && (await drainActive(ctx.db, accountId));
  const snapshot = engine && accountId ? await quotaSnapshot(ctx.db, accountId, engine) : null;
  const limits = await readQuotaLimits(ctx.db);
  // Per account: the account's quota reserve lowers the limit its launch runs
  // under (never below 50, the floor both wrapper personas clamp to), so a
  // wrapper that gates (Codex) stops before the operator's share. The
  // fleet-wide launch threshold (no account yet) stays the plain limit.
  const reserve = unlimited ? 0 : (snapshot?.reserve_percent ?? 0);
  return {
    quota_unlimited: unlimited,
    quota_snapshot: snapshot,
    quota_hard_fail: vip || unlimited ? false : limits.hardFail,
    quota_limit_percent: accountQuotaLimit(limits.limitPercent, reserve),
    quota_week_partition: drained ? 0 : rawPartition === '5' ? 5 : rawPartition === '7' ? 7 : 0,
  };
}

/** Alternative-engine advice uses an enabled verified account of that engine.
 * Never query another provider's history with the current engine's account ID.
 * Read only: advice does not acquire leases or refresh provider credentials. */
export async function readAuthQuotaSnapshots(
  ctx: QuotaViewContext,
  host: Host,
  engine: Engine,
  accountId: number | undefined,
  unlimited: boolean,
  currentReading?: Record<string, unknown>,
  /** The caller's lease (Claude): a scope running Mythos is advised only CVP-verified accounts. */
  sessionId?: string,
) {
  const advice = await readQuotaAdvice(new SettingsService(ctx.db));
  const enabled = activeHostEngines(host.engines, await readFleetEngineState(ctx.db));
  const alternatives = !unlimited && advice.mode !== 'off';
  const needed: Engine[] = ENGINES.filter(
    (e) => e === engine || (alternatives && enabled.includes(e)),
  );
  const owner = ownerRuntimeFor(ctx.db);
  owner.assertOwner();
  const snapshot = owner.state.snapshot();
  const accounts =
    alternatives && snapshot
      ? snapshot
          .table('providerAccounts')
          .all()
          .filter(
            (a) =>
              needed.includes(a.engine as Engine) &&
              a.state === 'enabled' &&
              !a.mergedIntoAccountId &&
              a.payloadId !== null &&
              snapshot.table('authPayloads').get(a.payloadId)?.verificationState === 'verified',
          )
          .sort((a, b) => (b.lastSelectedAt ?? '').localeCompare(a.lastSelectedAt ?? '') || b.id - a.id)
          .map((a) => ({ id: a.id, engine: a.engine }))
      : alternatives
        ? await ctx.db
            .select({ id: providerAccounts.id, engine: providerAccounts.engine })
            .from(providerAccounts)
            .innerJoin(authPayloads, eq(providerAccounts.payloadId, authPayloads.id))
            .where(
              and(
                inArray(providerAccounts.engine, needed),
                eq(providerAccounts.state, 'enabled'),
                isNull(providerAccounts.mergedIntoAccountId),
                eq(authPayloads.verificationState, 'verified'),
              ),
            )
            .orderBy(desc(providerAccounts.lastSelectedAt), desc(providerAccounts.id))
        : [];
  // Pools (engines with more than one account) give the picker the whole
  // pool: the requesting engine relative to its bound account, alternatives
  // as a new launch would see them. Advisory: a failure omits the pool.
  const pools: Partial<Record<Engine, AdvicePool>> = {};
  if (alternatives) {
    const switches = new AccountSwitchService(ctx.db, ctx.keyring);
    const requiresMythos = await switches.leaseRequiresMythos(host.id, engine, sessionId).catch(() => false);
    for (const target of needed) {
      try {
        const view = await switches.poolView(target, target === engine ? (accountId ?? null) : null, undefined, null, undefined, null, target === engine && requiresMythos);
        if (view.accounts.length > 1) pools[target] = advicePool(view);
      } catch {
        // The single-account comparison stands without pool details.
      }
    }
  }
  const idFor = (target: Engine) =>
    target === engine
      ? accountId
      : (pools[target]?.launch_account_id ?? accounts.find((a) => a.engine === target)?.id);
  const readers = {
    codex: readChatgptSnapshot,
    claude: readClaudeSnapshot,
    grok: readGrokUsageSnapshot,
    kimi: readKimiUsageSnapshot,
  };
  const read = async (target: Engine) => {
    if (!needed.includes(target)) return { status: 'unavailable' };
    if (target === engine && currentReading) return currentReading;
    const id = idFor(target);
    if (target !== engine && id === undefined) return { status: 'unavailable' };
    return readers[target](ctx, id);
  };
  const [codex, claude, grok, kimi] = await Promise.all([
    read(ENGINE_CODEX), read(ENGINE_CLAUDE), read(ENGINE_GROK), read(ENGINE_KIMI),
  ]);
  const readings = { codex, claude, grok, kimi };
  return {
    [engine === ENGINE_CODEX ? 'chatgpt' : engine + '_usage']: readings[engine],
    quota_advice: quotaAdviceSnapshot(unlimited ? { ...advice, mode: 'off' } : advice, enabled, readings, pools),
  };
}

async function readChatgptSnapshot(ctx: QuotaViewContext, accountId?: number): Promise<Record<string, unknown>> {
  const unavailable = {
    status: 'unavailable',
    active_quota_lane: 'normal',
  };
  try {
    const svc = new ChatGptUsageService(ctx.db, undefined, { env: ctx.env, keyring: ctx.keyring, accountId });
    const row = await svc.latest();
    if (!row) return unavailable;
    return {
      ...normalizeChatGptUsageSnapshot(row),
      ...(await svc.dailyUsage(row)),
      // Usage snapshots are account-wide, but the active lane is host state.
      // Shape it at the host response boundary instead of leaking the
      // normal-lane default baked into the account snapshot normalizer. The
      // `spark` lane is retired, so a stale stored preference still reads normal.
      active_quota_lane: 'normal',
    };
  } catch {
    return unavailable;
  }
}

async function readGrokUsageSnapshot(
  ctx: QuotaViewContext,
  accountId?: number,
): Promise<Record<string, unknown>> {
  if (!accountId) return { status: 'unavailable' };
  try {
    return grokUsageAuthFields(await readGrokUsage(ctx.db, accountId));
  } catch {
    return { status: 'unavailable' };
  }
}
async function readKimiUsageSnapshot(
  ctx: QuotaViewContext,
  accountId?: number,
): Promise<Record<string, unknown>> {
  if (!accountId) return { status: 'unavailable' };
  try {
    return kimiUsageAuthFields(await readKimiUsage(ctx.db, accountId));
  } catch {
    return { status: 'unavailable' };
  }
}

async function readClaudeSnapshot(ctx: QuotaViewContext, accountId?: number): Promise<Record<string, unknown>> {
  // Statusline reports are already computed by Claude Code. A startup read
  // never polls the provider or renews fetched_at on an old observation.
  try {
    const row = await new ClaudeUsageService(ctx.db, accountId).latest();
    if (row) return { status: 'ok', ...normalizeClaudeUsageSnapshot(row) };
  } catch {
    // Usage telemetry is advisory; an unavailable snapshot must not break auth.
  }
  return { status: 'unavailable' };
}
