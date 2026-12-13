import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { inArray } from 'drizzle-orm';
import { hosts, logs, providerAccounts, providerAccountSessions } from '../../../src/db/schema.js';
import type { Database } from '../../../src/db/client.js';
import { getTestDb } from '../../helpers/test-db.js';
import { sqlOwner } from '../../helpers/test-owner.js';
import { testKeyring } from '../../helpers/test-keyring.js';
import { buildHostApiTestApp } from '../../helpers/build-host-api-app.js';
import { hashApiKey } from '../../../src/util/api-key-helpers.js';

// A Codex launch that switches by restarting its app-server follows a binding
// a sibling's commit moved. Until its next heartbeat it still presents the
// account it started on; the lease is authoritative for such a launch, while
// a launch that advertised no switch mode keeps the old refusal.
const handle = await getTestDb();
describe.skipIf(!handle)('Codex restart-switch binding over /auth and /sync/bootstrap (MySQL)', () => {
  const db = handle?.db as Database;
  const keyring = testKeyring();
  const env = { INSTALLATION_ID: 'codex-restart-binding', ENCRYPTION_ACTIVE_KEY: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
    PUBLIC_BASE_URL: 'https://fleet.test', STATIC_ROOT: '', INSECURE_GRACE_MINUTES: 60 } as Parameters<typeof buildHostApiTestApp>[0]['env'];
  const createdHosts: number[] = [];
  const createdAccounts: number[] = [];
  const sessions: string[] = [];
  const at = () => new Date().toISOString();
  const account = async (label: string) => {
    const [row] = await db.insert(providerAccounts).values({ engine: 'codex', label, state: 'enabled', createdAt: at(), updatedAt: at() });
    createdAccounts.push(Number(row.insertId));
    return Number(row.insertId);
  };
  const host = async () => {
    const key = `sk-restart-${randomUUID().replaceAll('-', '')}`;
    const [row] = await db.insert(hosts).values({ fqdn: `restart-${randomUUID()}.test`, apiKey: key, apiKeyHash: hashApiKey(key),
      engines: 'codex', secure: 1, vip: 0, createdAt: at(), updatedAt: at() });
    createdHosts.push(Number(row.insertId));
    return { id: Number(row.insertId), key };
  };
  const lease = async (hostId: number, accountId: number, switchModes: string | null) => {
    const id = `restart-${randomUUID().replaceAll('-', '').slice(0, 24)}`;
    sessions.push(id);
    await db.insert(providerAccountSessions).values({ id, hostId, engine: 'codex', scopeId: 'restart-scope-aaaaaaaa', accountId,
      expiresAt: new Date(Date.now() + 300_000).toISOString(), createdAt: at(), switchModes });
    return id;
  };
  const post = async (key: string, url: string, body: Record<string, unknown>) => {
    const owner = await sqlOwner(db);
    const app = await buildHostApiTestApp({ db: owner.db, env, keyring });
    try {
      const r = await app.inject({ method: 'POST', url, headers: { 'x-api-key': key, 'content-type': 'application/json' }, payload: JSON.stringify(body) });
      return { status: r.statusCode, body: JSON.parse(r.payload) as Record<string, any>, raw: r.payload };
    } finally {
      await app.close();
      owner.close();
    }
  };
  const cleanup = async () => {
    if (sessions.length) await db.delete(providerAccountSessions).where(inArray(providerAccountSessions.id, sessions.splice(0)));
    if (createdAccounts.length) await db.delete(providerAccounts).where(inArray(providerAccounts.id, createdAccounts.splice(0)));
    if (createdHosts.length) {
      await db.delete(logs).where(inArray(logs.hostId, createdHosts));
      await db.delete(hosts).where(inArray(hosts.id, createdHosts.splice(0)));
    }
  };
  beforeEach(cleanup);
  afterAll(async () => {
    await cleanup();
    await handle!.pool.end();
  });

  it('serves the moved binding to a restart-capable lease and refuses a lease that cannot switch', async () => {
    const started = await account('Started on');
    const moved = await account('Moved to');
    const runs = await host();
    const restart = await lease(runs.id, moved, 'restart');
    const legacy = await lease(runs.id, moved, null);
    for (const url of ['/auth', '/sync/bootstrap']) {
      const followed = await post(runs.key, url, { engine: 'codex', command: 'retrieve', session_id: restart, account_id: started });
      expect(followed.raw, url).not.toContain('Account does not match session');
      expect(followed.status, url).toBe(200);
      const auth = url === '/auth' ? followed.body : followed.body.auth;
      expect(auth?.account_id, url).toBe(moved);
      const refused = await post(runs.key, url, { engine: 'codex', command: 'retrieve', session_id: legacy, account_id: started });
      expect(refused.status, url).toBe(422);
      expect(refused.raw, url).toContain('Account does not match session');
    }
  });
});
