import { describe, expect, it } from 'vitest';
import type { BankedResetReadState, BankedResetRow } from '../../../../src/services/banked-resets/store.js';
import { buildBankedResetViews } from '../../../../src/services/banked-resets/view.js';

const NOW = Date.parse('2026-12-01T12:00:00Z');
const iso = (offsetHours: number) => new Date(NOW + offsetHours * 3_600_000).toISOString();

function row(accountId: number, key: string, over: Partial<BankedResetRow> = {}): BankedResetRow {
  return {
    accountId,
    grantKey: key.padEnd(64, '0'),
    engine: 'claude',
    label: `grant ${key}`,
    kind: 'weekly',
    clears: ['seven_day'],
    percentUsed: {},
    resetsTotal: 1,
    resetsLeft: 1,
    startsAt: iso(-48),
    endsAt: iso(72),
    paused: 0,
    usableNow: 1,
    useRequiresLimit: 0,
    unavailableReason: null,
    source: 'host',
    hostId: 1,
    firstSeenAt: iso(-24),
    lastSeenAt: iso(-1),
    ...over,
  };
}
const read = (over: Partial<BankedResetReadState> = {}): BankedResetReadState => ({
  checked_at: iso(-1),
  eligible_at: iso(-1),
  source: 'host',
  eligible: true,
  ineligible_reason: null,
  at_limit: false,
  cooldown_until: null,
  weekly_resets_at: null,
  ...over,
});

describe('banked reset views', () => {
  it('derives each state from time, not from a new reading', () => {
    const rows = [
      row(1, 'a'),
      row(1, 'b', { endsAt: iso(-1) }),
      row(1, 'c', { resetsLeft: 0, usableNow: 0 }),
      row(1, 'd', { startsAt: iso(5), usableNow: 0 }),
      row(1, 'e', { paused: 1 }),
      row(1, 'f', { lastSeenAt: iso(-30) }),
    ];
    const view = buildBankedResetViews([1], rows, new Map([[1, read()]]), NOW).get(1)!;
    const state = Object.fromEntries(view.grants.map((g) => [g.grant_key[0], g.state]));
    expect(state).toEqual({ a: 'usable', b: 'expired', c: 'used_up', d: 'pending', e: 'held', f: 'gone' });
    expect(view).toMatchObject({ available: 3, usable: 1, used: 1, next_expiry_at: iso(72), checked_at: iso(-1) });
  });

  it('marks an unchecked account unknown, not empty', () => {
    const view = buildBankedResetViews([2], [], new Map(), NOW).get(2)!;
    expect(view).toMatchObject({ checked_at: null, eligible: null, available: 0, grants: [] });
  });

  it('flags accounts of a five-account pool that were not checked since a new grant appeared', () => {
    const campaign = { label: 'One full limit reset (December 2026)', startsAt: iso(-10), firstSeenAt: iso(-2), lastSeenAt: iso(-2) };
    const rows = [row(1, 'n', campaign), row(3, 'o', { firstSeenAt: iso(-200), startsAt: iso(-300) })];
    const reads = new Map([
      [1, read({ eligible_at: iso(-2), checked_at: iso(-2) })],
      [2, read({ eligible_at: iso(-30), checked_at: iso(-30) })],
      [3, read({ eligible_at: iso(-1), checked_at: iso(-1) })],
      [5, read({ eligible_at: iso(-20), checked_at: iso(-20), eligible: true })],
    ]);
    const views = buildBankedResetViews([1, 2, 3, 4, 5], rows, reads, NOW);
    expect(views.get(1)!.likely_new_grant).toBeNull();
    expect(views.get(2)!.likely_new_grant).toEqual({ label: campaign.label, starts_at: iso(-10), seen_on_account_id: 1 });
    // Account 3 was checked after the grant was first seen elsewhere and has none: it is known not to have it.
    expect(views.get(3)!.likely_new_grant).toBeNull();
    // Never checked: anything another account holds is likely.
    expect(views.get(4)!.likely_new_grant).toMatchObject({ seen_on_account_id: 1 });
    expect(views.get(5)!.likely_new_grant).toMatchObject({ seen_on_account_id: 1 });
  });

  it('treats a no_grant answer as a check, not as an unchecked account', () => {
    const campaign = { label: 'One full limit reset (November 2026)', startsAt: iso(-10), firstSeenAt: iso(-5), lastSeenAt: iso(-5) };
    const rows = [row(1, 'n', campaign)];
    const reads = new Map([
      // Never eligible, but Anthropic answered after the grant appeared: the account has none.
      [2, read({ eligible_at: null, checked_at: iso(-1), eligible: false, ineligible_reason: 'no_grant' })],
      // A caller-side refusal says nothing about the account's grants.
      [3, read({ eligible_at: null, checked_at: iso(-1), eligible: false, ineligible_reason: 'cli_version' })],
      // no_grant before the grant appeared: still unknown for it.
      [4, read({ eligible_at: null, checked_at: iso(-30), eligible: false, ineligible_reason: 'no_grant' })],
    ]);
    const views = buildBankedResetViews([2, 3, 4], rows, reads, NOW);
    expect(views.get(2)!.likely_new_grant).toBeNull();
    expect(views.get(3)!.likely_new_grant).toMatchObject({ seen_on_account_id: 1 });
    expect(views.get(4)!.likely_new_grant).toMatchObject({ seen_on_account_id: 1 });
  });
});
