import { randomUUID } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { hosts, installTokens, hostAuthStates, hostAuthDigests, hostUsers, logs, adminEvents, versions, type Host } from '../../../src/db/schema.js';
import { pruneHosts, recordHostContact } from '../../../src/services/host-lifecycle.js';
import { HOST_CHECKPOINTS_SINCE } from '../../../src/services/host-pruning.js';
import { HostManagementService } from '../../../src/services/host-management.js';
import { makeAdminEventsWriter } from '../../../src/services/admin-events-writer.js';
import type { SettingsService } from '../../../src/services/settings.js';
import { changeRow } from '../../helpers/owner-rows.js';
import { getTestDb } from '../../helpers/test-db.js';
import { sqlOwner, type SqlOwner } from '../../helpers/test-owner.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';
const handle = await getTestDb();
const now = new Date('2026-10-11T16:00:00Z');
const settings = { getInt: async () => 0 } as unknown as SettingsService;
describe.skipIf(!handle)('host lifecycle and installer transactions on MySQL', () => {
  const ids: number[] = []; let management: HostManagementService, owner: SqlOwner;
  let since: typeof versions.$inferSelect | undefined;
  beforeAll(async () => {
    // A host is never pruned for silence before the server kept track of contacts: that began long ago here.
    [since] = await handle!.db.select().from(versions).where(eq(versions.name, HOST_CHECKPOINTS_SINCE));
    const version = '2026-01-01T00:00:00Z';
    await handle!.db.insert(versions).values({ name: HOST_CHECKPOINTS_SINCE, version, updatedAt: version }).onDuplicateKeyUpdate({ set: { version } });
    owner = await sqlOwner(handle!.db);
    management = new HostManagementService({ db: owner.db, env: { ...loadTestEnv(), PUBLIC_BASE_URL: 'https://lifecycle.test' }, keyring: testKeyring(), events: makeAdminEventsWriter(owner.db) });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    if (!ids.length) return;
    for (const table of [installTokens, hostAuthStates, hostAuthDigests, hostUsers, logs, adminEvents]) await handle!.db.delete(table).where(inArray(table.hostId, ids));
    await handle!.db.delete(hosts).where(inArray(hosts.id, ids)); ids.length = 0;
    await owner.sync();
  });
  afterAll(async () => {
    owner.close();
    await handle!.db.delete(versions).where(eq(versions.name, HOST_CHECKPOINTS_SINCE));
    if (since) await handle!.db.insert(versions).values(since);
    await handle!.pool.end();
  });
  async function seed(patch: Partial<Host> = {}) {
    const result = await handle!.db.insert(hosts).values({ fqdn: `${randomUUID()}.lifecycle.test`, apiKey: randomUUID(), createdAt: '2026-10-11T15:00:00Z', updatedAt: '2026-10-11T15:00:00Z', ...patch });
    const id = Number(result[0].insertId); ids.push(id);
    return (await handle!.db.select().from(hosts).where(eq(hosts.id, id)))[0]!;
  }
  it.each(['codex', 'claude', 'grok', 'kimi'])('renews %s pooled hosts and removes abandoned/expired hosts with dependent state', async engines => {
    const db = handle!.db;
    const live = await seed({ engines, apiCalls: 1, expiresAt: '2026-10-11T16:01:00Z' });
    const abandoned = await seed({ engines });
    await db.insert(installTokens).values({ hostId: abandoned.id, token: randomUUID(), apiKey: 'hash', fqdn: abandoned.fqdn, engine: engines, expiresAt: '2026-10-11T16:30:00Z', createdAt: '2026-10-11T15:00:00Z' });
    await db.insert(hostUsers).values({ hostId: abandoned.id, username: 'installer', firstSeen: '2026-10-11T15:00:00Z', lastSeen: '2026-10-11T15:00:00Z' });
    await owner.sync();
    await recordHostContact(owner.db, live, now); await pruneHosts(owner.db, settings, now);
    expect(await db.select().from(hosts).where(eq(hosts.id, abandoned.id))).toEqual([]);
    expect(await db.select().from(installTokens).where(eq(installTokens.hostId, abandoned.id))).toEqual([]);
    expect(await db.select().from(hostUsers).where(eq(hostUsers.hostId, abandoned.id))).toEqual([]);
    expect((await db.select().from(hosts).where(eq(hosts.id, live.id)))[0]?.expiresAt).toBe('2026-10-11T18:00:00Z');
    await pruneHosts(owner.db, settings, new Date('2026-10-11T18:00:00Z'));
    expect(await db.select().from(hosts).where(eq(hosts.id, live.id))).toEqual([]);
  });
  it('keeps a host whose contact is being stored while the prune sweep selects it', async () => {
    const db = handle!.db; const host = await seed(); await owner.sync();
    const [, removed] = await Promise.all([recordHostContact(owner.db, host, now), pruneHosts(owner.db, settings, now)]);
    expect(removed).toBe(0);
    expect(await db.select().from(hosts).where(eq(hosts.id, host.id))).toMatchObject([{ lastContactAt: now.toISOString() }]);
  });
  it('compares an engine no-op against the row stored by a change in flight', async () => {
    const db = handle!.db; const host = await seed({ engines: 'codex', apiCalls: 1 }); await owner.sync();
    const [, changed] = await Promise.all([
      changeRow(owner.db, 'hosts', host.id, { engines: 'claude' }),
      management.setEngines(host.id, ['codex']),
    ]);
    expect(changed.engines).toBe('codex');
    expect((await db.select().from(hosts).where(eq(hosts.id, host.id)))[0]?.engines).toBe('codex');
    const audit = (await db.select().from(logs).where(eq(logs.hostId, host.id))).find(row => row.action === 'admin.host.engines');
    expect(JSON.parse(audit!.details!)).toMatchObject({ previous: 'claude', engines: 'codex' });
  });
  it('rolls token replacement back when insertion fails after deleting the prior token', async () => {
    const db = handle!.db; const registered = await management.register({ fqdn: `${randomUUID()}.mint.test` }); ids.push(registered.host.id);
    const prior = await db.select().from(installTokens).where(eq(installTokens.hostId, registered.host.id));
    const transaction = db.transaction.bind(db);
    vi.spyOn(db, 'transaction').mockImplementationOnce(async callback => transaction(async tx => {
      const insert = tx.insert.bind(tx);
      vi.spyOn(tx, 'insert').mockImplementation(((table: any) => {
        if (table === installTokens) throw new Error('injected token insert failure');
        return insert(table);
      }) as typeof tx.insert);
      return callback(tx);
    }));
    await expect(management.mintInstaller(registered.host.id)).rejects.toThrow('injected token insert failure');
    expect(await db.select().from(installTokens).where(eq(installTokens.hostId, registered.host.id))).toEqual(prior);
    expect(owner.runtime.state.snapshot().table('installTokens').by('hostId', registered.host.id).map(token => token.id)).toEqual(prior.map(token => token.id));
  });
});
