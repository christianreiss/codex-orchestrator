import type { Database } from '../../db/client.js';
import type { EnginePace } from '../quota-pace.js';
import type { BankedResetAdvice } from './advice.js';
import type { BankedResetKind } from './claude.js';
import { bankedResetViews, withBankedAdvice, type BankedResetsView } from './view.js';

/**
 * Banked resets as hosts and agents read them (`GET /auth/accounts`, which
 * `account_status` passes through, and `clx status`): per account what is left,
 * and one pool summary. Agents point them out; spending one stays manual
 * (claude.ai → Settings → Usage, or `/limit-reset` in Claude Code).
 */
export interface HostBankedAccount {
  checked_at: string | null;
  available: number;
  next_expiry_at: string | null;
  likely_new_grant: string | null;
  grants: Array<{
    label: string;
    kind: BankedResetKind;
    state: string;
    resets_left: number;
    ends_at: string | null;
    advice: Pick<BankedResetAdvice, 'state' | 'from' | 'until' | 'text'> | null;
  }>;
}

export interface HostBankedPool {
  total: number;
  accounts_holding: number;
  next_expiry_at: string | null;
  next_expiry_account_id: number | null;
  /** The pool's recommendation from the pace, or null. */
  recommendation: string | null;
  /** One line, e.g. "3 banked resets on 2 accounts; first expires 2026-12-10T08:00:00.000Z (account 4)". */
  line: string;
}

const LIVE = new Set(['usable', 'held', 'pending']);

export function hostBankedAccount(view: BankedResetsView): HostBankedAccount {
  return {
    checked_at: view.checked_at,
    available: view.available,
    next_expiry_at: view.next_expiry_at,
    likely_new_grant: view.likely_new_grant?.label ?? null,
    grants: view.grants
      .filter((g) => LIVE.has(g.state) && g.resets_left > 0)
      .map((g) => ({
        label: g.label,
        kind: g.kind,
        state: g.state,
        resets_left: g.resets_left,
        ends_at: g.ends_at,
        advice: g.advice ? { state: g.advice.state, from: g.advice.from, until: g.advice.until, text: g.advice.text } : null,
      })),
  };
}

export function hostBankedPool(views: ReadonlyMap<number, BankedResetsView>, recommendation: string | null): HostBankedPool {
  let total = 0;
  let holding = 0;
  let next: { at: string; id: number } | null = null;
  for (const [id, view] of views) {
    if (view.available <= 0) continue;
    total += view.available;
    holding += 1;
    if (view.next_expiry_at && (!next || view.next_expiry_at < next.at)) next = { at: view.next_expiry_at, id };
  }
  const head = total ? `${total} banked ${total === 1 ? 'reset' : 'resets'}${holding > 1 ? ` on ${holding} accounts` : ''}` : 'No banked resets known';
  return {
    total,
    accounts_holding: holding,
    next_expiry_at: next?.at ?? null,
    next_expiry_account_id: next?.id ?? null,
    recommendation,
    line: next ? `${head}; first expires ${next.at} (account ${next.id})` : head,
  };
}

export async function hostBankedResets(
  db: Pick<Database, 'select'>,
  accountIds: readonly number[],
  pace: EnginePace | null,
  now: number = Date.now(),
): Promise<{ accounts: Map<number, HostBankedAccount>; pool: HostBankedPool }> {
  const advice = pace?.banked?.advice ?? {};
  const views = new Map(
    [...(await bankedResetViews(db, accountIds, now))].map(([id, v]) => [id, withBankedAdvice(id, v, advice)!] as const),
  );
  return {
    accounts: new Map([...views].map(([id, v]) => [id, hostBankedAccount(v)])),
    pool: hostBankedPool(views, pace?.banked?.line ?? null),
  };
}
