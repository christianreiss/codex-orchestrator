/**
 * Gathers one engine's pace inputs: the accounts with their readings, policy,
 * ceiling and exhaustion markers through the same listing the pool uses
 * (`ProviderAccountsService.list`, which also carries window lengths, plan
 * names, `refresh_state` and Grok's current window), plus change-point history
 * read directly from the cold database, as `ClaudeUsageService.history` and
 * `ChatGptUsageService.history` do. Owner RAM keeps only the newest rows; the
 * newest RAM row is merged in so a same-day unchanged reading still counts.
 */
import { and, desc, eq, gt, inArray, isNotNull, lte, or } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import { chatgptUsageSnapshots, claudeUsageSnapshots } from '../../db/schema.js';
import type { Keyring } from '../../security/keyring.js';
import { ownerRuntimeFor } from '../../control-plane/state/runtime.js';
import { ENGINES, type Engine } from '../../util/engine.js';
import type { OwnerStateSnapshot } from '../../control-plane/state/store.js';
import { ENGINE_DISABLED_FLAGS } from '../engine-switch.js';
import { isTruthyFlagValue } from '../settings.js';
import { policyCeiling, readAccountPolicy } from '../account-policy.js';
import { ProviderAccountsService } from '../provider-accounts.js';
import { SettingsService } from '../settings.js';
import { paceHistory } from './history-cache.js';
import { CHART_SPAN_MS, buildPaceChart } from './chart.js';
import { paceBankedAdvice } from '../banked-resets/pace.js';
import {
  buildEnginePace,
  type EnginePace,
  type PaceAccountInput,
  type PaceInput,
  type PaceWindowInput,
  type PreviousVerdict,
  type UsageRow,
} from '../quota-pace.js';

const USABLE_CODEX = ['ok', 'rate_limited'];
const WEEK_SECONDS = 604800;

type ClaudeRow = Pick<
  typeof claudeUsageSnapshots.$inferSelect,
  'id' | 'fetchedAt' | 'fiveHourUsedPercent' | 'fiveHourResetsAt' | 'sevenDayUsedPercent' | 'sevenDayResetsAt'
>;
type CodexRow = Pick<
  typeof chatgptUsageSnapshots.$inferSelect,
  | 'id'
  | 'fetchedAt'
  | 'status'
  | 'primaryUsedPercent'
  | 'primaryResetAt'
  | 'primaryLimitSeconds'
  | 'secondaryUsedPercent'
  | 'secondaryResetAt'
  | 'secondaryLimitSeconds'
>;

const ms = (iso: string | null | undefined) => {
  const at = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(at) ? at : null;
};

/**
 * Cold rows plus the account's RAM rows. A same-day unchanged reading updates
 * its row in RAM only (newer `fetchedAt`, same id); it is added as one more
 * point rather than replacing the stored one, so the stored change point (and
 * with it a reading at the lookback start) stays where it was.
 */
export function mergeRamRows<T extends { id: number; fetchedAt: string }>(cold: readonly T[], ram: readonly T[]): T[] {
  const seen = new Set(cold.map((r) => `${r.id}\u0000${r.fetchedAt}`));
  return [...cold, ...ram.filter((r) => !seen.has(`${r.id}\u0000${r.fetchedAt}`))].sort(
    (a, b) => a.fetchedAt.localeCompare(b.fetchedAt) || a.id - b.id,
  );
}

export function claudeWindowRows(rows: readonly ClaudeRow[], window: 'long' | 'short'): UsageRow[] {
  const out: UsageRow[] = [];
  for (const r of rows) {
    const used = window === 'long' ? r.sevenDayUsedPercent : r.fiveHourUsedPercent;
    const at = ms(r.fetchedAt);
    if (used === null || used === undefined || at === null) continue;
    out.push({ at, used, resetsAt: ms(window === 'long' ? r.sevenDayResetsAt : r.fiveHourResetsAt) });
  }
  return out;
}

/** Codex slots can swap meaning: each row's weekly slot is picked by its length. */
export function codexWindowRows(rows: readonly CodexRow[], window: 'long' | 'short'): UsageRow[] {
  const out: UsageRow[] = [];
  for (const r of rows) {
    if (!USABLE_CODEX.includes(r.status)) continue;
    const slots = [
      { used: r.primaryUsedPercent, reset: r.primaryResetAt, limit: r.primaryLimitSeconds },
      { used: r.secondaryUsedPercent, reset: r.secondaryResetAt, limit: r.secondaryLimitSeconds },
    ];
    const slot = slots.find(
      (s) => s.used !== null && s.used !== undefined && (window === 'long' ? (s.limit ?? 0) >= WEEK_SECONDS : (s.limit ?? 0) < WEEK_SECONDS),
    );
    const at = ms(r.fetchedAt);
    if (!slot || at === null) continue;
    out.push({ at, used: slot.used as number, resetsAt: ms(slot.reset) });
  }
  return out;
}

async function claudeHistory(db: Database, accountId: number, since: string): Promise<ClaudeRow[]> {
  const columns = {
    id: claudeUsageSnapshots.id,
    fetchedAt: claudeUsageSnapshots.fetchedAt,
    fiveHourUsedPercent: claudeUsageSnapshots.fiveHourUsedPercent,
    fiveHourResetsAt: claudeUsageSnapshots.fiveHourResetsAt,
    sevenDayUsedPercent: claudeUsageSnapshots.sevenDayUsedPercent,
    sevenDayResetsAt: claudeUsageSnapshots.sevenDayResetsAt,
  };
  const owner = ownerRuntimeFor(db);
  const ram = owner?.state.snapshot().table('claudeUsageSnapshots').by('accountId', accountId) ?? [];
  const maxId = Math.max(0, ...ram.map((r) => r.id));
  const table = claudeUsageSnapshots;
  const match = and(eq(table.accountId, accountId), owner ? lte(table.id, maxId) : undefined);
  const cold = await paceHistory<ClaudeRow>(db, `claude:${accountId}`, since, maxId, (r) => r.sevenDayUsedPercent != null, async (afterId) => {
    if (afterId !== undefined) return db.select(columns).from(table).where(and(match, gt(table.id, afterId)));
    const [inside, anchor] = await Promise.all([
      db.select(columns).from(table).where(and(match, gt(table.fetchedAt, since))),
      db.select(columns).from(table).where(and(match, lte(table.fetchedAt, since), isNotNull(table.sevenDayUsedPercent)))
        .orderBy(desc(table.fetchedAt), desc(table.id)).limit(1),
    ]);
    return [...anchor, ...inside];
  });
  return mergeRamRows(cold, ram.filter((r) => r.fetchedAt > since));
}

async function codexHistory(db: Database, accountId: number, since: string): Promise<CodexRow[]> {
  const columns = {
    id: chatgptUsageSnapshots.id,
    fetchedAt: chatgptUsageSnapshots.fetchedAt,
    status: chatgptUsageSnapshots.status,
    primaryUsedPercent: chatgptUsageSnapshots.primaryUsedPercent,
    primaryResetAt: chatgptUsageSnapshots.primaryResetAt,
    primaryLimitSeconds: chatgptUsageSnapshots.primaryLimitSeconds,
    secondaryUsedPercent: chatgptUsageSnapshots.secondaryUsedPercent,
    secondaryResetAt: chatgptUsageSnapshots.secondaryResetAt,
    secondaryLimitSeconds: chatgptUsageSnapshots.secondaryLimitSeconds,
  };
  const owner = ownerRuntimeFor(db);
  const ram = owner?.state.snapshot().table('chatgptUsageSnapshots').by('accountId', accountId) ?? [];
  const maxId = Math.max(0, ...ram.map((r) => r.id));
  const table = chatgptUsageSnapshots;
  const match = and(eq(table.accountId, accountId), inArray(table.status, USABLE_CODEX), owner ? lte(table.id, maxId) : undefined);
  const cold = await paceHistory<CodexRow>(db, `codex:${accountId}`, since, maxId,
    (r) => r.primaryUsedPercent != null || r.secondaryUsedPercent != null, async (afterId) => {
      if (afterId !== undefined) return db.select(columns).from(table).where(and(match, gt(table.id, afterId)));
      const [inside, anchor] = await Promise.all([
        db.select(columns).from(table).where(and(match, gt(table.fetchedAt, since))),
        db.select(columns).from(table).where(and(match, lte(table.fetchedAt, since), or(isNotNull(table.primaryUsedPercent), isNotNull(table.secondaryUsedPercent))))
          .orderBy(desc(table.fetchedAt), desc(table.id)).limit(1),
      ]);
      return [...anchor, ...inside];
    });
  return mergeRamRows(cold, ram.filter((r) => r.fetchedAt > since && USABLE_CODEX.includes(r.status)));
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const str = (v: unknown) => (typeof v === 'string' && v ? v : null);

/** The long window of a listed account's `usage`: weekly (Codex, Claude, Kimi), or Grok's current period. */
export function longWindowOf(engine: Engine, usage: Record<string, unknown>): PaceWindowInput | null {
  const observed = str(usage.fetched_at);
  if (engine === 'grok') {
    const w = usage.current_window as Record<string, unknown> | null | undefined;
    if (!w || num(w.used_percent) === null) return null;
    return {
      used_percent: num(w.used_percent),
      resets_at: str(w.resets_at),
      starts_at: str(w.starts_at),
      limit_seconds: w.period === 'weekly' ? WEEK_SECONDS : null,
      observed_at: observed,
      history: null,
    };
  }
  if (num(usage.weekly_used_percent) === null) return null;
  return {
    used_percent: num(usage.weekly_used_percent),
    resets_at: str(usage.weekly_resets_at),
    limit_seconds: num(usage.weekly_limit_seconds) ?? WEEK_SECONDS,
    observed_at: observed,
    history: null,
  };
}

export function shortWindowOf(usage: Record<string, unknown>): PaceWindowInput | null {
  if (num(usage.short_used_percent) === null) return null;
  return {
    used_percent: num(usage.short_used_percent),
    resets_at: str(usage.short_resets_at),
    limit_seconds: num(usage.short_limit_seconds) ?? 18000,
    observed_at: str(usage.fetched_at),
    history: null,
  };
}

/** Engines switched on fleet-wide that hold at least one account. */
export function paceEngines(snapshot: OwnerStateSnapshot): Engine[] {
  return ENGINES.filter(
    (engine) =>
      !isTruthyFlagValue(snapshot.setting(ENGINE_DISABLED_FLAGS[engine])) &&
      snapshot.accounts.by('engine', engine).some((a) => a.state !== 'removed'),
  );
}

/** The fleet quota limit (`/admin/quota-mode`), clamped like the auth routes. */
async function limitPercent(db: Database): Promise<number> {
  return Math.max(50, Math.min(100, await new SettingsService(db).getInt('quota_limit_percent', 95)));
}

export async function collectPaceInput(db: Database, keyring: Keyring, engine: Engine, now: number): Promise<PaceInput> {
  const [listed, policy, limit] = await Promise.all([
    new ProviderAccountsService(db, keyring).list(engine, { includeLoginEmail: false }),
    readAccountPolicy(db, engine),
    limitPercent(db),
  ]);
  // Seven days of change points for the chart; the 24 h rate reads its own
  // lookback out of them (the row in force at its start is among them).
  const since = new Date(now - CHART_SPAN_MS).toISOString();
  const accounts: PaceAccountInput[] = [];
  for (const a of listed) {
    if (a.state === 'removed') continue;
    const usage = a.usage as Record<string, unknown>;
    const long = longWindowOf(engine, usage);
    const short = engine === 'grok' ? null : shortWindowOf(usage);
    if (engine === 'claude' || engine === 'codex') {
      const rows = engine === 'claude' ? await claudeHistory(db, a.id, since) : await codexHistory(db, a.id, since);
      const pick = (window: 'long' | 'short') =>
        engine === 'claude' ? claudeWindowRows(rows as ClaudeRow[], window) : codexWindowRows(rows as CodexRow[], window);
      if (long) long.history = pick('long');
      if (short) short.history = pick('short');
    }
    const extra = a as { refresh_state?: string };
    accounts.push({
      id: a.id,
      label: a.label,
      state: a.state,
      verification_state: a.verification_state,
      refresh_state: extra.refresh_state ?? null,
      unlimited: a.quota_policy?.unlimited === true,
      plan: a.plan?.name ?? null,
      sessions: a.sessions.length,
      exhausted_until: a.quota_exhausted?.until ?? null,
      reserve_percent: a.reserve_percent,
      long,
      short,
    });
  }
  return {
    engine,
    now,
    target_percent: policyCeiling(policy, limit),
    mode: policy.mode,
    strategy: policy.strategy,
    accounts,
  };
}

/** Gathers and computes one engine's pace with its chart (the worker's pass and a cold admin read). */
export async function computeEnginePace(
  db: Database,
  keyring: Keyring,
  engine: Engine,
  previous: PreviousVerdict | null,
  now: number = Date.now(),
): Promise<EnginePace> {
  const input = await collectPaceInput(db, keyring, engine, now);
  const pace = buildEnginePace(input, previous);
  const banked = engine === 'claude' ? await paceBankedAdvice(db, input, pace, now) : undefined;
  return { ...pace, chart: buildPaceChart(input, pace), ...(banked ? { banked } : {}) };
}
