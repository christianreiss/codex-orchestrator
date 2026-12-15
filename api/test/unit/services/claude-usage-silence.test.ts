import { afterEach, describe, expect, it } from 'vitest';
import { supervisorFixture } from '../../helpers/supervisor.js';
import type { StateSeed } from '../../../src/control-plane/state/catalog.js';
import { hostUsageSilence } from '../../../src/services/claude-usage-silence.js';
import { USAGE_SILENCE_MS, usageSilent } from '../../../src/services/account-view.js';

const HOST = 94251;
const OTHER = 94252;
const HOUR = 3_600_000;
const NOW = Date.now();
const at = (ms: number) => new Date(NOW + ms).toISOString();

const closers: Array<() => void> = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
});

interface Lease { id: string; host: number; account: number; boundAt: string | null; createdAt?: string; engine?: string; mode?: 'connection' | 'timed'; expiresAt?: string }

/**
 * Production 2026-12-15: account 10 (Buffies) carried sessions on host 282, which never sent a
 * usage report; its newest reading was two days old when the provider refused it at the weekly limit.
 */
function fixture(leases: Lease[], readings: { account: number; fetchedAt: string }[]) {
  const now = at(0);
  const f = supervisorFixture('claude', {
    providerAccounts: [9, 10, 11].map((id) => ({
      id, engine: id === 11 ? 'codex' : 'claude', label: id === 9 ? 'ICS' : id === 10 ? 'Buffies' : 'Codex', identityKey: `identity-${id}`, mergedIntoAccountId: null,
      state: 'enabled', payloadId: 10 + id, generation: 1, lastSelectedAt: null, reservePercent: 0, createdAt: now, updatedAt: now,
    })),
    providerAccountSessions: leases.map((l) => ({
      id: l.id, hostId: l.host, engine: l.engine ?? 'claude', scopeId: `scope-${l.id}`, accountId: l.account, ownershipMode: l.mode ?? 'connection',
      expiresAt: l.expiresAt ?? at(HOUR), createdAt: l.createdAt ?? at(-48 * HOUR), bindingGeneration: 1, desiredAccountId: null, desiredReason: null, desiredAt: null,
      boundAt: l.boundAt, boundReason: null,
    })),
    claudeUsageSnapshots: readings.map((r, index) => ({
      id: index + 1, accountId: r.account, hostId: OTHER, source: 'statusline',
      fiveHourUsedPercent: 40, fiveHourResetsAt: at(2 * HOUR), sevenDayUsedPercent: 95, sevenDayResetsAt: at(5 * HOUR),
      fetchedAt: r.fetchedAt, createdAt: r.fetchedAt,
    })),
  } as unknown as StateSeed);
  closers.push(f.close);
  return f;
}

describe('Claude usage silence (2026-12-15)', () => {
  it('names an account whose sessions on the host held it for two hours without a reading', () => {
    const f = fixture(
      [{ id: 'a', host: HOST, account: 10, boundAt: at(-30 * HOUR) }, { id: 'b', host: HOST, account: 10, boundAt: at(-3 * HOUR) }],
      [{ account: 10, fetchedAt: at(-47 * HOUR) }],
    );
    // The earliest bind of the host's live sessions to the account, and the reading on record.
    expect(hostUsageSilence(f.owner, HOST, NOW)).toEqual([{ account_id: 10, account_label: 'Buffies', since: at(-30 * HOUR), last_reading_at: at(-47 * HOUR) }]);
    // Another host has no session on it.
    expect(hostUsageSilence(f.owner, OTHER, NOW)).toEqual([]);
  });

  it('counts an account never read at all, and takes the creation time without a bind time', () => {
    const f = fixture([{ id: 'a', host: HOST, account: 9, boundAt: null, createdAt: at(-4 * HOUR) }], []);
    expect(hostUsageSilence(f.owner, HOST, NOW)).toEqual([{ account_id: 9, account_label: 'ICS', since: at(-4 * HOUR), last_reading_at: null }]);
  });

  it('stays quiet for a fresh reading, a young session, an expired lease and another engine', () => {
    expect(hostUsageSilence(fixture([{ id: 'a', host: HOST, account: 10, boundAt: at(-30 * HOUR) }], [{ account: 10, fetchedAt: at(-HOUR) }]).owner, HOST, NOW)).toEqual([]);
    expect(hostUsageSilence(fixture([{ id: 'a', host: HOST, account: 10, boundAt: at(-HOUR) }], [{ account: 10, fetchedAt: at(-47 * HOUR) }]).owner, HOST, NOW)).toEqual([]);
    expect(
      hostUsageSilence(fixture([{ id: 'a', host: HOST, account: 10, boundAt: at(-30 * HOUR), mode: 'timed', expiresAt: at(-HOUR) }], []).owner, HOST, NOW),
    ).toEqual([]);
    expect(hostUsageSilence(fixture([{ id: 'a', host: HOST, account: 11, boundAt: at(-30 * HOUR), engine: 'codex' }], []).owner, HOST, NOW)).toEqual([]);
  });

  it('is the accounts row rule: two hours of session without a reading in that time, Claude only', () => {
    expect(USAGE_SILENCE_MS).toBe(2 * HOUR);
    expect(usageSilent('claude', at(-2 * HOUR), at(-2 * HOUR), NOW)).toBe(true);
    expect(usageSilent('claude', at(-2 * HOUR), at(-2 * HOUR + 1000), NOW)).toBe(false);
    expect(usageSilent('claude', at(-2 * HOUR + 1000), null, NOW)).toBe(false);
    expect(usageSilent('claude', null, null, NOW)).toBe(false);
    expect(usageSilent('codex', at(-30 * HOUR), null, NOW)).toBe(false);
  });
});
