/** Bounded Grok and Kimi credential history: what the prune deletes, what it keeps, and that renewals run beside it. */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { asc, eq } from 'drizzle-orm';
import mysql from 'mysql2/promise';
import { drizzle } from 'drizzle-orm/mysql2';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createOwnedControlPlane } from '../../../src/control-plane/bootstrap.js';
import { acquireStorageOwnership } from '../../../src/control-plane/storage-owner.js';
import type { Database } from '../../../src/db/client.js';
import * as schema from '../../../src/db/schema.js';
import { pruneSupersededAuth } from '../../../src/services/auth-generation-retention.js';
import { createGrokAuthOwner } from '../../../src/services/grok-auth-owner.js';
import { GROK_AUTH_SCOPE, GROK_OIDC_CLIENT_ID, GROK_OIDC_ISSUER, selectGrokCredential } from '../../../src/services/grok-auth.js';
import { createKimiAuthOwner } from '../../../src/services/kimi-auth-owner.js';
import { selectKimiCredential } from '../../../src/services/kimi-auth.js';
import { createPooledAuthStoreService } from '../../../src/services/pooled-auth-store.js';
import type { RunnerClient, RunnerVerifyInput, RunnerVerifyResult } from '../../../src/services/runner-client.js';
import { createRunnerValidationService } from '../../../src/services/runner-validation.js';
import { readDbConfig } from '../../helpers/test-db.js';
import { removeHosts, seedHosts } from '../../helpers/host-rows.js';
import { sqlOwner } from '../../helpers/test-owner.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';

const config = readDbConfig();
const DAY = 86_400_000;
/** Raise it to measure a production-size backlog (PRUNE_BACKLOG=30000). */
const BACKLOG = Number(process.env.PRUNE_BACKLOG ?? 1200);
const ok: RunnerVerifyResult = { ok: true, status: 'ok', reachable: true, definitive: true };
const token = (kind: string, tag: string) => `fixture-${tag}-${kind}-token-123456789`;
const iso = (at: number) => new Date(at).toISOString();

const engines = [
  {
    engine: 'grok' as const,
    table: schema.grokAuthRefreshState,
    createOwner: createGrokAuthOwner,
    select: (auth: Record<string, unknown>) => selectGrokCredential(auth, true),
    login: (tag: string, lifetime: number): Record<string, unknown> => ({
      [GROK_AUTH_SCOPE]: {
        auth_mode: 'oidc', key: token('access', tag), refresh_token: token('refresh', tag), create_time: iso(Date.now() - 1000), expires_at: iso(Date.now() + lifetime * 1000),
        oidc_issuer: GROK_OIDC_ISSUER, oidc_client_id: GROK_OIDC_CLIENT_ID, user_id: 'fixture-user-one', email: 'fixture@example.invalid',
      },
    }),
  },
  {
    engine: 'kimi' as const,
    table: schema.kimiAuthRefreshState,
    createOwner: createKimiAuthOwner as unknown as typeof createGrokAuthOwner,
    select: (auth: Record<string, unknown>) => selectKimiCredential(auth, true),
    login: (tag: string, lifetime: number): Record<string, unknown> => ({
      kimi_code: { access_token: token('access', tag), refresh_token: token('refresh', tag), expires_at: Math.floor(Date.now() / 1000) + lifetime, expires_in: 1800, scope: 'kimi-code', token_type: 'Bearer' },
      device_id: '0123456789abcdef0123456789abcdef', oauth_host: 'https://auth.kimi.com', base_url: 'https://api.kimi.com/coding/v1', last_refresh: iso(Date.now() - 1000),
    }),
  },
];

describe.skipIf(!config).each(engines)('$engine credential history', (c) => {
  const keyring = testKeyring();
  let pool: mysql.Pool;
  let db: Database;
  let closeOwner: (() => Promise<void>) | undefined;
  let accountId: number;
  let headId: number;
  let sent: string[];
  let queries: string[];

  // Like the real one: a bearer past its expiry is refused before the provider is asked.
  const verify = async ({ authJson }: RunnerVerifyInput): Promise<RunnerVerifyResult> =>
    Date.parse(c.select(authJson)!.expiresAt) > Date.now() ? ok : { ok: false, status: 'fail', reachable: true, definitive: false };
  const runner = { isConfigured: () => true, verify, verifyGrok: verify, verifyKimi: verify } as unknown as RunnerClient;
  const request: typeof fetch = async (url, init) => {
    if (String(url).endsWith('/.well-known/openid-configuration')) return new Response(JSON.stringify({ issuer: GROK_OIDC_ISSUER, token_endpoint: `${GROK_OIDC_ISSUER}/oauth/token` }));
    const used = (init?.body as URLSearchParams).get('refresh_token')!;
    sent.push(used);
    return new Response(JSON.stringify({ access_token: token('access', `r${sent.length}`), refresh_token: token('refresh', `r${sent.length}`), expires_in: 7200 }), { headers: { 'content-type': 'application/json' } });
  };
  const validation = (handle = db) => createRunnerValidationService({ db: handle, keyring });
  const store = (auth: Record<string, unknown>, extra: Record<string, unknown> = {}, handle = db) =>
    createPooledAuthStoreService({ db: handle, keyring, runnerValidation: validation(handle), runner }).storeCandidate({ engine: c.engine, auth, sourceHostId: null, requireLastRefresh: false, logAction: 'test.login', ...extra });
  const refresh = (minValiditySeconds: number) => c.createOwner({ db, keyring, runner, fetchImpl: request }).ensureFresh({ accountId, minValiditySeconds });
  const ids = async () => (await db.select({ id: schema.authPayloads.id }).from(schema.authPayloads).orderBy(asc(schema.authPayloads.id))).map((row) => row.id);
  const cleanup = async () => {
    for (const table of [schema.grokAuthRefreshState, schema.kimiAuthRefreshState, schema.providerAccountSessions, schema.authCanonicalHeads, schema.hostAuthStates, schema.authEntries, schema.authPayloads, schema.providerAccounts, schema.logs]) await db.delete(table);
  };
  /** Replaced renewals of the account, `age` days old, below its head. */
  const history = async (count: number, age: number, over: Partial<typeof schema.authPayloads.$inferInsert> = {}) => {
    const [top] = await db.select().from(schema.authPayloads).where(eq(schema.authPayloads.id, headId));
    const at = Date.now() - age * DAY;
    const first = (await ids()).length;
    for (let start = 0; start < count; start += 500)
      await db.insert(schema.authPayloads).values(Array.from({ length: Math.min(500, count - start) }, (_, i) => ({
        accountId, engine: c.engine, lastRefresh: iso(at), sha256: String(first + start + i).padStart(64, '0'), body: top!.body, createdAt: iso(at), generation: first + start + i, sourceKind: `${c.engine}_refresh`,
        verificationState: 'verified', credentialKind: top!.credentialKind, fingerprintKid: top!.fingerprintKid, accessFingerprint: String(first + start + i).padStart(64, 'a'), refreshFingerprint: String(first + start + i).padStart(64, 'b'), pairFingerprint: String(first + start + i).padStart(64, 'c'),
        accessExpiresAt: iso(at), supersededAt: iso(at), purgeAfter: iso(at + 180 * DAY), ...over,
      })));
  };
  const startOwner = async () => {
    const directory = await mkdtemp(join(tmpdir(), 'refresh-history-'));
    const storage = await acquireStorageOwnership(directory);
    const errors: unknown[] = [];
    const owner = await createOwnedControlPlane({ pool, handle: db, env: { ...loadTestEnv(), DB_DATABASE: String(config!.database) }, keyring, error: (error) => errors.push(error) });
    closeOwner = async () => {
      await owner.close();
      await storage.close();
      await rm(directory, { recursive: true, force: true });
      expect(errors).toEqual([]);
    };
  };

  beforeEach(async () => {
    queries = [];
    pool = mysql.createPool({ ...config!, connectionLimit: 4 });
    db = drizzle(pool, { schema, mode: 'default', logger: { logQuery: (query) => queries.push(query) } }) as Database;
    await cleanup();
    await seedHosts(db, 1);
    sent = [];
    // The login is stored through an owner of its own; each case ages the rows before the composed one reads them.
    const seeding = await sqlOwner(db);
    const stored = await store(c.login('original', 900), { enrollAccount: true }, seeding.db);
    accountId = stored.account_id!;
    headId = (await validation(seeding.db).resolveCanonicalPayload(c.engine, accountId))!.id;
    seeding.close();
    // A lineage that has rotated for a long time: the head's generation is above its history.
    const generation = BACKLOG * 2 + 100;
    await db.update(schema.authPayloads).set({ generation }).where(eq(schema.authPayloads.id, headId));
    await db.update(schema.providerAccounts).set({ generation }).where(eq(schema.providerAccounts.id, accountId));
    await db.update(schema.authCanonicalHeads).set({ generation }).where(eq(schema.authCanonicalHeads.engine, c.engine));
  });
  afterEach(async () => {
    await closeOwner?.();
    closeOwner = undefined;
    await cleanup();
    await removeHosts(db, 1);
    await pool.end();
  });

  it('works off a backlog in bounded steps while a renewal runs', async () => {
    await history(BACKLOG, 8);
    await history(20, 6);
    await startOwner();
    const steps: number[] = [];
    const timings: number[] = [];
    let renewal: Promise<unknown> | undefined;
    for (;;) {
      const started = performance.now();
      const step = pruneSupersededAuth(db);
      renewal ??= refresh(3600);
      const removed = await step;
      timings.push(performance.now() - started);
      if (!removed) break;
      steps.push(removed);
    }
    await renewal;
    expect(steps.every((count) => count <= 500)).toBe(true);
    expect(steps.reduce((sum, count) => sum + count, 0)).toBe(BACKLOG);
    expect(sent).toEqual([token('refresh', 'original')]);
    // The recent history, the replaced login and the new head remain.
    expect(await ids()).toHaveLength(22);
    if (process.env.PRUNE_BACKLOG) console.warn(`${c.engine}: ${steps.length} steps, longest ${Math.round(Math.max(...timings))} ms, total ${Math.round(timings.reduce((a, b) => a + b, 0))} ms`);
  }, 120_000);

  it('reads credential bodies by id only', async () => {
    await history(5, 1);
    await startOwner();
    queries = [];
    await refresh(3600);
    await validation().resolvePendingQuarantine!(c.engine, accountId);
    await validation().resolveCanonicalPayload(c.engine);
    await store(c.login('next', 900));
    await pruneSupersededAuth(db);
    const reads = queries.filter((query) => /^select .*`body`.* from `auth_payloads`/.test(query));
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.filter((query) => !/ where `auth_payloads`\.`id` (=|in) /.test(query))).toEqual([]);
  });

  it('keeps the head, a waiting renewal and what a refresh in flight names', async () => {
    const at = iso(Date.now() - 30 * DAY);
    await history(4, 30);
    const [base, waiting, stale, other] = (await ids()).filter((id) => id !== headId) as [number, number, number, number];
    await db.update(schema.authPayloads).set({ generation: BACKLOG * 2 + 101, verificationState: 'pending', supersededAt: null, purgeAfter: null }).where(eq(schema.authPayloads.id, waiting));
    await db.update(schema.authPayloads).set({ verificationState: 'failed', supersededAt: null, purgeAfter: null }).where(eq(schema.authPayloads.id, stale));
    await db.update(schema.authPayloads).set({ createdAt: at }).where(eq(schema.authPayloads.id, headId));
    await db.update(c.table).set({ state: 'uncertain', attemptId: 'attempt', basePayloadId: base, baseGeneration: 1 }).where(eq(c.table.accountId, accountId));
    await startOwner();
    expect(await pruneSupersededAuth(db)).toBe(2);
    const left = await ids();
    expect(left).toEqual([headId, base, waiting].sort((a, b) => a - b));
    expect(left).not.toContain(stale);
    expect(left).not.toContain(other);
  });

  it('does not let a deleted login back in', async () => {
    await startOwner();
    await refresh(3600);
    const head = (await validation().resolveCanonicalPayload(c.engine, accountId))!.id;
    expect(await pruneSupersededAuth(db, iso(Date.now() + 8 * DAY))).toBe(1);
    expect(await ids()).toEqual([head]);
    // By the time a row goes, its access token has expired, so the runner cannot confirm such a login.
    for (const extra of [{ sourceHostId: 1 }, { sourceHostId: 1, enrollAccount: true }, {}]) {
      const result = await store(c.login('original', -60), extra).then((r) => r.status, (error: { code?: string }) => error.code);
      expect(result).toMatch(/^(outdated|runner_unreachable|[a-z]+_generation_conflict)$/);
    }
    expect((await validation().resolveCanonicalPayload(c.engine, accountId))!.id).toBe(head);
    expect(await db.select().from(schema.providerAccounts)).toHaveLength(1);
  });
});
