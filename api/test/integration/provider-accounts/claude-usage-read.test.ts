import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { desc, eq, like, or } from 'drizzle-orm';
import * as schema from '../../../src/db/schema.js';
import { authCanonicalHeads, authEntries, authPayloads, logs, providerAccounts, versions } from '../../../src/db/schema.js';
import type { Database } from '../../../src/db/client.js';
import { getTestDb } from '../../helpers/test-db.js';
import { sqlOwner } from '../../helpers/test-owner.js';
import { testKeyring } from '../../helpers/test-keyring.js';
import { createRunnerValidationService } from '../../../src/services/runner-validation.js';
import { createPooledAuthStoreService } from '../../../src/services/pooled-auth-store.js';
import type { RunnerClient } from '../../../src/services/runner-client.js';
import { setClaudeIdentityFetch } from '../../../src/services/claude-identity.js';
import { ClaudeUsageService, forgetClaudeReadingConfirmations } from '../../../src/services/claude-usage.js';
import {
  readClaudeAccountUsage,
  readClaudeUsageReadState,
  setClaudeUsageFetch,
} from '../../../src/services/claude-usage-read.js';
import { ProviderAccountsService } from '../../../src/services/provider-accounts.js';
import { RESET_READ_GRACE_MS } from '../../../src/services/account-selection.js';
import { setNewAccountUsageReader } from '../../../src/services/account-usage-refresh.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const handle = await getTestDb();
const owner = handle && await sqlOwner(handle.db);

describe.skipIf(!handle)('Claude server usage read after a reset (MySQL)', () => {
  const db = handle?.db as Database;
  const owned = owner?.db as typeof db;
  const keyring = testKeyring();
  const validation = createRunnerValidationService({ db: owned, keyring });
  const runner: RunnerClient = {
    isConfigured: () => true,
    verify: async () => ({ ok: true, status: 'ok', reachable: true, definitive: true }),
    verifyClaude: async () => ({ ok: true, status: 'ok', reachable: true, definitive: true }),
    refreshClaude: async () => {
      throw new Error('a usage read must never spend a refresh token');
    },
    refreshCodex: async () => {
      throw new Error('a usage read must never spend a refresh token');
    },
  };
  const store = createPooledAuthStoreService({ db: owned, keyring, runnerValidation: validation, runner });
  let run = 0;
  let request: ReturnType<typeof vi.fn<typeof fetch>>;

  const enroll = async (accessExpiresAt: number) => {
    run += 1;
    const result = await store.storeCandidate({
      engine: 'claude',
      auth: {
        last_refresh: new Date(Date.now() - 10 * MINUTE).toISOString(),
        claudeAiOauth: {
          accessToken: `sk-ant-oat01-usage-${run}`,
          refreshToken: `sk-ant-ort01-usage-${run}`,
          expiresAt: accessExpiresAt,
          scopes: ['user:inference', 'user:profile'],
          subscriptionType: 'max',
        },
      },
      sourceHostId: null,
      requireLastRefresh: false,
      logAction: 'test.enroll',
      enrollAccount: true,
      runnerVerified: true,
    });
    return result.account_id!;
  };
  /** The console evidence: weekly 99 % whose reset passed 6 h ago, read from a statusline before. */
  const staleReading = async (accountId: number, resetAgoMs = 6 * HOUR) => {
    const at = Date.now() - resetAgoMs - 30 * MINUTE;
    await new ClaudeUsageService(owned, accountId).store(
      {
        accountId,
        source: 'statusline',
        fiveHourUsedPercent: 20,
        fiveHourResetsAt: new Date(at + 2 * HOUR).toISOString(),
        sevenDayUsedPercent: 99,
        sevenDayResetsAt: new Date(at + 30 * MINUTE).toISOString(),
      },
      at,
    );
  };
  const latest = async (accountId: number) =>
    (
      await db
        .select()
        .from(schema.claudeUsageSnapshots)
        .where(eq(schema.claudeUsageSnapshots.accountId, accountId))
        .orderBy(desc(schema.claudeUsageSnapshots.id))
        .limit(1)
    )[0]!;

  const cleanup = async () => {
    await db.delete(versions).where(or(like(versions.name, 'claude_usage_read:%'), eq(versions.name, 'claude_engine_disabled')));
    await db.delete(authCanonicalHeads);
    await db.delete(authEntries);
    await db.delete(schema.claudeUsageSnapshots);
    await db.delete(authPayloads);
    await db.delete(providerAccounts);
    await db.delete(logs).where(or(like(logs.action, 'provider_account.%'), like(logs.action, 'auth.%'), like(logs.action, 'test.%')));
    await owner!.sync();
  };
  beforeEach(async () => {
    await cleanup();
    forgetClaudeReadingConfirmations();
    setClaudeIdentityFetch((async () =>
      new Response(JSON.stringify({ account: { uuid: `acc-${run + 1}` }, organization: { uuid: 'org' } }))) as typeof fetch);
    const week = new Date(Date.now() + 7 * 86_400_000 - HOUR).toISOString();
    request = vi.fn<typeof fetch>(async () =>
      new Response(JSON.stringify({ five_hour: { utilization: 0, resets_at: null }, seven_day: { utilization: 2, resets_at: week } })),
    );
    setClaudeUsageFetch(request);
  });
  afterEach(() => {
    setClaudeIdentityFetch(null);
    setClaudeUsageFetch(null);
  });
  afterAll(async () => {
    await cleanup();
    owner!.close();
    await handle!.pool.end();
  });

  it('reads an idle account after its reset, files it as a server read and lets the console show it', async () => {
    const accountId = await enroll(Date.now() + 4 * HOUR);
    await staleReading(accountId);
    const result = await readClaudeAccountUsage({ db: owned, keyring }, accountId);
    expect(result.outcome).toBe('read');
    expect(request).toHaveBeenCalledTimes(1);
    const row = await latest(accountId);
    expect(row.source).toBe('server_read');
    expect(row.hostId).toBeNull();
    expect(row.sevenDayUsedPercent).toBe(2);
    expect(row.fiveHourUsedPercent).toBe(0);
    expect(row.fiveHourResetsAt).toBeNull();
    expect((await readClaudeUsageReadState(owned, accountId))?.outcome).toBe('read');
    const usage = (await new ProviderAccountsService(owned, keyring).usage(accountId, 'claude')) as Record<string, unknown>;
    expect(usage.source).toBe('server_read');
    expect(usage.weekly_used_percent).toBe(2);
    expect(usage.server_read).toBeNull();
    // The new window is running: nothing is due until its own reset.
    await expect(readClaudeAccountUsage({ db: owned, keyring }, accountId)).resolves.toEqual({ outcome: 'not_due' });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('waits for the grace after a reset, so a working session reports first', async () => {
    const accountId = await enroll(Date.now() + 4 * HOUR);
    await staleReading(accountId, RESET_READ_GRACE_MS / 2);
    await expect(readClaudeAccountUsage({ db: owned, keyring }, accountId)).resolves.toEqual({ outcome: 'not_due' });
    expect(request).not.toHaveBeenCalled();
  });

  it('never spends the refresh token: an expired access token is recorded and not sent', async () => {
    const accountId = await enroll(Date.now() - 2 * HOUR);
    await staleReading(accountId);
    await expect(readClaudeAccountUsage({ db: owned, keyring }, accountId)).resolves.toEqual({ outcome: 'access_expired' });
    expect(request).not.toHaveBeenCalled();
    const usage = (await new ProviderAccountsService(owned, keyring).usage(accountId, 'claude')) as Record<string, unknown>;
    expect((usage.server_read as { outcome: string }).outcome).toBe('access_expired');
    // Same login: not asked again.
    await expect(readClaudeAccountUsage({ db: owned, keyring }, accountId)).resolves.toEqual({ outcome: 'not_due' });
  });

  it('records a refusal without failing the login and backs off after an outage', async () => {
    const accountId = await enroll(Date.now() + 4 * HOUR);
    await staleReading(accountId);
    setClaudeUsageFetch(async () => new Response('{}', { status: 401 }));
    await expect(readClaudeAccountUsage({ db: owned, keyring }, accountId)).resolves.toEqual({ outcome: 'rejected' });
    const head = await validation.resolveCanonicalPayload('claude', accountId);
    expect(head?.verificationState).toBe('verified');

    await db.delete(versions).where(like(versions.name, 'claude_usage_read:%'));
    await owner!.sync();
    const outage = vi.fn<typeof fetch>(async () => new Response('{}', { status: 503 }));
    setClaudeUsageFetch(outage);
    await expect(readClaudeAccountUsage({ db: owned, keyring }, accountId)).resolves.toEqual({ outcome: 'unavailable' });
    const state = await readClaudeUsageReadState(owned, accountId);
    expect(state?.failures).toBe(1);
    expect(Date.parse(state!.next_at) - Date.parse(state!.attempted_at)).toBe(5 * MINUTE);
    await expect(readClaudeAccountUsage({ db: owned, keyring }, accountId)).resolves.toEqual({ outcome: 'not_due' });
    // Five minutes on, the second failure doubles the wait.
    const later = Date.now() + 5 * MINUTE + 1000;
    await expect(readClaudeAccountUsage({ db: owned, keyring, now: () => later }, accountId)).resolves.toEqual({ outcome: 'unavailable' });
    const second = await readClaudeUsageReadState(owned, accountId);
    expect(second?.failures).toBe(2);
    expect(Date.parse(second!.next_at) - Date.parse(second!.attempted_at)).toBe(10 * MINUTE);
    expect(outage).toHaveBeenCalledTimes(2);
  });

  it('an operator Verify reads a new account at once, never with a refresh, and keeps a running retry wait', async () => {
    // A new account without any reading: the schedule never reads it, a forced read does.
    const accountId = await enroll(Date.now() + 4 * HOUR);
    await expect(readClaudeAccountUsage({ db: owned, keyring }, accountId)).resolves.toEqual({ outcome: 'not_due' });
    const forced = await readClaudeAccountUsage({ db: owned, keyring }, accountId, { force: true });
    expect(forced.outcome).toBe('read');
    expect(request).toHaveBeenCalledTimes(1);
    expect((await latest(accountId)).sevenDayUsedPercent).toBe(2);

    // An outage recorded by a forced read without a reading binds row 0 and holds back only the next forced read.
    const other = await enroll(Date.now() + 4 * HOUR);
    setClaudeUsageFetch(async () => new Response('{}', { status: 503 }));
    await expect(readClaudeAccountUsage({ db: owned, keyring }, other, { force: true })).resolves.toEqual({ outcome: 'unavailable' });
    expect((await readClaudeUsageReadState(owned, other))?.row_id).toBe(0);
    await expect(readClaudeAccountUsage({ db: owned, keyring }, other, { force: true })).resolves.toEqual({ outcome: 'backoff' });
    await staleReading(other);
    setClaudeUsageFetch(request);
    await expect(readClaudeAccountUsage({ db: owned, keyring }, other)).resolves.toMatchObject({ outcome: 'read' });

    // An expired access token stays unsent when forced, too.
    const expired = await enroll(Date.now() - 2 * HOUR);
    await expect(readClaudeAccountUsage({ db: owned, keyring }, expired, { force: true })).resolves.toEqual({ outcome: 'access_expired' });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('reads a new account once right after it is enrolled, through the installed reader', async () => {
    const reader = vi.fn(async (_engine: string, accountId: number) => {
      const result = await readClaudeAccountUsage({ db: owned, keyring }, accountId, { force: true });
      return { outcome: result.outcome === 'read' ? ('read' as const) : ('skipped' as const), reason: null };
    });
    setNewAccountUsageReader(reader);
    try {
      const accountId = await enroll(Date.now() + 4 * HOUR);
      await vi.waitFor(() => expect(reader).toHaveBeenCalledWith('claude', accountId));
      await vi.waitFor(async () => expect((await latest(accountId))?.source).toBe('server_read'));
      expect(reader).toHaveBeenCalledTimes(1);
    } finally {
      setNewAccountUsageReader(null);
    }
  });

  it('does nothing while Claude is switched off fleet-wide', async () => {
    const accountId = await enroll(Date.now() + 4 * HOUR);
    await staleReading(accountId);
    await db.insert(versions).values({ name: 'claude_engine_disabled', version: '1', updatedAt: new Date().toISOString() });
    await owner!.sync();
    await expect(readClaudeAccountUsage({ db: owned, keyring }, accountId)).resolves.toEqual({ outcome: 'not_due' });
    expect(request).not.toHaveBeenCalled();
  });
});
