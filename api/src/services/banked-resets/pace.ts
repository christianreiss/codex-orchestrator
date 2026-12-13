import type { Database } from '../../db/client.js';
import { paceSimAccounts, type EnginePace, type PaceInput } from '../quota-pace.js';
import { readEnginePace } from '../quota-pace/cache.js';
import { bankedResetAdvice, type AdviceGrant, type BankedResetAdvice } from './advice.js';
import { bankedResetViews } from './view.js';
import type { PaceBankedAdvice } from '../../contracts/quota-pace.js';

// The wire type lives in the import-free contract the console imports; its name stays here.
export type { PaceBankedAdvice } from '../../contracts/quota-pace.js';

const ms = (iso: string | null | undefined) => {
  const at = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(at) ? at : null;
};
const RANK: Record<BankedResetAdvice['state'], number> = { use_now: 0, window: 1, expires_unused: 2, hold: 3, on_demand: 4, not_usable: 5 };

/**
 * The banked-reset advice for Claude's pace, from the accounts the pace just
 * simulated (same capacity, schedule and exhaustion markers) and the stored
 * grants of the whole pool. Undefined when no account holds a live grant.
 */
export async function paceBankedAdvice(
  db: Pick<Database, 'select'>,
  input: PaceInput,
  pace: EnginePace,
  now: number,
): Promise<PaceBankedAdvice | undefined> {
  const ids = input.accounts.filter((a) => a.state !== 'removed').map((a) => a.id);
  const views = await bankedResetViews(db, ids, now);
  const grants: AdviceGrant[] = [];
  for (const [accountId, view] of views)
    for (const g of view.grants)
      grants.push({
        accountId, grant_key: g.grant_key, kind: g.kind, state: g.state, resets_left: g.resets_left, starts_at: g.starts_at,
        ends_at: g.ends_at, use_requires_limit: g.use_requires_limit, percent_used: g.percent_used,
      });
  if (!grants.some((g) => g.resets_left > 0 && (g.state === 'usable' || g.state === 'held' || g.state === 'pending'))) return undefined;
  const byId = new Map(input.accounts.map((a) => [a.id, a]));
  const counted = pace.accounts.flatMap((a) => {
    const account = byId.get(a.account_id);
    return account?.long && a.long.resets_at ? [{ input: account, long: a.long }] : [];
  });
  const previous = readEnginePace(input.engine)?.banked?.advice ?? {};
  const advice = bankedResetAdvice({
    now,
    demand: pace.demand.per_hour,
    accounts: paceSimAccounts(counted, pace.target_percent, now),
    labels: new Map(input.accounts.map((a) => [a.id, a.label])),
    short: new Map(pace.accounts.map((a) => [a.account_id, { used: a.short?.used_percent ?? null, resetsAt: ms(a.short?.resets_at) }])),
    cooldownUntil: new Map([...views].map(([id, v]) => [id, ms(v.cooldown_until)])),
    grants,
    previous: new Map(Object.entries(previous)),
  });
  const first = [...advice.values()].sort((a, b) => RANK[a.state] - RANK[b.state] || (ms(a.from) ?? Infinity) - (ms(b.from) ?? Infinity))[0];
  return {
    advice: Object.fromEntries(advice),
    line: first && (first.state === 'use_now' || first.state === 'window') ? first.text : null,
  };
}
