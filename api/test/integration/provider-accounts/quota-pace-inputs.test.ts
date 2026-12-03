/**
 * Pace inputs against MySQL: the cold history reads (rows inside the lookback
 * plus the reading in force at its start), the account listing and the
 * worked example of the design (section 2.5) end to end.
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { inArray } from 'drizzle-orm';
import { authPayloads, chatgptUsageSnapshots, claudeUsageSnapshots, providerAccounts } from '../../../src/db/schema.js';
import { getTestDb } from '../../helpers/test-db.js';
import { testKeyring } from '../../helpers/test-keyring.js';
import { collectPaceInput } from '../../../src/services/quota-pace/inputs.js';
import { FLAT_24H_RATE, HOUR_MS, buildEnginePace } from '../../../src/services/quota-pace.js';

const handle = await getTestDb();
describe.skipIf(!handle)('quota pace inputs on MySQL', () => {
  const db = handle?.db as NonNullable<typeof handle>['db'];
  const keyring = testKeyring();
  const ids: number[] = [];
  const now = Date.now();
  const at = (hours: number) => new Date(now + hours * HOUR_MS).toISOString();
  // The design's worked examples are the flat 24 h rate; production reads 72 h weighted by default.
  const flatPace = async (engine: 'claude' | 'codex') =>
    buildEnginePace({ ...(await collectPaceInput(db, keyring, engine, now)), rate_basis: FLAT_24H_RATE }, null);

  const cleanup = async () => {
    if (!ids.length) return;
    await db.delete(claudeUsageSnapshots).where(inArray(claudeUsageSnapshots.accountId, ids));
    await db.delete(chatgptUsageSnapshots).where(inArray(chatgptUsageSnapshots.accountId, ids));
    await db.delete(authPayloads).where(inArray(authPayloads.accountId, ids));
    await db.delete(providerAccounts).where(inArray(providerAccounts.id, ids.splice(0)));
  };
  beforeEach(cleanup);
  afterAll(async () => {
    await cleanup();
    await handle!.pool.end();
  });

  const enroll = async (engine: 'claude' | 'codex', label: string) => {
    const created = at(-200);
    const [row] = await db.insert(providerAccounts).values({ engine, label, state: 'enabled', createdAt: created, updatedAt: created });
    const id = Number(row.insertId);
    ids.push(id);
    const [payload] = await db.insert(authPayloads).values({
      accountId: id, engine, lastRefresh: created, sha256: 'a'.repeat(64), createdAt: created, body: null, verificationState: 'verified',
    });
    await db.update(providerAccounts).set({ payloadId: Number(payload.insertId) }).where(inArray(providerAccounts.id, [id]));
    return id;
  };
  const claude = (accountId: number, hours: number, weekly: number, resetIn: number) =>
    db.insert(claudeUsageSnapshots).values({
      accountId, source: 'statusline', sevenDayUsedPercent: weekly, sevenDayResetsAt: at(resetIn), fetchedAt: at(hours), createdAt: at(hours),
    });

  it('reproduces the worked example from stored change points', async () => {
    const privateId = await enroll('claude', 'Private');
    const ics = await enroll('claude', 'ICS');
    const dls = await enroll('claude', 'DLS');
    await claude(privateId, -25, 76, 24);
    await claude(privateId, -1, 86, 24);
    await claude(ics, -25, 46, 72);
    await claude(ics, -2, 52, 72);
    await claude(dls, -30, 15, 120);

    const input = await collectPaceInput(db, keyring, 'claude', now);
    const byLabel = Object.fromEntries(input.accounts.map((a) => [a.label, a]));
    // The anchor before the lookback is read: DLS is fully covered with a gain of 0.
    expect(byLabel.DLS!.long!.history!.map((r) => r.used)).toEqual([15]);
    expect(byLabel.Private!.long!.history!.map((r) => r.used)).toEqual([76, 86]);
    expect(input.target_percent).toBe(95);

    const pace = await flatPace('claude');
    expect(pace.demand).toMatchObject({ basis: 'history_24h' });
    expect(pace.demand.per_hour).toBeCloseTo(16 / 24, 6);
    expect(pace.verdict).toBe('room');
    expect(pace.waste.by_account.map((w) => [w.account_id, Math.round(w.points)])).toEqual([[ics, 4], [dls, 48]]);
    expect(pace.band!.floor_per_hour).toBeCloseTo(131.5 / 120, 3);
    expect(pace.band!.ceiling_per_hour).toBeCloseTo(322 / 120, 3);
  });

  it('reads only usable Codex polls and the weekly slot by its length', async () => {
    const id = await enroll('codex', 'Codex');
    const poll = (hours: number, status: string, weekly: number) =>
      db.insert(chatgptUsageSnapshots).values({
        accountId: id, status, primaryUsedPercent: 5, primaryLimitSeconds: 18000, primaryResetAt: at(2),
        secondaryUsedPercent: weekly, secondaryLimitSeconds: 604800, secondaryResetAt: at(100), fetchedAt: at(hours), nextEligibleAt: at(hours), createdAt: at(hours),
      });
    await poll(-26, 'ok', 30);
    await poll(-5, 'error', 99);
    await poll(-1, 'ok', 42);
    const input = await collectPaceInput(db, keyring, 'codex', now);
    expect(input.accounts[0]!.long!.history!.map((r) => r.used)).toEqual([30, 42]);
    const pace = await flatPace('codex');
    expect(pace.accounts[0]!.long.rate_per_hour).toBeCloseTo(12 / 24, 6);
  });
});
