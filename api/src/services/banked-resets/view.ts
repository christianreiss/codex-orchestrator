import type { Database } from '../../db/client.js';
import { bankedAdviceKey, type BankedResetAdvice } from './advice.js';
import type { BankedResetKind } from './claude.js';
import { readBankedResets, type BankedResetReadState, type BankedResetRow } from './store.js';

/**
 * What an account's banked resets mean right now. Derived on every read and
 * never stored, so a grant lapses at its `ends_at` even while nobody reads
 * the account (an idle account's last reading stays the truth otherwise:
 * only spending a reset changes its count).
 *
 * - `gone`: the provider no longer lists it (last seen before the last eligible read)
 * - `expired`: past `ends_at`
 * - `used_up`: nothing left
 * - `pending`: `starts_at` still ahead
 * - `usable`: the provider said it can be used now and it is not paused
 * - `held`: left but not usable at the last reading (paused, needs the limit, cooldown)
 */
export type BankedResetGrantState = 'usable' | 'held' | 'pending' | 'used_up' | 'expired' | 'gone';

export interface BankedResetGrantView {
  grant_key: string;
  label: string;
  kind: BankedResetKind;
  state: BankedResetGrantState;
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
  /** When to spend it (quota-pace worker); null without a pace or for spent grants. */
  advice?: BankedResetAdvice | null;
}

export interface BankedResetsView {
  /** Last answer carrying the block, or null: never checked (unknown, not zero). */
  checked_at: string | null;
  /** Last answer that listed the account's grants. */
  eligible_at: string | null;
  source: 'host' | 'server_read' | null;
  eligible: boolean | null;
  ineligible_reason: string | null;
  cooldown_until: string | null;
  /** Resets left on grants that have not lapsed. */
  available: number;
  /** Of those, on grants usable at the last reading. */
  usable: number;
  /** Resets already spent, over every grant still listed. */
  used: number;
  /** Earliest end of a grant with resets left. */
  next_expiry_at: string | null;
  /**
   * Another account listed a grant that started after this one was last
   * checked: campaigns reach every account at once, so this one likely has it too.
   */
  likely_new_grant: { label: string; starts_at: string | null; seen_on_account_id: number } | null;
  grants: BankedResetGrantView[];
}

const ms = (iso: string | null | undefined) => (iso ? Date.parse(iso) : NaN);

export function bankedGrantState(row: BankedResetRow, read: BankedResetReadState | null, now: number): BankedResetGrantState {
  if (read?.eligible_grants ? !read.eligible_grants.includes(row.grantKey) : read?.eligible_at && row.lastSeenAt < read.eligible_at) return 'gone';
  if (ms(row.endsAt) <= now) return 'expired';
  if (row.resetsLeft <= 0) return 'used_up';
  if (ms(row.startsAt) > now) return 'pending';
  return row.usableNow && !row.paused ? 'usable' : 'held';
}

const LIVE: ReadonlySet<BankedResetGrantState> = new Set(['usable', 'held', 'pending']);
const KIND_ORDER: Record<BankedResetKind, number> = { full: 0, weekly: 1, session: 2, fable: 3 };

function grantView(row: BankedResetRow, state: BankedResetGrantState): BankedResetGrantView {
  return {
    grant_key: row.grantKey,
    label: row.label,
    kind: row.kind,
    state,
    resets_total: row.resetsTotal,
    resets_left: row.resetsLeft,
    starts_at: row.startsAt,
    ends_at: row.endsAt,
    clears: Array.isArray(row.clears) ? row.clears : [],
    percent_used: row.percentUsed && typeof row.percentUsed === 'object' ? row.percentUsed : {},
    paused: !!row.paused,
    usable_now: !!row.usableNow,
    use_requires_limit: !!row.useRequiresLimit,
    unavailable_reason: row.unavailableReason,
    first_seen_at: row.firstSeenAt,
    last_seen_at: row.lastSeenAt,
  };
}

/** The ineligible reason with which Anthropic answers for an account that holds no grant. */
export const NO_GRANT = 'no_grant';

/** Pure: one view per requested account, from all stored grants of the engine's pool. */
export function buildBankedResetViews(
  accountIds: readonly number[],
  rows: readonly BankedResetRow[],
  reads: ReadonlyMap<number, BankedResetReadState>,
  now: number,
): Map<number, BankedResetsView> {
  const out = new Map<number, BankedResetsView>();
  for (const id of accountIds) {
    const read = reads.get(id) ?? null;
    const grants = rows
      .filter((r) => r.accountId === id)
      .map((r) => grantView(r, bankedGrantState(r, read, now)))
      .sort(
        (a, b) =>
          Number(LIVE.has(b.state)) - Number(LIVE.has(a.state)) ||
          (ms(a.ends_at) || Infinity) - (ms(b.ends_at) || Infinity) ||
          KIND_ORDER[a.kind] - KIND_ORDER[b.kind] ||
          a.grant_key.localeCompare(b.grant_key),
      );
    const live = grants.filter((g) => LIVE.has(g.state) && g.resets_left > 0);
    const expiries = live.map((g) => g.ends_at).filter((e): e is string => !!e && Number.isFinite(ms(e))).sort();
    const known = new Set(grants.map((g) => g.label));
    const since = read?.eligible_at ?? null;
    // `no_grant` is Anthropic saying the account holds no grant: a definitive check,
    // unlike `surface`/`cli_version`, which say only that this caller may not see them.
    const noGrantAt = read && !read.eligible && read.ineligible_reason === NO_GRANT ? read.checked_at : null;
    const checkedSince = since && noGrantAt ? (since > noGrantAt ? since : noGrantAt) : (since ?? noGrantAt);
    const likely = rows
      .filter(
        (r) =>
          r.accountId !== id &&
          r.resetsLeft > 0 &&
          !(ms(r.endsAt) <= now) &&
          !known.has(r.label) &&
          (checkedSince === null || (r.firstSeenAt > checkedSince && (r.startsAt === null || r.startsAt > checkedSince))),
      )
      .sort((a, b) => b.firstSeenAt.localeCompare(a.firstSeenAt) || a.accountId - b.accountId)[0];
    out.set(id, {
      checked_at: read?.checked_at ?? null,
      eligible_at: since,
      source: read?.source ?? null,
      eligible: read ? read.eligible : null,
      ineligible_reason: read?.eligible ? null : (read?.ineligible_reason ?? null),
      cooldown_until: read?.cooldown_until ?? null,
      available: live.reduce((n, g) => n + g.resets_left, 0),
      usable: live.filter((g) => g.state === 'usable').reduce((n, g) => n + g.resets_left, 0),
      used: grants.filter((g) => g.state !== 'gone').reduce((n, g) => n + Math.max(0, g.resets_total - g.resets_left), 0),
      next_expiry_at: expiries[0] ?? null,
      likely_new_grant: likely ? { label: likely.label, starts_at: likely.startsAt, seen_on_account_id: likely.accountId } : null,
      grants,
    });
  }
  return out;
}

/** Views for the given accounts of one engine, compared across that engine's whole pool. */
export async function bankedResetViews(
  reader: Pick<Database, 'select'>,
  poolAccountIds: readonly number[],
  now: number = Date.now(),
): Promise<Map<number, BankedResetsView>> {
  if (!poolAccountIds.length) return new Map();
  const { rows, reads } = await readBankedResets(reader, poolAccountIds);
  return buildBankedResetViews(poolAccountIds, rows, reads, now);
}

/** The account's view with each live grant's advice attached (`EnginePace.banked.advice`). */
export function withBankedAdvice(
  accountId: number,
  view: BankedResetsView | null,
  advice: Readonly<Record<string, BankedResetAdvice>>,
): BankedResetsView | null {
  if (!view) return null;
  return { ...view, grants: view.grants.map((g) => ({ ...g, advice: LIVE.has(g.state) ? (advice[bankedAdviceKey(accountId, g.grant_key)] ?? null) : null })) };
}
