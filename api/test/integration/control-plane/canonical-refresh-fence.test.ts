/**
 * A distinct Grok/Kimi login settles the refresh owner's ledger in the same
 * MySQL transaction that makes it the head. When the database refuses the
 * ledger write, the head, its payload row and its audit entry roll back with
 * it, and the old fence stays in force.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import * as schema from '../../../src/db/schema.js';
import type { Database } from '../../../src/db/client.js';
import { createCanonicalAuthStoreService } from '../../../src/services/canonical-auth-store.js';
import { createRunnerValidationService } from '../../../src/services/runner-validation.js';
import type { RunnerClient, RunnerVerifyResult } from '../../../src/services/runner-client.js';
import { setOwnedGrokState, setOwnedKimiState } from '../../../src/control-plane/streams/canonical-state.js';
import { GROK_AUTH_SCOPE, GROK_OIDC_CLIENT_ID, GROK_OIDC_ISSUER } from '../../../src/services/grok-auth.js';
import { getTestDb } from '../../helpers/test-db.js';
import { sqlOwner } from '../../helpers/test-owner.js';
import { storedRow } from '../../helpers/owner-rows.js';
import { testKeyring } from '../../helpers/test-keyring.js';

const handle = await getTestDb();
const bound = handle && await sqlOwner(handle.db);

afterAll(async () => {
  bound?.close();
  await handle?.pool.end();
});

const verified: RunnerVerifyResult = { ok: true, status: 'ok', reachable: true, definitive: true };
const runner: RunnerClient = { isConfigured: () => true, verify: async () => verified, verifyClaude: async () => verified, verifyGrok: async () => verified, verifyKimi: async () => verified };

const engines = [
  {
    engine: 'grok' as const,
    sqlTable: 'grok_auth_refresh_state',
    table: schema.grokAuthRefreshState,
    setState: setOwnedGrokState,
    login: (tag: string) => ({
      [GROK_AUTH_SCOPE]: {
        auth_mode: 'oidc', key: `fixture-grok-${tag}-access-token`, refresh_token: `fixture-grok-${tag}-refresh-token`,
        create_time: new Date(Date.now() - 1000).toISOString(), expires_at: new Date(Date.now() + 7200_000).toISOString(),
        oidc_issuer: GROK_OIDC_ISSUER, oidc_client_id: GROK_OIDC_CLIENT_ID, user_id: 'fixture-user',
      },
    }),
  },
  {
    engine: 'kimi' as const,
    sqlTable: 'kimi_auth_refresh_state',
    table: schema.kimiAuthRefreshState,
    setState: setOwnedKimiState as unknown as typeof setOwnedGrokState,
    login: (tag: string) => ({
      kimi_code: {
        access_token: `fixture-kimi-${tag}-access-token`, refresh_token: `fixture-kimi-${tag}-refresh-token`,
        expires_at: Math.floor(Date.now() / 1000) + 7200, expires_in: 1800, scope: 'kimi-code', token_type: 'Bearer',
      },
      device_id: '0123456789abcdef0123456789abcdef', oauth_host: 'https://auth.kimi.com', base_url: 'https://api.kimi.com/coding/v1',
      last_refresh: new Date(Date.now() - 1000).toISOString(),
    }),
  },
];

describe.skipIf(!handle).each(engines)('$engine: a refused ledger write rolls the head back', (c) => {
  const db = handle?.db as Database;
  const owned = bound?.db as Database;
  const keyring = testKeyring();
  const trigger = `refuse_${c.engine}_ledger_update`;
  const cleanup = async () => {
    await handle!.pool.query(`DROP TRIGGER IF EXISTS ${trigger}`);
    await db.delete(c.table);
    await db.delete(schema.providerAccountSessions);
    await db.delete(schema.authCanonicalHeads);
    await db.delete(schema.authEntries);
    await db.delete(schema.authPayloads);
    await db.delete(schema.providerAccounts);
    await db.delete(schema.logs);
  };
  beforeEach(async () => {
    await cleanup();
    await db.insert(schema.providerAccounts).values(storedRow(schema.providerAccounts, { id: 1, engine: c.engine, label: 'fixture', state: 'enabled', payloadId: null, generation: 0 }));
    await bound!.sync();
  });
  afterEach(cleanup);

  it('keeps the old head, rows and fence when the ledger write fails', async () => {
    const store = createCanonicalAuthStoreService({ db: owned, keyring, runnerValidation: createRunnerValidationService({ db: owned, keyring }), runner });
    const login = (tag: string) => store.storeCandidate({ engine: c.engine, accountId: 1, auth: c.login(tag), sourceHostId: null, requireLastRefresh: false, logAction: 'test.login' });
    const first = await login('first');
    expect(first.canonical_generation).toBe(1);
    await c.setState(owned, 1, { state: 'login_required', errorCode: 'invalid_grant', updatedAt: new Date().toISOString() });
    const rows = async () => (await db.select({ id: schema.authPayloads.id }).from(schema.authPayloads)).length;
    const audits = async () => (await db.select({ id: schema.logs.id }).from(schema.logs).where(eq(schema.logs.action, 'test.login'))).length;
    const before = { rows: await rows(), audits: await audits() };

    await handle!.pool.query(`CREATE TRIGGER ${trigger} BEFORE UPDATE ON ${c.sqlTable} FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'ledger write refused'`);
    await expect(login('second')).rejects.toThrow();

    const account = (await db.select().from(schema.providerAccounts).where(eq(schema.providerAccounts.id, 1)))[0]!;
    expect({ payloadId: account.payloadId, generation: account.generation }).toEqual({ payloadId: first.pending_payload_id, generation: 1 });
    expect(bound!.runtime.state.snapshot().table('providerAccounts').get(1)).toMatchObject({ payloadId: first.pending_payload_id, generation: 1 });
    expect({ rows: await rows(), audits: await audits() }).toEqual(before);
    const ledger = (await db.select().from(c.table).where(eq(c.table.accountId, 1)))[0]!;
    expect(ledger).toMatchObject({ state: 'login_required', errorCode: 'invalid_grant' });
    expect(bound!.runtime.state.snapshot().table(c.engine === 'grok' ? 'grokAuthRefreshState' : 'kimiAuthRefreshState').get(1)).toMatchObject({ state: 'login_required' });
  });
});
