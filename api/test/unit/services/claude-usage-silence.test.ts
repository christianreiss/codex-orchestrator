import { afterEach, describe, expect, it } from 'vitest';
import { supervisorFixture } from '../../helpers/supervisor.js';
import type { StateSeed } from '../../../src/control-plane/state/catalog.js';
import {
  claudeUsageHostReportedAt,
  claudeUsageHostReportedKey,
  hostUsageSilence,
  noteClaudeUsageReport,
} from '../../../src/services/claude-usage-silence.js';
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

interface Lease { id: string; host: number; account: number; createdAt: string; engine?: string; mode?: 'connection' | 'timed'; expiresAt?: string }

/**
 * Production 2026-12-15: account 10 (Buffies) carried sessions on host 282, which never sent a
 * usage report; its newest reading was two days old when the provider refused it at the weekly limit.
 */
function fixture(leases: Lease[], readings: { account: number; fetchedAt: string }[], hostReportedAt: string | null = null) {
  const now = at(0);
  const f = supervisorFixture('claude', {
    versions: [
      { name: 'agent_messaging_enabled', version: '1', updatedAt: now },
      ...(hostReportedAt ? [{ name: claudeUsageHostReportedKey(HOST), version: hostReportedAt, updatedAt: now }] : []),
    ],
    providerAccounts: [9, 10, 11].map((id) => ({
      id, engine: id === 11 ? 'codex' : 'claude', label: id === 9 ? 'ICS' : id === 10 ? 'Buffies' : 'Codex', identityKey: `identity-${id}`, mergedIntoAccountId: null,
      state: 'enabled', payloadId: 10 + id, generation: 1, lastSelectedAt: null, reservePercent: 0, createdAt: now, updatedAt: now,
    })),
    providerAccountSessions: leases.map((l) => ({
      id: l.id, hostId: l.host, engine: l.engine ?? 'claude', scopeId: `scope-${l.id}`, accountId: l.account, ownershipMode: l.mode ?? 'connection',
      expiresAt: l.expiresAt ?? at(HOUR), createdAt: l.createdAt, bindingGeneration: 1, desiredAccountId: null, desiredReason: null, desiredAt: null,
      // A policy that rebinds the scope every hour must not hide a host that never reports: the session's start counts.
      boundAt: at(-HOUR / 2), boundReason: null,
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
  it('names an account whose sessions ran two hours on a host that never reported, without a reading', async () => {
    const f = fixture(
      [{ id: 'a', host: HOST, account: 10, createdAt: at(-30 * HOUR) }, { id: 'b', host: HOST, account: 10, createdAt: at(-3 * HOUR) }],
      [{ account: 10, fetchedAt: at(-47 * HOUR) }],
    );
    // The earliest start of the host's live sessions on the account, and the reading on record.
    expect(await hostUsageSilence(f.db, HOST, NOW)).toEqual([{ account_id: 10, account_label: 'Buffies', since: at(-30 * HOUR), last_reading_at: at(-47 * HOUR) }]);
    // Another host has no session on it.
    expect(await hostUsageSilence(f.db, OTHER, NOW)).toEqual([]);
  });

  it('counts an account never read at all', async () => {
    const f = fixture([{ id: 'a', host: HOST, account: 9, createdAt: at(-4 * HOUR) }], []);
    expect(await hostUsageSilence(f.db, HOST, NOW)).toEqual([{ account_id: 9, account_label: 'ICS', since: at(-4 * HOUR), last_reading_at: null }]);
  });

  it('stays quiet for a host that reported since the session started: an idle session after its last turn', async () => {
    const lease = [{ id: 'a', host: HOST, account: 10, createdAt: at(-30 * HOUR) }];
    expect(await hostUsageSilence(fixture(lease, [{ account: 10, fetchedAt: at(-47 * HOUR) }], at(-29 * HOUR)).db, HOST, NOW)).toEqual([]);
    // A report from before the session started does not cover it.
    expect(await hostUsageSilence(fixture(lease, [{ account: 10, fetchedAt: at(-47 * HOUR) }], at(-31 * HOUR)).db, HOST, NOW)).toHaveLength(1);
  });

  it('stays quiet for a fresh reading, a young session, an expired lease and another engine', async () => {
    expect(await hostUsageSilence(fixture([{ id: 'a', host: HOST, account: 10, createdAt: at(-30 * HOUR) }], [{ account: 10, fetchedAt: at(-HOUR) }]).db, HOST, NOW)).toEqual([]);
    expect(await hostUsageSilence(fixture([{ id: 'a', host: HOST, account: 10, createdAt: at(-HOUR) }], [{ account: 10, fetchedAt: at(-47 * HOUR) }]).db, HOST, NOW)).toEqual([]);
    expect(
      await hostUsageSilence(fixture([{ id: 'a', host: HOST, account: 10, createdAt: at(-30 * HOUR), mode: 'timed', expiresAt: at(-HOUR) }], []).db, HOST, NOW),
    ).toEqual([]);
    expect(await hostUsageSilence(fixture([{ id: 'a', host: HOST, account: 11, createdAt: at(-30 * HOUR), engine: 'codex' }], []).db, HOST, NOW)).toEqual([]);
  });

  it('records a host report, at most once per 15 minutes', async () => {
    const f = fixture([], []);
    expect(claudeUsageHostReportedAt(f.state.snapshot(), HOST)).toBeNull();
    await noteClaudeUsageReport(f.db, HOST, NOW - HOUR);
    expect(claudeUsageHostReportedAt(f.state.snapshot(), HOST)).toBe(at(-HOUR));
    await noteClaudeUsageReport(f.db, HOST, NOW - HOUR + 10 * 60_000);
    expect(claudeUsageHostReportedAt(f.state.snapshot(), HOST)).toBe(at(-HOUR));
    await noteClaudeUsageReport(f.db, HOST, NOW);
    expect(claudeUsageHostReportedAt(f.state.snapshot(), HOST)).toBe(at(0));
  });

  it('is the accounts row rule: two hours of session, no host report since it started, no reading in that time; Claude only', () => {
    expect(USAGE_SILENCE_MS).toBe(2 * HOUR);
    expect(usageSilent('claude', at(-2 * HOUR), at(-2 * HOUR), null, NOW)).toBe(true);
    expect(usageSilent('claude', at(-2 * HOUR), at(-2 * HOUR + 1000), null, NOW)).toBe(false);
    expect(usageSilent('claude', at(-2 * HOUR + 1000), null, null, NOW)).toBe(false);
    expect(usageSilent('claude', at(-3 * HOUR), null, at(-2 * HOUR), NOW)).toBe(false);
    expect(usageSilent('claude', at(-3 * HOUR), null, at(-4 * HOUR), NOW)).toBe(true);
    // An older server sends no host report time: unknown, never silent.
    expect(usageSilent('claude', at(-3 * HOUR), null, undefined, NOW)).toBe(false);
    expect(usageSilent('claude', null, null, null, NOW)).toBe(false);
    expect(usageSilent('codex', at(-30 * HOUR), null, null, NOW)).toBe(false);
  });
});
