import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { and, eq, inArray, sql } from 'drizzle-orm';
import {
  authCanonicalHeads,
  authEntries,
  authPayloads,
  providerAccounts,
  providerAccountSessions,
  chatgptUsageSnapshots,
  claudeUsageSnapshots,
} from '../../../src/db/schema.js';
import { getTestDb } from '../../helpers/test-db.js';
import { sqlOwner } from '../../helpers/test-owner.js';
import { removeHosts, seedHosts } from '../../helpers/host-rows.js';
import { testKeyring } from '../../helpers/test-keyring.js';
import { splitSqlStatements } from '../../../src/db/migration-sql.js';
import { createRunnerValidationService } from '../../../src/services/runner-validation.js';
import { createPooledAuthStoreService } from '../../../src/services/pooled-auth-store.js';
import { ProviderAccountsService } from '../../../src/services/provider-accounts.js';
import { AccountSwitchService } from '../../../src/services/account-switch.js';
import { ClaudeUsageService } from '../../../src/services/claude-usage.js';
import { pruneSupersededAuth } from '../../../src/services/auth-generation-retention.js';
import { withAccountTask } from '../../../src/services/account-task.js';
import { createAuthTrafficVerifier } from '../../../src/services/auth-traffic-verification.js';
import type { RunnerClient } from '../../../src/services/runner-client.js';
import { encrypt } from '../../../src/security/secret-box.js';
import { sha256Hex } from '../../../src/security/hash.js';

const handle = await getTestDb();
const owner = handle && await sqlOwner(handle.db);
describe.skipIf(!handle)('provider accounts on MySQL', () => {
  const db = handle?.db as NonNullable<typeof handle>['db'];
  const owned = owner?.db as typeof db;
  const keyring = testKeyring();
  const validation = createRunnerValidationService({ db: owned, keyring });
  const accounts = new ProviderAccountsService(owned, keyring);
  const runner: RunnerClient = {
    isConfigured: () => true,
    verify: async () => ({ ok: true, status: 'ok', reachable: true }),
    verifyClaude: async () => ({ ok: true, status: 'ok', reachable: true }),
  };
  const store = createPooledAuthStoreService({ db: owned, keyring, runnerValidation: validation, runner });
  const auth = (engine: 'codex' | 'claude', tag: string) =>
    engine === 'codex'
      ? {
          last_refresh: '2026-09-30T09:00:00Z',
          tokens: { access_token: `access-${tag}`, refresh_token: `refresh-${tag}`, account_id: tag },
        }
      : {
          last_refresh: '2026-09-30T09:00:00Z',
          claudeAiOauth: { accessToken: `sk-ant-oat01-${tag}`, refreshToken: `refresh-${tag}` },
        };
  const enroll = async (engine: 'codex' | 'claude', tag: string) =>
    (
      await store.storeCandidate({
        engine,
        auth: auth(engine, tag),
        sourceHostId: null,
        requireLastRefresh: false,
        logAction: 'test.account',
        enrollAccount: true,
      })
    ).account_id!;
  const cleanup = async () => {
    // This suite requires the explicitly opted-in disposable test DB.
    await db.delete(providerAccountSessions);
    await db.delete(authCanonicalHeads);
    await db.delete(authEntries);
    await db.delete(chatgptUsageSnapshots);
    await db.delete(claudeUsageSnapshots);
    await db.delete(authPayloads);
    await db.delete(providerAccounts);
    await seedHosts(db, 1, 2);
    await owner!.sync();
  };
  beforeAll(cleanup);
  beforeEach(cleanup);
  afterAll(async () => {
    await cleanup();
    await removeHosts(db, 1, 2);
    owner!.close();
    await handle!.pool.end();
  });

  it('lists account-scoped ChatGPT and Claude plans without exposing credential bodies', async () => {
    const codex = await enroll('codex', 'plan-codex');
    const claude = await store.storeCandidate({
      engine: 'claude',
      auth: { ...auth('claude', 'plan-claude'), claudeAiOauth: {
        accessToken: 'sk-ant-oat01-plan-claude', refreshToken: 'private-plan-refresh',
        subscriptionType: 'max', rateLimitTier: 'default_claude_max_20x',
      } },
      sourceHostId: null, requireLastRefresh: false, logAction: 'test.plan', enrollAccount: true,
    });
    const other = await enroll('claude', 'plan-unknown');
    const now = new Date().toISOString();
    await db.insert(chatgptUsageSnapshots).values({ accountId: codex, status: 'ok', planType: 'pro', fetchedAt: now, createdAt: now, nextEligibleAt: now });
    await owner!.sync();
    const listed = await accounts.list();
    expect(listed.find(a => a.id === codex)?.plan).toMatchObject({ name: 'Pro', source: 'chatgpt_usage', stale: false });
    expect(listed.find(a => a.id === claude.account_id)?.plan).toMatchObject({ name: 'Max 20×', source: 'claude_login' });
    expect(listed.find(a => a.id === other)?.plan).toMatchObject({ name: null, source: 'claude_login' });
    expect(JSON.stringify(listed)).not.toMatch(/private-plan-refresh|sk-ant-oat01-plan-claude|accessToken|refreshToken/);
    await db.update(authPayloads).set({ verificationState: 'failed' }).where(eq(authPayloads.accountId, claude.account_id!));
    await owner!.sync();
    expect((await accounts.list('claude')).find(a => a.id === claude.account_id)?.plan?.name).toBeNull();
  });

  it('counts exactly the accounts acquire could lease, without reserving one', async () => {
    const at = '2026-10-13T20:00:00Z';
    const account = async (engine: string, label: string, state: 'enabled' | 'paused', verificationState: string | null) => {
      await db.insert(providerAccounts).values({ engine, label, state, createdAt: at, updatedAt: at });
      const id = (await db.select().from(providerAccounts).where(eq(providerAccounts.label, label)))[0]!.id;
      if (verificationState === null) return id;
      const result = await db.insert(authPayloads).values({ engine, accountId: id, lastRefresh: at, sha256: sha256Hex(label), body: null, createdAt: at, verificationState });
      await db.update(providerAccounts).set({ payloadId: Number(result[0].insertId) }).where(eq(providerAccounts.id, id));
      return id;
    };
    const leasable = await account('grok', 'g-ok', 'enabled', 'verified');
    await account('grok', 'g-paused', 'paused', 'verified');
    await account('grok', 'g-failed', 'enabled', 'failed');
    await account('grok', 'g-none', 'enabled', null);
    await account('codex', 'c-ok', 'enabled', 'verified');
    await owner!.sync();
    expect(await accounts.countLeasable('grok')).toBe(1);
    expect(await db.select().from(providerAccountSessions)).toEqual([]);
    expect((await accounts.acquire(1, 'grok', 'scope-a', 'session-a', 90)).account.id).toBe(leasable);
    await db.update(providerAccounts).set({ state: 'paused' }).where(eq(providerAccounts.id, leasable));
    await owner!.sync();
    expect(await accounts.countLeasable('grok')).toBe(0);
    await expect(accounts.acquire(1, 'grok', 'scope-b', 'session-b', 90)).rejects.toMatchObject({ code: 'account_unavailable', message: 'No verified provider account available' });
  });

  it('adopts legacy head bytes without changing its digest or generation and migrates idempotently', async () => {
    const native = auth('codex', 'legacy');
    const entries = validation.normalizeAuthEntries(validation.ensureAuthsFallback(native, 'codex'), 'codex');
    const canonical = validation.canonicalizeAuthPayload(native, entries, native.last_refresh, 'codex');
    const raw = JSON.stringify(canonical);
    const body = encrypt(raw, keyring);
    const result = await db.insert(authPayloads).values({
      engine: 'codex',
      lastRefresh: native.last_refresh,
      sha256: sha256Hex(raw),
      body,
      generation: 7,
      createdAt: native.last_refresh,
      verificationState: 'verified',
    });
    const id = Number(result[0].insertId);
    await db
      .insert(authCanonicalHeads)
      .values({ engine: 'codex', payloadId: id, generation: 7, updatedAt: native.last_refresh });
    const migration = readFileSync(
      new URL('../../../src/db/migrations/0035_provider_accounts.sql', import.meta.url),
      'utf8',
    );
    const connection = await handle!.pool.getConnection();
    try {
      for (let round = 0; round < 2; round++)
        for (const stmt of splitSqlStatements(migration)) await connection.query(stmt);
    } finally {
      connection.release();
    }
    await owner!.sync();
    const rows = await db.select().from(providerAccounts);
    expect(rows).toHaveLength(1);
    const adopted = await validation.resolveCanonicalPayload('codex', rows[0]!.id);
    expect(adopted).toMatchObject({ id, body, sha256: sha256Hex(raw), generation: 7 });
    const freshLogin = {
      ...native,
      tokens: { ...native.tokens, access_token: 'new-access', refresh_token: 'new-refresh' },
    };
    expect((await accounts.resolveCandidate(freshLogin, 'codex')).id).toBe(rows[0]!.id);
    expect(await accounts.list('codex')).toHaveLength(1);
  });

  it('enrolls both engine pools independently, deduplicates refresh lineage and keeps admin metadata secret-free', async () => {
    const a = await enroll('claude', 'one');
    await enroll('claude', 'two');
    await enroll('claude', 'three');
    const c = await enroll('codex', 'one');
    expect(await accounts.list('claude')).toHaveLength(3);
    expect(await enroll('claude', 'one')).toBe(a);
    expect(await enroll('codex', 'one')).toBe(c);
    const updated = await store.storeCandidate({
      engine: 'claude',
      auth: {
        ...auth('claude', 'one'),
        claudeAiOauth: { accessToken: 'sk-ant-oat01-rotated', refreshToken: 'refresh-one' },
        last_refresh: '2026-09-30T09:01:00Z',
      },
      sourceHostId: null,
      requireLastRefresh: false,
      logAction: 'test.refresh',
    });
    expect(updated.account_id).toBe(a);
    expect(JSON.stringify(await accounts.list())).not.toMatch(
      /access_token|accessToken|refreshToken|sk-ant-oat01/,
    );
    await expect(accounts.resolveCandidate(auth('codex', 'one'), 'codex', a)).rejects.toThrow('not found');
    await expect(accounts.resolveCandidate(auth('claude', 'two'), 'claude', a)).rejects.toThrow(
      'different account',
    );
  });

  it('enrolls a fresh recognized login only on purpose despite an idle host binding and keeps explicit targets strict', async () => {
    const original = await enroll('codex', 'original');
    const before = await validation.resolveCanonicalPayload('codex', original);
    const upload = (extra: Record<string, unknown> = {}) =>
      store.storeCandidate({
        engine: 'codex',
        accountId: original,
        accountHint: true,
        auth: auth('codex', 'fresh-login'),
        sourceHostId: 1,
        requireLastRefresh: false,
        logAction: 'test.login',
        ...extra,
      });
    // A plain host sync never adds a ChatGPT account (like Claude's explicit enrolment).
    await expect(upload()).rejects.toMatchObject({ status: 409, code: 'account_enroll_required' });
    await expect(upload({ autoEnroll: false })).rejects.toMatchObject({ status: 403, code: 'account_enroll_insecure_host' });
    expect(await accounts.list('codex')).toHaveLength(1);
    const added = await upload({ accountId: undefined, accountHint: false, enrollAccount: true });
    expect(added.account_id).not.toBe(original);
    expect((await validation.resolveCanonicalPayload('codex', original))?.body).toBe(before?.body);
    await expect(accounts.resolveCandidate(auth('codex', 'fresh-login'), 'codex', original)).rejects.toThrow(
      'different account',
    );
    expect((await accounts.resolveCandidate(auth('codex', 'original'), 'codex', original, 1, true)).id).toBe(
      original,
    );
    expect(await accounts.list('codex')).toHaveLength(2);
  });

  it.each(['codex', 'claude'] as const)('keeps new login tokens in the sole %s account', async (engine) => {
    const id = await enroll(engine, 'original');
    const candidate = auth(engine, 'new-login');
    if (engine === 'codex') delete (candidate.tokens as Record<string, unknown>).account_id;
    const updated = await store.storeCandidate({
      engine,
      auth: { ...candidate, last_refresh: '2026-09-30T09:01:00Z' },
      sourceHostId: 1,
      requireLastRefresh: false,
      logAction: 'test.login',
    });
    expect(updated.account_id).toBe(id);
    expect(await accounts.list(engine)).toHaveLength(1);
    const selected = await validation.resolveCanonicalPayload(engine, id);
    expect(selected?.generation).toBe(2);
    expect(validation.validateCanonicalPayload(selected)?.auth).toMatchObject({
      ...candidate,
      last_refresh: '2026-09-30T09:01:00Z',
    });
  });

  it('attributes opaque full rotations to their session and requires assignment with multiple accounts', async () => {
    const a = await enroll('claude', 'a');
    const b = await enroll('claude', 'b');
    const beforeB = await accounts.get(b);
    await accounts.acquire(1, 'claude', 'scope', 'lease', 95, a);
    const rotated = auth('claude', 'fully-rotated');
    const updated = await store.storeCandidate({
      engine: 'claude',
      accountId: a,
      auth: { ...rotated, last_refresh: '2026-09-30T09:01:00Z' },
      sourceHostId: 1,
      requireLastRefresh: false,
      logAction: 'test.rotation',
    });
    expect(updated.account_id).toBe(a);
    expect(await accounts.list('claude')).toHaveLength(2);
    await expect(accounts.resolveCandidate(auth('claude', 'unassigned'), 'claude')).rejects.toMatchObject({
      code: 'account_assignment_required',
    });
    await expect(accounts.resolveCandidate(auth('claude', 'b'), 'claude', a)).rejects.toMatchObject({
      code: 'account_identity_mismatch',
    });
    expect(await accounts.get(b)).toEqual(beforeB);
  });

  it('keeps merged IDs usable for canonical reads, preferred reservations and uploads', async () => {
    const a = await enroll('claude', 'a');
    const b = await enroll('claude', 'b');
    const head = await validation.resolveCanonicalPayload('claude', b);
    await accounts.acquire(1, 'claude', 'scope', 'existing-lease', 95, b);
    await db.transaction(async (tx) => {
      await tx.update(authPayloads).set({ accountId: a }).where(eq(authPayloads.accountId, b));
      await tx
        .update(providerAccountSessions)
        .set({ accountId: a })
        .where(eq(providerAccountSessions.accountId, b));
      await tx
        .update(providerAccounts)
        .set({ payloadId: head!.id, generation: head!.generation })
        .where(eq(providerAccounts.id, a));
      await tx
        .update(providerAccounts)
        .set({ state: 'removed', payloadId: null, mergedIntoAccountId: a })
        .where(eq(providerAccounts.id, b));
    });
    await owner!.sync();
    expect((await accounts.get(b, 'claude')).id).toBe(a);
    expect(await accounts.canonicalId(b, 'claude')).toBe(a);
    expect((await validation.resolveCanonicalPayload('claude', b))?.id).toBe(head!.id);
    expect((await accounts.acquire(1, 'claude', 'scope', 'existing-lease', 95, b)).account.id).toBe(a);
    expect((await accounts.acquire(2, 'claude', 'fresh-scope', 'fresh-lease', 95, b)).account.id).toBe(a);
    const upload = await store.storeCandidate({
      engine: 'claude',
      accountId: b,
      auth: { ...auth('claude', 'rotated'), last_refresh: '2026-09-30T09:01:00Z' },
      sourceHostId: 1,
      requireLastRefresh: false,
      logAction: 'test.merged-upload',
    });
    expect(upload.account_id).toBe(a);
    expect(await accounts.list('claude')).toHaveLength(1);
    await expect(accounts.get(b, 'codex')).rejects.toThrow('not found');
  });

  it('balances atomic reservations, pins overlapping scopes, and excludes paused accounts from new scopes', async () => {
    const ids = [await enroll('claude', 'a'), await enroll('claude', 'b'), await enroll('claude', 'c')];
    const reset = new Date(Date.now() + 3600_000).toISOString();
    for (const [i, id] of ids.entries())
      await new ClaudeUsageService(owned, id).store({
        hostId: null,
        accountId: id,
        fiveHourUsedPercent: i === 1 ? 80 : 20,
        fiveHourResetsAt: reset,
        sevenDayUsedPercent: i === 1 ? 80 : 20,
        sevenDayResetsAt: reset,
      });
    const leases = await Promise.all(
      Array.from({ length: 12 }, (_, i) => accounts.acquire(1, 'claude', `scope-${i}`, `session-${i}`, 95)),
    );
    expect(leases.filter((l) => l.account.id === ids[1])).toHaveLength(0);
    expect(leases.filter((l) => l.account.id === ids[0])).toHaveLength(6);
    const pinned = leases[0]!.account.id;
    await accounts.update(pinned, { state: 'paused' });
    expect((await accounts.acquire(1, 'claude', 'scope-0', 'overlapping-session', 95)).account.id).toBe(
      pinned,
    );
    expect((await accounts.acquire(2, 'claude', 'new-scope', 'new-session', 95)).account.id).not.toBe(pinned);
    const retry = await accounts.acquire(1, 'claude', 'scope-0', 'session-0', 95);
    expect(retry.account.id).toBe(pinned);
    await expect(accounts.acquire(2, 'claude', 'scope-0', 'session-0', 95)).rejects.toThrow('already in use');
    await expect(accounts.acquire(1, 'codex', 'scope-0', 'codex-session', 95)).rejects.toMatchObject({
      code: 'account_unavailable',
    });
  });

  it('launches past an account at its quota reserve, and honours a soft preference only below it', async () => {
    const [a, b] = [await enroll('claude', 'reserve-a'), await enroll('claude', 'reserve-b')];
    const reset = new Date(Date.now() + 3600_000).toISOString();
    // The weekly reset stays outside the default 24-hour reserve release, so the full reserve counts.
    const weekly = new Date(Date.now() + 3 * 86_400_000).toISOString();
    // a at 70 %, b at 80 %: without a reserve a is the less used account.
    for (const [id, used] of [[a, 70], [b, 80]] as const)
      await new ClaudeUsageService(owned, id).store({ hostId: null, accountId: id, fiveHourUsedPercent: 10, fiveHourResetsAt: reset, sevenDayUsedPercent: used, sevenDayResetsAt: weekly });
    expect((await accounts.acquire(1, 'claude', 'plain', 'plain-session', 85)).account.id).toBe(a);
    await accounts.release(1, 'claude', 'plain-session');
    // 20 reserved: a scores 90, over the 85 % limit; b (80) takes the launch.
    await accounts.update(a, { reserve_percent: 20 });
    expect((await new AccountSwitchService(owned, keyring).pool('claude')).find((row) => row.id === a)).toMatchObject({ score: 90, used: 70, reserve_percent: 20 });
    expect((await accounts.acquire(1, 'claude', 'reserved', 'reserved-session', 85)).account.id).toBe(b);
    // A soft preference for a is ignored at its reserve and kept below it.
    expect((await accounts.acquire(1, 'claude', 'prefer-tight', 'prefer-tight-session', 85, undefined, 'connection', { prefer: a })).account.id).toBe(b);
    expect((await accounts.acquire(1, 'claude', 'prefer-wide', 'prefer-wide-session', 95, undefined, 'connection', { prefer: a })).account.id).toBe(a);
  });

  it('drains removal after sessions and rejects expired or foreign heartbeats and credential resurrection', async () => {
    const id = await enroll('claude', 'drain');
    await accounts.acquire(1, 'claude', 'scope', 'lease', 95);
    await accounts.update(id, { state: 'removing' });
    expect((await accounts.get(id)).state).toBe('removing');
    expect((await accounts.heartbeat(1, 'claude', 'lease')).account_id).toBe(id);
    await expect(accounts.heartbeat(2, 'claude', 'lease')).rejects.toThrow('not found');
    await accounts.release(1, 'claude', 'lease');
    expect((await accounts.get(id)).state).toBe('removed');
    expect(await validation.resolveCanonicalPayload('claude', id)).toBeNull();
    expect(
      (await db.select().from(authPayloads).where(eq(authPayloads.accountId, id))).every(
        (r) => r.body === null,
      ),
    ).toBe(true);
    await expect(enroll('claude', 'drain')).rejects.toThrow('retired');
    await db
      .update(authPayloads)
      .set({ purgeAfter: '2001-01-01T00:00:00Z', supersededAt: '2000-01-01T00:00:00Z' })
      .where(eq(authPayloads.accountId, id));
    await owner!.sync();
    await pruneSupersededAuth(owned);
    await expect(enroll('claude', 'drain')).rejects.toThrow('retired');
    const other = await enroll('claude', 'other');
    await accounts.acquire(1, 'claude', 'scope', 'expired', 95, undefined, 'timed');
    // A connection-owned lease ends with its connection, so the same old time does not end it.
    await accounts.acquire(1, 'claude', 'connected-scope', 'connected', 95);
    await db
      .update(providerAccountSessions)
      .set({ expiresAt: '2000-01-01T00:00:00Z' })
      .where(inArray(providerAccountSessions.id, ['expired', 'connected']));
    await owner!.sync();
    expect((await accounts.heartbeat(1, 'claude', 'connected')).account_id).toBe(other);
    await expect(accounts.heartbeat(1, 'claude', 'expired')).rejects.toThrow('not found');
    // A wrapper resuming from sleep re-reserves the reaped ID on its bound account.
    const reattached = await accounts.acquire(1, 'claude', 'scope', 'expired', 95, other);
    expect([reattached.session_id, reattached.account.id]).toEqual(['expired', other]);
    expect((await accounts.heartbeat(1, 'claude', 'expired')).account_id).toBe(other);
    expect((await accounts.get(other)).state).toBe('enabled');
  });

  it('releases internal runner reservations on failure and success', async () => {
    const id = await enroll('codex', 'task');
    await expect(
      withAccountTask(
        accounts,
        owned,
        validation,
        'codex',
        async () => {
          throw new Error('legacy');
        },
        async (selected) => {
          expect((selected.tokens as Record<string, unknown>).account_id).toBe('task');
          expect((await accounts.list())[0]!.sessions).toHaveLength(1);
          throw new Error('runner failed');
        },
      ),
    ).rejects.toThrow('runner failed');
    expect((await accounts.list())[0]!.sessions).toHaveLength(0);
    expect((await accounts.get(id)).state).toBe('enabled');
  });

  it('serves gateway traffic from the pool: past the head at its reserve, one lease per request, released after', async () => {
    // The production case of 2026-12-05: the head at 95 % with 10 % reserved, another account at 34 %.
    const [head, spare] = [await enroll('claude', 'gw-head'), await enroll('claude', 'gw-spare')];
    expect((await validation.resolveCanonicalPayload('claude'))?.accountId).toBe(head);
    const reset = new Date(Date.now() + 3600_000).toISOString();
    for (const [id, used] of [[head, 95], [spare, 34]] as const)
      await new ClaudeUsageService(owned, id).store({ hostId: null, accountId: id, fiveHourUsedPercent: 10, fiveHourResetsAt: reset, sevenDayUsedPercent: used, sevenDayResetsAt: reset });
    await accounts.update(head, { reserve_percent: 10 });

    // The canonical-head behaviour before: refused although the spare account has room.
    const headOnly = createAuthTrafficVerifier({ db: owned, runnerValidation: validation, engine: 'claude' });
    await expect(headOnly.getAuthSnapshot()).rejects.toMatchObject({ code: 'quota_reserve' });

    const traffic = createAuthTrafficVerifier({ db: owned, runnerValidation: validation, engine: 'claude', pool: { accounts } });
    const snapshot = (await traffic.getAuthSnapshot()) as { claudeAiOauth: { accessToken: string } };
    expect(snapshot.claudeAiOauth.accessToken).toBe('sk-ant-oat01-gw-spare');
    const held = await db.select().from(providerAccountSessions);
    expect(held).toEqual([expect.objectContaining({ hostId: 0, engine: 'claude', accountId: spare })]);
    await traffic.releaseSnapshot(snapshot);
    expect(await db.select().from(providerAccountSessions)).toHaveLength(0);

    // Every account at its reserve: only then the 429, and no lease is left behind.
    await new ClaudeUsageService(owned, spare).store({ hostId: null, accountId: spare, fiveHourUsedPercent: 10, fiveHourResetsAt: reset, sevenDayUsedPercent: 95, sevenDayResetsAt: reset });
    await accounts.update(spare, { reserve_percent: 10 });
    await expect(traffic.getAuthSnapshot()).rejects.toMatchObject({ status: 429, code: 'quota_reserve' });
    expect(await db.select().from(providerAccountSessions)).toHaveLength(0);
  });

  it('prevents a slow successful probe from restoring a concurrently removed account', async () => {
    const id = await enroll('claude', 'race');
    let releaseProbe!: () => void;
    let entered!: () => void;
    const pending = new Promise<void>((resolve) => {
      releaseProbe = resolve;
    });
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const slow: RunnerClient = {
      ...runner,
      verifyClaude: async () => {
        entered();
        await pending;
        return { ok: true, status: 'ok', reachable: true };
      },
    };
    const saving = createPooledAuthStoreService({
      db: owned,
      keyring,
      runnerValidation: validation,
      runner: slow,
    }).storeCandidate({
      engine: 'claude',
      accountId: id,
      auth: {
        ...auth('claude', 'race'),
        claudeAiOauth: { accessToken: 'sk-ant-oat01-new-race', refreshToken: 'new-race-refresh' },
        last_refresh: '2026-09-30T09:01:00Z',
      },
      sourceHostId: null,
      requireLastRefresh: false,
      logAction: 'test.race',
    });
    const outcome = saving.then(
      () => null,
      (error: unknown) => error,
    );
    await started;
    await accounts.update(id, { state: 'removing' });
    releaseProbe();
    expect(await outcome).toMatchObject({ message: 'Account is retired' });
    expect((await accounts.get(id)).state).toBe('removed');
    expect(
      await db
        .select()
        .from(authPayloads)
        .where(and(eq(authPayloads.accountId, id), sql`body IS NOT NULL`)),
    ).toHaveLength(0);
  });
});
