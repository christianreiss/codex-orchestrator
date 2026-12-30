import type { Database } from '../../db/client.js';
import { readFleetEngineState } from '../engine-switch.js';
import { readEnginePace } from '../quota-pace/cache.js';
import { spanText } from '../quota-pace.js';
import { bankedAdviceKey } from '../banked-resets/advice.js';
import { bankedResetViews, type BankedResetGrantView } from '../banked-resets/view.js';

/**
 * Banked-reset pushes (Claude). One push per device and grant per occasion:
 * `banked:<account>:<grant_key>:expiry48` when a reset with something left
 * ends within 48 h, `…:use_now` when the pace advises spending it now. The
 * source key is unique per device (companion_notifications), and the job lives
 * until the grant ends, so an occasion never pushes twice. Kind
 * `banked_reset`: an app without it ignores the push.
 */
export const BANKED_PUSH_PREFIX = 'banked:';
export const BANKED_PUSH_KIND = 'banked_reset';
export const BANKED_EXPIRY_PUSH_MS = 48 * 3_600_000;
const LIVE = new Set(['usable', 'held', 'pending']);

export type BankedOccasion = 'expiry48' | 'use_now';
export interface BankedAlert {
  accountId: number;
  grantKey: string;
  occasion: BankedOccasion;
  expiresAt: string;
}

export const bankedSourceKey = (a: Pick<BankedAlert, 'accountId' | 'grantKey' | 'occasion'>) =>
  `${BANKED_PUSH_PREFIX}${a.accountId}:${a.grantKey}:${a.occasion}`;

export function parseBankedSourceKey(key: string): Pick<BankedAlert, 'accountId' | 'grantKey' | 'occasion'> | null {
  const m = /^banked:(\d+):([0-9a-f]{64}):(expiry48|use_now)$/.exec(key);
  return m ? { accountId: Number(m[1]), grantKey: m[2]!, occasion: m[3] as BankedOccasion } : null;
}

const live = (g: BankedResetGrantView) => LIVE.has(g.state) && g.resets_left > 0;

/** Occasions due now over the Claude accounts (switched-on engine only). */
export async function bankedAlerts(
  db: Pick<Database, 'select'>,
  accounts: ReadonlyArray<{ id: number; engine: string; state: string }>,
  now = Date.now(),
): Promise<BankedAlert[]> {
  if (!(await readFleetEngineState(db)).claude) return [];
  const ids = accounts.filter((a) => a.engine === 'claude' && a.state !== 'removed').map((a) => a.id);
  if (!ids.length) return [];
  const advice = readEnginePace('claude')?.banked?.advice ?? {};
  const out: BankedAlert[] = [];
  for (const [accountId, view] of await bankedResetViews(db, ids, now)) {
    for (const g of view.grants.filter(live)) {
      const end = g.ends_at ? Date.parse(g.ends_at) : NaN;
      if (!Number.isFinite(end) || end <= now) continue;
      const expiresAt = new Date(end).toISOString();
      if (end - now <= BANKED_EXPIRY_PUSH_MS) out.push({ accountId, grantKey: g.grant_key, occasion: 'expiry48', expiresAt });
      if (advice[bankedAdviceKey(accountId, g.grant_key)]?.state === 'use_now') out.push({ accountId, grantKey: g.grant_key, occasion: 'use_now', expiresAt });
    }
  }
  return out;
}

const KIND_WORDS = { session: '5-hour reset', weekly: 'weekly reset', full: 'full reset', fable: 'Fable reset' } as const;

/**
 * FCM data for a banked job, read fresh at send time. Null when the grant is
 * spent, gone or ended, or the advice changed, so the job is canceled.
 */
export async function bankedPushData(
  db: Pick<Database, 'select'>,
  job: { sourceKey: string },
  account: { id: number; engine: string; label: string; state: string } | undefined,
  now = Date.now(),
): Promise<Record<string, string> | null> {
  const key = parseBankedSourceKey(job.sourceKey);
  if (!key || !account || account.engine !== 'claude' || account.state === 'removed') return null;
  if (!(await readFleetEngineState(db)).claude) return null;
  const g = (await bankedResetViews(db, [account.id], now)).get(account.id)?.grants.find((x) => x.grant_key === key.grantKey);
  if (!g || !live(g) || !g.ends_at || Date.parse(g.ends_at) <= now) return null;
  const advice = readEnginePace('claude')?.banked?.advice[bankedAdviceKey(account.id, g.grant_key)] ?? null;
  if (key.occasion === 'use_now' && advice?.state !== 'use_now') return null;
  const what = KIND_WORDS[g.kind];
  const summary =
    key.occasion === 'use_now'
      ? `${account.label}: ${advice!.text}`
      : `${account.label}: ${g.resets_left === 1 ? `a ${what}` : `${g.resets_left} ${what}s`} expires in ${spanText(Date.parse(g.ends_at) - now)}. Use it on claude.ai or with /limit-reset.`;
  return {
    engine: 'claude',
    account_id: String(account.id),
    account_label: account.label,
    grant_label: g.label,
    reset_kind: g.kind,
    occasion: key.occasion,
    resets_left: String(g.resets_left),
    ends_at: g.ends_at,
    conversation_key: 'banked:claude',
    summary,
  };
}
