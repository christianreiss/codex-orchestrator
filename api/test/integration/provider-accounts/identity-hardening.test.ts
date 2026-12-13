import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { hashApiKey } from '../../../src/util/api-key-helpers.js';
import { buildHostApiTestApp } from '../../helpers/build-host-api-app.js';
import {
  authCanonicalHeads,
  authEntries,
  authPayloads,
  chatgptUsageSnapshots,
  hosts,
  grokAuthRefreshState,
  kimiAuthRefreshState,
  logs,
  providerAccounts,
  providerAccountSessions,
} from '../../../src/db/schema.js';
import type { Database } from '../../../src/db/client.js';
import { getTestDb } from '../../helpers/test-db.js';
import { sqlOwner } from '../../helpers/test-owner.js';
import { testKeyring } from '../../helpers/test-keyring.js';
import { createRunnerValidationService } from '../../../src/services/runner-validation.js';
import { createPooledAuthStoreService } from '../../../src/services/pooled-auth-store.js';
import { ProviderAccountsService } from '../../../src/services/provider-accounts.js';
import { setKimiIdentityFetch } from '../../../src/services/kimi-identity.js';
import { GROK_AUTH_SCOPE, GROK_OIDC_CLIENT_ID, GROK_OIDC_ISSUER } from '../../../src/services/grok-auth.js';
import type { RunnerClient, RunnerVerifyResult } from '../../../src/services/runner-client.js';

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const jwt = (claims: Record<string, unknown>) => `e30.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`;
let serial = 0;

const handle = await getTestDb();
const owner = handle && await sqlOwner(handle.db);
describe.skipIf(!handle)('provider identity rules for Codex, Grok and Kimi on MySQL', () => {
  const db = handle?.db as Database;
  const owned = owner?.db as typeof db;
  const keyring = testKeyring();
  const validation = createRunnerValidationService({ db: owned, keyring });
  const accounts = new ProviderAccountsService(owned, keyring);
  const verified: RunnerVerifyResult = { ok: true, status: 'ok', reachable: true, definitive: true };
  const runner: RunnerClient = {
    isConfigured: () => true,
    verify: async () => verified,
    verifyClaude: async () => verified,
    verifyGrok: async () => verified,
    verifyKimi: async () => verified,
  };
  const store = createPooledAuthStoreService({ db: owned, keyring, runnerValidation: validation, runner });
  const enroll = async (engine: 'codex' | 'grok' | 'kimi', auth: Record<string, unknown>) =>
    (
      await store.storeCandidate({ engine, auth, sourceHostId: null, requireLastRefresh: false, logAction: 'test.enroll', enrollAccount: true })
    ).account_id!;
  /** A host upload as `POST /auth` store passes it (secure host unless `secure: false`). */
  const host = (engine: 'codex' | 'grok' | 'kimi', auth: Record<string, unknown>, opts: { target?: number; hint?: boolean; secure?: boolean } = {}) =>
    accounts.resolveCandidateDetailed(auth, engine, opts.target, 1, opts.hint ?? true, false, opts.secure ?? true);
  const identityOf = async (id: number) => (await db.select().from(providerAccounts).where(eq(providerAccounts.id, id)))[0]!.identityKey;
  const remove = async (engine: 'codex' | 'grok' | 'kimi', id: number) => {
    await accounts.update(id, { state: 'removing' });
    await accounts.list(engine);
    expect((await db.select().from(providerAccounts).where(eq(providerAccounts.id, id)))[0]!.state).toBe('removed');
  };
  const cleanup = async () => {
    setKimiIdentityFetch(null);
    await db.delete(providerAccountSessions);
    await db.delete(authCanonicalHeads);
    await db.delete(authEntries);
    await db.delete(chatgptUsageSnapshots);
    await db.delete(grokAuthRefreshState);
    await db.delete(kimiAuthRefreshState);
    await db.delete(authPayloads);
    await db.delete(providerAccounts);
    await db.delete(logs).where(eq(logs.action, 'provider_account.identity_unresolved'));
    await owner!.sync();
  };
  beforeEach(cleanup);
  afterAll(async () => {
    await cleanup();
    owner?.close();
    await handle?.pool.end();
  });

  describe('Codex', () => {
    const codex = (workspace: string | null, user: string | null) => {
      serial += 1;
      return {
        last_refresh: '2026-11-28T09:00:00Z',
        tokens: {
          access_token: `access-${serial}`,
          refresh_token: `refresh-${serial}`,
          ...(workspace ? { account_id: workspace } : {}),
          id_token: jwt(user ? { 'https://api.openai.com/auth': { chatgpt_user_id: user } } : {}),
        },
      };
    };

    it('keeps the sole account taking new logins of its own seat from any host binding', async () => {
      const id = await enroll('codex', codex('ws-1', 'user-a'));
      expect(await identityOf(id)).toBe(sha('codex:ws-1:user-a'));
      expect((await host('codex', codex('ws-1', 'user-a'))).account.id).toBe(id);
      expect((await host('codex', codex('ws-1', 'user-a'), { target: id, hint: false })).account.id).toBe(id);
      expect((await host('codex', codex('ws-1', 'user-a'), { secure: false })).account.id).toBe(id);
      expect(await accounts.list('codex')).toHaveLength(1);
    });

    it('upgrades a workspace-keyed account to its seat once and never merges another seat into it', async () => {
      const id = await enroll('codex', codex('ws-1', 'user-a'));
      // Accounts identified before seats were told apart carry the workspace key.
      await db.update(providerAccounts).set({ identityKey: sha('codex:ws-1') }).where(eq(providerAccounts.id, id));
      await owner!.sync();
      await expect(host('codex', codex('ws-1', 'user-b'))).rejects.toMatchObject({ status: 409, code: 'account_enroll_required' });
      expect(await identityOf(id)).toBe(sha('codex:ws-1'));
      expect((await host('codex', codex('ws-1', 'user-a'))).account.id).toBe(id);
      expect(await identityOf(id)).toBe(sha('codex:ws-1:user-a'));
      const second = await enroll('codex', codex('ws-1', 'user-b'));
      expect(second).not.toBe(id);
      expect((await host('codex', codex('ws-1', 'user-a'))).account.id).toBe(id);
      expect((await host('codex', codex('ws-1', 'user-b'))).account.id).toBe(second);
    });

    it('upgrades a workspace-keyed account whose head names no seat', async () => {
      const id = await enroll('codex', codex('ws-2', null));
      expect(await identityOf(id)).toBe(sha('codex:ws-2'));
      expect((await host('codex', codex('ws-2', 'user-a'))).account.id).toBe(id);
      expect(await identityOf(id)).toBe(sha('codex:ws-2:user-a'));
      // A later login that names only the workspace still finds its one seat.
      expect((await host('codex', codex('ws-2', null))).account.id).toBe(id);
    });

    it('enrolls a new identity only on purpose and never from an insecure host', async () => {
      const a = await enroll('codex', codex('ws-1', 'user-a'));
      await expect(host('codex', codex('ws-9', 'user-z'), { target: a })).rejects.toMatchObject({ status: 409, code: 'account_enroll_required' });
      await expect(host('codex', codex('ws-9', 'user-z'), { secure: false })).rejects.toMatchObject({ status: 403, code: 'account_enroll_insecure_host' });
      expect(await accounts.list('codex')).toHaveLength(1);
      // The admin console (no source host) and explicit enrolment still add accounts.
      const viaAdmin = await accounts.resolveCandidateDetailed(codex('ws-8', 'user-y'), 'codex', undefined, null);
      expect(viaAdmin.created).toBe(true);
      const explicit = await accounts.resolveCandidateDetailed(codex('ws-9', 'user-z'), 'codex', undefined, 1, false, true, true);
      expect(explicit.created).toBe(true);
    });

    it('routes a known identity to its own account even from a session bound to another one', async () => {
      const a = await enroll('codex', codex('ws-1', 'user-a'));
      const b = await enroll('codex', codex('ws-2', 'user-b'));
      expect((await host('codex', codex('ws-1', 'user-a'), { target: b, hint: false })).account.id).toBe(a);
      // An operator replacing one account's credentials with another subscription is refused.
      await expect(accounts.resolveCandidate(codex('ws-1', 'user-a'), 'codex', b)).rejects.toMatchObject({ code: 'account_identity_mismatch' });
    });

    it('keeps a removed account removed until an explicit enrolment', async () => {
      const a = await enroll('codex', codex('ws-1', 'user-a'));
      await enroll('codex', codex('ws-2', 'user-b'));
      await remove('codex', a);
      await expect(host('codex', codex('ws-1', 'user-a'))).rejects.toMatchObject({ status: 409, code: 'account_removed' });
      const back = await accounts.resolveCandidateDetailed(codex('ws-1', 'user-a'), 'codex', undefined, 1, false, true, true);
      expect(back.created).toBe(true);
      expect(back.account.id).not.toBe(a);
    });

    it('refuses an unattributable login in a pool and files it under a sole account', async () => {
      const a = await enroll('codex', codex('ws-1', 'user-a'));
      expect((await host('codex', codex(null, null))).account.id).toBe(a);
      await enroll('codex', codex('ws-2', 'user-b'));
      await expect(host('codex', codex(null, null))).rejects.toMatchObject({ status: 409, code: 'account_assignment_required' });
    });

    it('answers a secure host store with account_enroll_required and serves /sync/bootstrap its own account', async () => {
      const a = await enroll('codex', codex('ws-1', 'user-a'));
      const key = `sk-identity-${randomUUID().replaceAll('-', '')}`;
      const at = new Date().toISOString();
      const [row] = await db.insert(hosts).values({ fqdn: `identity-${randomUUID()}.test`, apiKey: key, apiKeyHash: hashApiKey(key),
        engines: 'codex', secure: 1, vip: 0, createdAt: at, updatedAt: at });
      await owner!.sync();
      const hostId = Number(row.insertId);
      const env = { INSTALLATION_ID: 'identity-hardening', ENCRYPTION_ACTIVE_KEY: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
        PUBLIC_BASE_URL: 'https://fleet.test', STATIC_ROOT: '', INSECURE_GRACE_MINUTES: 60 } as Parameters<typeof buildHostApiTestApp>[0]['env'];
      const app = await buildHostApiTestApp({ db: owned, env, keyring });
      const post = (url: string, body: Record<string, unknown>) =>
        app.inject({ method: 'POST', url, headers: { 'x-api-key': key, 'content-type': 'application/json' }, payload: JSON.stringify(body) });
      try {
        const stored = await post('/auth', { engine: 'codex', command: 'store', auth: codex('ws-9', 'user-z') });
        expect(stored.statusCode).toBe(409);
        expect(JSON.parse(stored.payload)).toMatchObject({ code: 'account_enroll_required' });
        const boot = await post('/sync/bootstrap', { engine: 'codex', include_auth: true, auth_candidate: codex('ws-9', 'user-z') });
        expect(boot.statusCode).toBe(200);
        expect(JSON.parse(boot.payload).auth).toMatchObject({ candidate_credential_rejected: true, account_id: a });
        expect(await accounts.list('codex')).toHaveLength(1);
      } finally {
        await app.close();
        await db.delete(logs).where(eq(logs.hostId, hostId));
        await db.delete(hosts).where(eq(hosts.id, hostId));
        await owner!.sync();
      }
    });

    it('enrolls the first account of an empty pool from a host sync', async () => {
      const first = await host('codex', codex('ws-1', 'user-a'));
      expect(first.created).toBe(true);
    });
  });

  describe('Grok', () => {
    const grok = (user: string) => {
      serial += 1;
      return {
        [GROK_AUTH_SCOPE]: {
          auth_mode: 'oidc', key: `fixture-${serial}-access-token-123456789`, refresh_token: `fixture-${serial}-refresh-token-123456789`,
          create_time: new Date(Date.now() - 1000).toISOString(), expires_at: new Date(Date.now() + 3600_000).toISOString(),
          oidc_issuer: GROK_OIDC_ISSUER, oidc_client_id: GROK_OIDC_CLIENT_ID, user_id: user, email: `${user || 'anon'}@example.invalid`,
        },
      };
    };

    it('keys by user_id: the sole account keeps its logins, another subscription needs an enrolment', async () => {
      const one = await enroll('grok', grok('user-one'));
      expect((await host('grok', grok('user-one'))).account.id).toBe(one);
      await expect(host('grok', grok('user-two'))).rejects.toMatchObject({ status: 409, code: 'account_enroll_required' });
      await expect(host('grok', grok('user-two'), { secure: false })).rejects.toMatchObject({ status: 403, code: 'account_enroll_insecure_host' });
      const two = await enroll('grok', grok('user-two'));
      expect(two).not.toBe(one);
      expect((await host('grok', grok('user-one'), { target: two, hint: false })).account.id).toBe(one);
      await expect(accounts.resolveCandidate(grok('user-two'), 'grok', one)).rejects.toMatchObject({ code: 'account_identity_mismatch' });
      await remove('grok', two);
      await expect(host('grok', grok('user-two'))).rejects.toMatchObject({ code: 'account_removed' });
    });

    it('refuses a login without user_id in a pool of two', async () => {
      await enroll('grok', grok('user-one'));
      await enroll('grok', grok('user-two'));
      await expect(host('grok', grok(''))).rejects.toMatchObject({ status: 409, code: 'account_identity_missing' });
    });

    it('never files a login without user_id under the sole attributed account, nor enrolls it next to one', async () => {
      const one = await enroll('grok', grok('user-one'));
      await expect(host('grok', grok(''))).rejects.toMatchObject({ status: 409, code: 'account_identity_missing' });
      // A host's account hint is no proof either.
      await expect(host('grok', grok(''), { target: one, hint: true })).rejects.toMatchObject({ code: 'account_identity_missing' });
      await expect(enroll('grok', grok(''))).rejects.toMatchObject({ status: 409, code: 'account_identity_missing' });
      // An operator naming the account keeps the earlier rules.
      expect((await accounts.resolveCandidateDetailed(grok(''), 'grok', one, null, false)).account.id).toBe(one);
      expect((await db.select().from(providerAccounts)).length).toBe(1);
    });

    it('keeps filing an unnamed login under a sole legacy account without an identity', async () => {
      const first = await host('grok', grok(''));
      expect(first.created).toBe(true);
      expect((await host('grok', grok(''))).account.id).toBe(first.account.id);
    });
  });

  describe('Kimi', () => {
    let meCalls = 0;
    let outage = false;
    /** `/me` answers `u-<who>` for a token minted by `kimi(who)`. */
    const me = () =>
      setKimiIdentityFetch((async (url: unknown, init?: { headers?: Record<string, string> }) => {
        meCalls += 1;
        expect(String(url)).toBe('https://api.kimi.com/coding/v1/me');
        if (outage) return new Response('{}', { status: 503 });
        const who = String(init?.headers?.Authorization ?? '').replace('Bearer fixture-', '').split('_')[0];
        return new Response(JSON.stringify({ user_id: `u-${who}`, email: `${who}@example.invalid` }), { status: 200, headers: { 'content-type': 'application/json' } });
      }) as typeof fetch);
    const kimi = (who: string) => {
      serial += 1;
      return {
        kimi_code: {
          access_token: `fixture-${who}_${serial}-access-token-123456789`,
          refresh_token: `fixture-${who}_${serial}-refresh-token-123456789`,
          expires_at: Math.floor(Date.now() / 1000) + 1800,
          expires_in: 1800,
          scope: 'kimi-code',
          token_type: 'Bearer',
        },
        device_id: '3f9c5d7e-2a4b-4c6d-8e0f-1a2b3c4d5e6f',
        oauth_host: 'https://auth.kimi.com',
        base_url: 'https://api.kimi.com/coding/v1',
        last_refresh: new Date(Date.now() - 1000).toISOString(),
      };
    };
    const audits = async () =>
      (await db.select().from(logs).where(eq(logs.action, 'provider_account.identity_unresolved'))).map((r) => JSON.parse(r.details ?? '{}') as Record<string, unknown>);
    beforeEach(() => {
      meCalls = 0;
      outage = false;
      me();
    });

    it('enrolls the first login with its /me identity and refuses a second subscription instead of overwriting it', async () => {
      const first = await host('kimi', kimi('alice'));
      expect(first.created).toBe(true);
      expect(first.account.label).toBe('alice@example.invalid');
      expect(await identityOf(first.account.id)).toBe(sha('kimi:https://auth.kimi.com:u-alice'));
      // Re-login of the same subscription stays on its account.
      expect((await host('kimi', kimi('alice'), { target: first.account.id })).account.id).toBe(first.account.id);
      await expect(host('kimi', kimi('bob'), { target: first.account.id })).rejects.toMatchObject({ status: 409, code: 'account_enroll_required' });
      expect(await accounts.list('kimi')).toHaveLength(1);
      const bob = await accounts.resolveCandidateDetailed(kimi('bob'), 'kimi', undefined, 1, false, true, true);
      expect(bob.created).toBe(true);
      expect(bob.account.id).not.toBe(first.account.id);
      expect(meCalls).toBeGreaterThan(0);
    });

    it('records the identity of an account enrolled without one on its next login', async () => {
      setKimiIdentityFetch(null); // lookup skipped: the account gets a credential key
      const id = await enroll('kimi', kimi('alice'));
      expect(await identityOf(id)).toMatch(/^credential:/);
      me();
      expect((await host('kimi', kimi('alice'))).account.id).toBe(id);
      expect(await identityOf(id)).toBe(sha('kimi:https://auth.kimi.com:u-alice'));
      await expect(host('kimi', kimi('bob'))).rejects.toMatchObject({ code: 'account_enroll_required' });
    });

    it('refuses an unidentified Kimi login while /me is down, also for a sole account', async () => {
      const alice = await enroll('kimi', kimi('alice'));
      outage = true;
      // Kimi hosts upload only logins, never rotations: a sole account does not take one it cannot attribute.
      await expect(host('kimi', kimi('alice'))).rejects.toMatchObject({ status: 503, code: 'account_identity_unavailable' });
      expect(await audits()).toEqual([expect.objectContaining({ engine: 'kimi', lookup: 'unavailable', outcome: 'refused' })]);
      expect((await accounts.list('kimi')).map((a) => a.id)).toEqual([alice]);
      await expect(accounts.resolveCandidateDetailed(kimi('carol'), 'kimi', undefined, 1, false, true, true)).rejects.toMatchObject({
        status: 503,
        code: 'account_identity_unavailable',
      });
      outage = false;
      await enroll('kimi', kimi('bob'));
      outage = true;
      await expect(host('kimi', kimi('alice'))).rejects.toMatchObject({ status: 503, code: 'account_identity_unavailable' });
    });
  });
});
