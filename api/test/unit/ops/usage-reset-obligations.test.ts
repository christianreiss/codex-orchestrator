import { describe, expect, it } from 'vitest';
import { chatGptUsageObligations, claudeUsageReadObligations } from '../../../src/ops/provider-obligations.js';
import type { OwnerStateSnapshot } from '../../../src/control-plane/state/store.js';
import { RESET_READ_GRACE_MS } from '../../../src/services/account-selection.js';
import { claudeUsageReadKey } from '../../../src/services/claude-usage-read.js';

const NOW = Date.parse('2026-11-29T12:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString();

/** The slice of the owner snapshot the usage selectors read. */
function snapshot(tables: Record<string, Array<Record<string, unknown>>>, settings: Record<string, string> = {}) {
  const view = (rows: Array<Record<string, unknown>>, key = 'name') => ({
    all: () => rows,
    get: (id: unknown) => rows.find((row) => row[key] === id),
    by: (field: string, value: unknown) => rows.filter((row) => row[field] === value),
  });
  return {
    setting: (name: string) => settings[name] ?? null,
    accounts: view(tables.accounts ?? [], 'id'),
    table: (name: string) => view(tables[name] ?? []),
  } as unknown as OwnerStateSnapshot;
}

const account = (id: number, engine: string, patch: Record<string, unknown> = {}) => ({
  id, engine, state: 'enabled', mergedIntoAccountId: null, payloadId: 100 + id, updatedAt: iso(NOW - 86_400_000), ...patch,
});

describe('Claude server read obligations', () => {
  const reading = (id: number, accountId: number, weeklyReset: number) => ({
    id, accountId, fiveHourUsedPercent: null, fiveHourResetsAt: null, sevenDayUsedPercent: 99, sevenDayResetsAt: iso(weeklyReset),
  });

  it('arms one read per account at its reset plus the grace, bound session or not', () => {
    const work = claudeUsageReadObligations(
      snapshot({
        accounts: [account(1, 'claude'), account(2, 'claude', { state: 'paused' }), account(3, 'codex')],
        claudeUsageSnapshots: [reading(5, 1, NOW - 6 * 3_600_000), reading(4, 1, NOW - 7 * 86_400_000)],
      }),
    );
    expect(work).toEqual([{ key: '1', revision: '5:101:none', dueAt: NOW - 6 * 3_600_000 + RESET_READ_GRACE_MS }]);
  });

  it('follows the recorded backoff and lifts a head-bound outcome on a new login', () => {
    const state = (outcome: string, payloadId: number) => ({
      name: claudeUsageReadKey(1),
      version: JSON.stringify({ attempted_at: iso(NOW), outcome, reason: null, row_id: 5, payload_id: payloadId, failures: 1, next_at: iso(NOW + 600_000) }),
    });
    const tables = (outcome: string, payloadId: number) => ({
      accounts: [account(1, 'claude')],
      claudeUsageSnapshots: [reading(5, 1, NOW - 3_600_000)],
      versions: [state(outcome, payloadId)],
    });
    expect(claudeUsageReadObligations(snapshot(tables('unavailable', 101)))[0]?.dueAt).toBe(NOW + 600_000);
    expect(claudeUsageReadObligations(snapshot(tables('access_expired', 101)))).toEqual([]);
    expect(claudeUsageReadObligations(snapshot(tables('access_expired', 99)))[0]?.dueAt).toBe(NOW - 3_600_000 + RESET_READ_GRACE_MS);
  });

  it('is off while Claude is switched off fleet-wide', () => {
    expect(
      claudeUsageReadObligations(
        snapshot({ accounts: [account(1, 'claude')], claudeUsageSnapshots: [reading(5, 1, NOW - 3_600_000)] }, { claude_engine_disabled: '1' }),
      ),
    ).toEqual([]);
  });
});

describe('ChatGPT usage obligations after a reset', () => {
  const interval = 900_000;
  const row = (patch: Record<string, unknown>) => ({
    id: 9, accountId: 1, fetchedAt: iso(NOW), nextEligibleAt: iso(NOW + 300_000), primaryResetAt: null, secondaryResetAt: null, ...patch,
  });
  const due = (patch: Record<string, unknown>) =>
    chatGptUsageObligations(snapshot({ accounts: [account(1, 'codex')], chatgptUsageSnapshots: [row(patch)] }), interval)[0]!.dueAt;

  it('reads again just after a reset that comes before the next interval', () => {
    expect(due({})).toBe(NOW + interval);
    expect(due({ primaryResetAt: iso(NOW + 200_000) })).toBe(NOW + 200_000 + RESET_READ_GRACE_MS);
    // Never earlier than the provider's cooldown, never later than the interval.
    expect(due({ primaryResetAt: iso(NOW + 60_000), nextEligibleAt: iso(NOW + 800_000) })).toBe(NOW + 800_000);
    expect(due({ secondaryResetAt: iso(NOW + 86_400_000) })).toBe(NOW + interval);
    // A reset before the reading says nothing about when it goes out of date.
    expect(due({ primaryResetAt: iso(NOW - 60_000) })).toBe(NOW + interval);
  });
});
