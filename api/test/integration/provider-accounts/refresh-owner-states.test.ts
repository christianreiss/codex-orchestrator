/**
 * The refresh state machine of the Grok and Kimi owners: every state a crash or
 * a provider answer can leave behind, on the plain SQL path and on the
 * control-plane owner (production). One row per engine, the same expectations:
 * a refresh token is sent at most once, and a received answer is never lost.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { and, asc, eq, like } from 'drizzle-orm';
import mysql from 'mysql2/promise';
import { drizzle } from 'drizzle-orm/mysql2';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createOwnedControlPlane } from '../../../src/control-plane/bootstrap.js';
import { acquireStorageOwnership } from '../../../src/control-plane/storage-owner.js';
import { setOwnedGrokState, setOwnedKimiState } from '../../../src/control-plane/streams/canonical-state.js';
import type { Database } from '../../../src/db/client.js';
import * as schema from '../../../src/db/schema.js';
import { encrypt } from '../../../src/security/secret-box.js';
import { invalidateFleetEngineState } from '../../../src/services/engine-switch.js';
import { createGrokAuthOwner } from '../../../src/services/grok-auth-owner.js';
import { GROK_AUTH_SCOPE, GROK_OIDC_CLIENT_ID, GROK_OIDC_ISSUER, selectGrokCredential } from '../../../src/services/grok-auth.js';
import { createKimiAuthOwner } from '../../../src/services/kimi-auth-owner.js';
import { selectKimiCredential } from '../../../src/services/kimi-auth.js';
import { createPooledAuthStoreService } from '../../../src/services/pooled-auth-store.js';
import type { RunnerClient, RunnerVerifyResult } from '../../../src/services/runner-client.js';
import { createRunnerValidationService } from '../../../src/services/runner-validation.js';
import { SettingsService } from '../../../src/services/settings.js';
import { readDbConfig } from '../../helpers/test-db.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';

const config = readDbConfig();
const verified: RunnerVerifyResult = { ok: true, status: 'ok', reachable: true, definitive: true };
const unreachable: RunnerVerifyResult = { ok: false, status: 'fail', reachable: false, definitive: false };
const rejected: RunnerVerifyResult = { ok: false, status: 'fail', reachable: true, definitive: true };
const token = (kind: 'access' | 'refresh', tag: string) => `fixture-${tag}-${kind}-token-123456789`;

interface EngineCase {
  engine: 'grok' | 'kimi';
  label: string;
  stateTable: typeof schema.grokAuthRefreshState | typeof schema.kimiAuthRefreshState;
  setState: typeof setOwnedGrokState;
  createOwner: typeof createGrokAuthOwner;
  login(tag: string, lifetime: number): Record<string, unknown>;
  refreshTokenOf(auth: Record<string, unknown>): string | null | undefined;
}

const engines: EngineCase[] = [
  {
    engine: 'grok',
    label: 'Grok',
    stateTable: schema.grokAuthRefreshState,
    setState: setOwnedGrokState,
    createOwner: createGrokAuthOwner,
    login: (tag, lifetime) => ({
      [GROK_AUTH_SCOPE]: {
        auth_mode: 'oidc', key: token('access', tag), refresh_token: token('refresh', tag),
        create_time: new Date(Date.now() - 1000).toISOString(), expires_at: new Date(Date.now() + lifetime * 1000).toISOString(),
        oidc_issuer: GROK_OIDC_ISSUER, oidc_client_id: GROK_OIDC_CLIENT_ID, user_id: 'fixture-user-one', email: 'fixture@example.invalid',
      },
    }),
    refreshTokenOf: (auth) => selectGrokCredential(auth)?.refresh,
  },
  {
    engine: 'kimi',
    label: 'Kimi',
    stateTable: schema.kimiAuthRefreshState,
    setState: setOwnedKimiState as unknown as typeof setOwnedGrokState,
    createOwner: createKimiAuthOwner as unknown as typeof createGrokAuthOwner,
    login: (tag, lifetime) => ({
      kimi_code: {
        access_token: token('access', tag), refresh_token: token('refresh', tag), expires_at: Math.floor(Date.now() / 1000) + lifetime,
        expires_in: 1800, scope: 'kimi-code', token_type: 'Bearer',
      },
      device_id: '0123456789abcdef0123456789abcdef', oauth_host: 'https://auth.kimi.com', base_url: 'https://api.kimi.com/coding/v1',
      last_refresh: new Date(Date.now() - 1000).toISOString(),
    }),
    refreshTokenOf: (auth) => selectKimiCredential(auth)?.refresh,
  },
];

describe.skipIf(!config).each(engines)('$label refresh states', (c) => {
  describe.each(['sql', 'owner'] as const)('on the %s path', (path) => {
    const keyring = testKeyring();
    let pool: mysql.Pool;
    let db: Database;
    let closeOwner: (() => Promise<void>) | undefined;
    let accountId: number;
    let verdict: RunnerVerifyResult;
    let checks: number;
    let sent: string[];
    let answer: () => Response | Promise<Response>;

    const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
    const rotated = (tag = 'rotated') => ({ access_token: token('access', tag), refresh_token: token('refresh', tag), expires_in: 7200 });
    const verify = async () => {
      checks++;
      return verdict;
    };
    const runner = { isConfigured: () => true, verify: async () => verified, verifyClaude: async () => verified, verifyGrok: verify, verifyKimi: verify } as RunnerClient;
    const request: typeof fetch = async (url, init) => {
      if (String(url).endsWith('/.well-known/openid-configuration')) return json({ issuer: GROK_OIDC_ISSUER, token_endpoint: `${GROK_OIDC_ISSUER}/oauth/token` });
      sent.push((init?.body as URLSearchParams).get('refresh_token')!);
      return answer();
    };
    const refresh = (minValiditySeconds = 3600) => c.createOwner({ db, keyring, runner, fetchImpl: request }).ensureFresh({ accountId, minValiditySeconds });
    const code = (suffix: string) => ({ code: `${c.engine}_${suffix}` });
    const ledger = async () => (await db.select().from(c.stateTable).where(eq(c.stateTable.accountId, accountId)))[0]!;
    const validation = () => createRunnerValidationService({ db, keyring });
    const head = async () => (await validation().resolveCanonicalPayload(c.engine, accountId))!;
    const headRefreshToken = async () => c.refreshTokenOf(validation().validateCanonicalPayload(await head())!.auth);
    const rows = () => db.select({ id: schema.authPayloads.id }).from(schema.authPayloads).where(eq(schema.authPayloads.accountId, accountId));
    const audits = async () =>
      (await db.select({ action: schema.logs.action }).from(schema.logs).where(and(eq(schema.logs.engine, c.engine), like(schema.logs.action, `${c.engine}.auth.refresh.%`))).orderBy(asc(schema.logs.id)))
        .map((row) => row.action.replace(`${c.engine}.auth.refresh.`, ''));
    /** What a process that died after its durable intent leaves behind. */
    const intent = async () => {
      const base = await head();
      const attempt: { attemptId: string; basePayloadId: number; baseGeneration: number | null | undefined } = { attemptId: 'lost-attempt', basePayloadId: base.id, baseGeneration: base.generation };
      await c.setState(db, accountId, { state: 'refreshing', ...attempt, pendingPayloadId: null, responseEnc: null, updatedAt: new Date().toISOString() });
      return attempt;
    };
    const capture = async (attempt: Awaited<ReturnType<typeof intent>>, body = JSON.stringify(rotated())) =>
      c.setState(db, accountId, { state: 'refreshing', ...attempt, responseEnc: encrypt(JSON.stringify({ body, received_at: new Date().toISOString() }), keyring), updatedAt: new Date().toISOString() });

    const cleanup = async () => {
      for (const table of [schema.grokAuthRefreshState, schema.kimiAuthRefreshState, schema.providerAccountSessions, schema.authCanonicalHeads, schema.authEntries, schema.authPayloads, schema.providerAccounts, schema.logs])
        await db.delete(table);
      await db.delete(schema.versions).where(like(schema.versions.name, '%_engine_disabled'));
    };

    beforeEach(async () => {
      pool = mysql.createPool({ ...config!, connectionLimit: 4 });
      db = drizzle(pool, { schema, mode: 'default' }) as Database;
      await cleanup();
      if (path === 'owner') {
        const directory = await mkdtemp(join(tmpdir(), 'refresh-owner-'));
        const storage = await acquireStorageOwnership(directory);
        const errors: unknown[] = [];
        const owner = await createOwnedControlPlane({ pool, handle: db, env: { ...loadTestEnv(), DB_DATABASE: String(config!.database) }, keyring, error: (error) => errors.push(error) });
        closeOwner = async () => {
          await owner.close();
          await storage.close();
          await rm(directory, { recursive: true, force: true });
          expect(errors).toEqual([]);
        };
      }
      verdict = verified;
      checks = 0;
      sent = [];
      answer = () => json(rotated());
      const stored = await createPooledAuthStoreService({ db, keyring, runnerValidation: validation(), runner }).storeCandidate({
        engine: c.engine, auth: c.login('original', 900), sourceHostId: null, requireLastRefresh: false, logAction: 'test.login', enrollAccount: true,
      });
      accountId = stored.account_id!;
      checks = 0;
    });
    afterEach(async () => {
      await closeOwner?.();
      closeOwner = undefined;
      await cleanup();
      await pool.end();
    });

    it('renews once under concurrent callers and audits the steps', async () => {
      const results = await Promise.all(Array.from({ length: 5 }, () => refresh()));
      expect(sent).toEqual([token('refresh', 'original')]);
      expect(new Set(results.map((r) => r.row.id)).size).toBe(1);
      expect(await headRefreshToken()).toBe(token('refresh', 'rotated'));
      expect(await ledger()).toMatchObject({ state: 'idle', attemptId: null, basePayloadId: null, pendingPayloadId: null, responseEnc: null, errorCode: null });
      expect(await audits()).toEqual(['started', 'candidate', 'accepted']);
    });

    it('never sends the token again after an intent without a known outcome', async () => {
      await intent();
      await expect(refresh()).rejects.toMatchObject({ status: 503, ...code('refresh_uncertain') });
      expect(await ledger()).toMatchObject({ state: 'uncertain', errorCode: 'owner_lost_after_intent' });
      await expect(refresh()).rejects.toMatchObject(code('refresh_uncertain'));
      expect(sent).toEqual([]);
      expect(await audits()).toEqual(['uncertain']);
    });

    it('still serves the old bearer while it lasts after such a loss', async () => {
      // Kimi renews from half of the token lifetime on, so its bearer must be younger.
      await createPooledAuthStoreService({ db, keyring, runnerValidation: validation(), runner }).storeCandidate({
        engine: c.engine, auth: c.login('long', 1700), accountId, sourceHostId: null, requireLastRefresh: false, logAction: 'test.login',
      } as never);
      await intent();
      expect(await refresh(60)).toMatchObject({ refresh_state: 'uncertain' });
      expect(sent).toEqual([]);
    });

    it('never sends the token again when the connection broke after sending', async () => {
      answer = () => Promise.reject(new Error('socket hang up'));
      await expect(refresh()).rejects.toMatchObject(code('refresh_uncertain'));
      expect(await ledger()).toMatchObject({ state: 'uncertain', errorCode: 'transport_outcome_unknown' });
      answer = () => json(rotated());
      await expect(refresh()).rejects.toMatchObject(code('refresh_uncertain'));
      expect(sent).toHaveLength(1);
    });

    it('finishes from a captured answer without sending', async () => {
      await capture(await intent());
      expect((await refresh()).refresh_state).toBe('idle');
      expect(sent).toEqual([]);
      expect(await headRefreshToken()).toBe(token('refresh', 'rotated'));
      expect((await ledger()).responseEnc).toBeNull();
    });

    it('finishes when the candidate was stored but not yet noted', async () => {
      verdict = unreachable;
      await expect(refresh()).rejects.toMatchObject(code('refresh_pending'));
      const base = await head();
      await c.setState(db, accountId, { state: 'refreshing', basePayloadId: base.id, baseGeneration: base.generation, pendingPayloadId: null, updatedAt: new Date().toISOString() });
      verdict = verified;
      await refresh();
      expect(sent).toHaveLength(1);
      expect(await headRefreshToken()).toBe(token('refresh', 'rotated'));
      expect(await ledger()).toMatchObject({ state: 'idle', responseEnc: null });
    });

    it('only repeats the check while the runner is away', async () => {
      verdict = unreachable;
      await expect(refresh()).rejects.toMatchObject({ status: 503, ...code('refresh_pending') });
      await expect(refresh()).rejects.toMatchObject(code('refresh_pending'));
      expect(await ledger()).toMatchObject({ state: 'pending_verification', errorCode: 'verification_unavailable' });
      expect(await headRefreshToken()).toBe(token('refresh', 'original'));
      verdict = verified;
      await refresh();
      expect([sent.length, checks, (await rows()).length]).toEqual([1, 3, 2]);
      expect(await headRefreshToken()).toBe(token('refresh', 'rotated'));
    });

    describe('when the runner was away until the new access ran out', () => {
      /** The runner needs 300 s of access life; 200 s are left. */
      const lapse = async () => {
        answer = () => json({ ...rotated('first'), expires_in: 200 });
        verdict = unreachable;
        await expect(refresh()).rejects.toMatchObject(code('refresh_pending'));
        await db.update(schema.authPayloads).set({ createdAt: new Date(Date.now() - 600_000).toISOString() }).where(eq(schema.authPayloads.id, (await ledger()).pendingPayloadId!));
        answer = () => json(rotated('second'));
      };

      it('renews from the waiting login instead of checking it forever', async () => {
        await lapse();
        verdict = verified;
        await refresh();
        expect(sent).toEqual([token('refresh', 'original'), token('refresh', 'first')]);
        expect(await headRefreshToken()).toBe(token('refresh', 'second'));
        expect(await ledger()).toMatchObject({ state: 'idle', pendingPayloadId: null, responseEnc: null });
      });

      it('keeps the waiting login through a temporary refusal', async () => {
        await lapse();
        const waiting = (await ledger()).pendingPayloadId;
        answer = () => json({ error: 'temporarily_unavailable' }, 503, { 'retry-after': '20' });
        await expect(refresh()).rejects.toMatchObject(code('refresh_transient'));
        expect(await ledger()).toMatchObject({ state: 'pending_verification', pendingPayloadId: waiting, errorCode: 'temporarily_unavailable' });
        await expect(refresh()).rejects.toMatchObject(code('refresh_transient'));
        expect(sent).toHaveLength(2);
      });

      it('never sends the waiting token again after an intent without a known outcome', async () => {
        await lapse();
        answer = () => Promise.reject(new Error('socket hang up'));
        await expect(refresh()).rejects.toMatchObject(code('refresh_uncertain'));
        await expect(refresh()).rejects.toMatchObject(code('refresh_uncertain'));
        expect(sent).toHaveLength(2);
      });

      it('finishes from the answer captured for the waiting login', async () => {
        await lapse();
        const { basePayloadId, baseGeneration, pendingPayloadId } = await ledger();
        const attempt = { attemptId: 'second-attempt', basePayloadId: basePayloadId!, baseGeneration };
        await c.setState(db, accountId, { state: 'refreshing', ...attempt, pendingPayloadId, responseEnc: null, updatedAt: new Date().toISOString() });
        // Grok may leave the refresh token out: the one of the waiting login stays valid then.
        const { refresh_token: _kept, ...withoutRefresh } = rotated('second');
        await capture(attempt, JSON.stringify(c.engine === 'grok' ? withoutRefresh : rotated('second')));
        verdict = verified;
        await refresh();
        expect(sent).toHaveLength(1);
        expect(await headRefreshToken()).toBe(token('refresh', c.engine === 'grok' ? 'first' : 'second'));
      });
    });

    it('closes the ledger when the promotion was committed and nothing else', async () => {
      const base = await head();
      const done = await refresh();
      await c.setState(db, accountId, { state: 'pending_verification', attemptId: 'lost-attempt', basePayloadId: base.id, baseGeneration: base.generation, pendingPayloadId: done.row.id, updatedAt: new Date().toISOString() });
      expect((await refresh()).row.id).toBe(done.row.id);
      expect(sent).toHaveLength(1);
      expect(await ledger()).toMatchObject({ state: 'idle', attemptId: null, pendingPayloadId: null });
    });

    it('keeps an answer it cannot read for recovery by hand', async () => {
      answer = () => new Response('<html>not json</html>', { status: 200 });
      await expect(refresh()).rejects.toMatchObject(code('refresh_uncertain'));
      expect(await ledger()).toMatchObject({ state: 'uncertain', errorCode: 'response_invalid', responseEnc: expect.any(String) });
      await expect(refresh()).rejects.toMatchObject(code('refresh_uncertain'));
      expect(sent).toHaveLength(1);
    });

    it('asks for a new login when the grant or the new bearer is refused', async () => {
      answer = () => json({ error: 'invalid_grant' }, 400);
      await expect(refresh()).rejects.toMatchObject({ status: 401, ...code('login_required'), message: `${c.label} subscription refresh grant was rejected` });
      expect(await ledger()).toMatchObject({ state: 'login_required', errorCode: 'invalid_grant' });
      await expect(refresh()).rejects.toMatchObject({ ...code('login_required'), message: `${c.label} subscription login must be renewed` });
      expect(sent).toHaveLength(1);
      expect(await audits()).toEqual(['started', 'failed']);
    });

    it('keeps the old head when the new bearer is refused', async () => {
      verdict = rejected;
      await expect(refresh()).rejects.toMatchObject({ status: 401, ...code('login_required'), message: `${c.label} subscription renewal was rejected` });
      expect(await ledger()).toMatchObject({ state: 'login_required', errorCode: 'bearer_rejected' });
      expect(await headRefreshToken()).toBe(token('refresh', 'original'));
      expect(await audits()).toEqual(['started', 'candidate', 'failed']);
    });

    it('waits after a stated temporary refusal and stops on an unclear one', async () => {
      answer = () => json({ error: 'temporarily_unavailable' }, 503, { 'retry-after': '20' });
      await expect(refresh()).rejects.toMatchObject({ status: 503, ...code('refresh_transient') });
      const waiting = await ledger();
      expect(waiting).toMatchObject({ state: 'idle', errorCode: 'temporarily_unavailable' });
      expect(Date.parse(waiting.nextAttemptAt!) - Date.now()).toBeGreaterThan(15_000);
      await expect(refresh()).rejects.toMatchObject(code('refresh_transient'));
      expect(sent).toHaveLength(1);
      await c.setState(db, accountId, { state: 'idle', nextAttemptAt: null, updatedAt: new Date().toISOString() });
      answer = () => new Response('bad gateway', { status: 502 });
      await expect(refresh()).rejects.toMatchObject(code('refresh_uncertain'));
      expect(await ledger()).toMatchObject({ state: 'uncertain', errorCode: 'provider_outcome_unknown' });
      expect(await audits()).toEqual(['started', 'transient', 'started', 'uncertain']);
    });

    it('spends nothing while the engine is switched off', async () => {
      await new SettingsService(db).setFlag(c.engine === 'grok' ? 'grok_engine_disabled' : 'kimi_engine_disabled', true);
      invalidateFleetEngineState(db);
      await expect(refresh()).rejects.toMatchObject({ status: 403, code: 'engine_disabled' });
      expect(sent).toEqual([]);
    });
  });
});
