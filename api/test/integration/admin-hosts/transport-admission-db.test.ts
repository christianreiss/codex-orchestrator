import { randomUUID } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { eq, inArray } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { hosts, versions, type Host } from '../../../src/db/schema.js';
import { createHostAuthService, type HostAuthService } from '../../../src/services/host-auth.js';
import { assertReverseDnsMatch } from '../../../src/services/reverse-dns.js';
import { hashApiKey } from '../../../src/util/api-key-helpers.js';
import { SettingsService } from '../../../src/services/settings.js';
import { changeRow } from '../../helpers/owner-rows.js';
import { getTestDb } from '../../helpers/test-db.js';
import { sqlOwner, type SqlOwner } from '../../helpers/test-owner.js';
import { loadTestEnv } from '../../helpers/test-keyring.js';

vi.mock('../../../src/services/reverse-dns.js', () => ({
  assertReverseDnsMatch: vi.fn().mockResolvedValue(undefined),
}));
const handle = await getTestDb();
const flagNames = ['api_disabled', 'reverse_dns_enabled'];
describe.skipIf(!handle)('transport admission on MySQL', () => {
  const ids: number[] = [];
  let prior: (typeof versions.$inferSelect)[];
  let owner: SqlOwner;
  let auth: HostAuthService;
  const opts = { checkApiDisabled: true } as const;
  const request = (key?: string) =>
    ({
      headers: key ? { 'x-api-key': key } : {},
      method: 'POST',
      query: {},
      clientIp: '192.0.2.11',
      log: { warn: () => undefined },
    }) as unknown as FastifyRequest;
  const flag = (name: string, value: string) => new SettingsService(owner.db).set(name, value, { publish: false });
  async function seed(patch: Partial<Host> = {}) {
    const key = randomUUID(),
      now = new Date().toISOString();
    const result = await handle!.db
      .insert(hosts)
      .values({
        fqdn: `${randomUUID()}.admission.test`,
        apiKey: key,
        apiKeyHash: hashApiKey(key),
        status: 'active',
        secure: 1,
        ip4: '192.0.2.11',
        reverseDnsMode: null,
        engines: 'codex,claude,grok,kimi',
        lastContactAt: now,
        createdAt: now,
        updatedAt: now,
        ...patch,
      });
    const id = Number(result[0].insertId);
    ids.push(id);
    await owner.sync();
    return { id, key };
  }
  beforeAll(async () => {
    owner = await sqlOwner(handle!.db);
    auth = createHostAuthService({ db: owner.db, env: { ...loadTestEnv(), AUTH_RUNNER_IP_BYPASS: false } });
    prior = await handle!.db.select().from(versions).where(inArray(versions.name, flagNames));
    await flag('api_disabled', '0');
    await flag('reverse_dns_enabled', '0');
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.mocked(assertReverseDnsMatch).mockReset().mockResolvedValue(undefined);
    if (ids.length) await handle!.db.delete(hosts).where(inArray(hosts.id, ids));
    ids.length = 0;
    await owner.sync();
    await flag('api_disabled', '0');
    await flag('reverse_dns_enabled', '0');
  });
  afterAll(async () => {
    await handle!.db.delete(versions).where(inArray(versions.name, flagNames));
    if (prior.length) await handle!.db.insert(versions).values(prior);
    owner.close();
    await handle!.pool.end();
  });

  it('tells concurrent credentials apart without asking MySQL', async () => {
    const peers: { id: number; key: string }[] = [];
    for (const engines of ['codex', 'claude', 'grok', 'kimi']) peers.push(await seed({ engines }));
    const queries = vi.spyOn(handle!.pool, 'query');
    const connections = vi.spyOn(handle!.pool, 'getConnection');
    try {
      const result = await Promise.all(
        [...peers, ...[...peers].reverse()].map((peer) => auth.authenticate(request(peer.key), opts)),
      );
      expect(result.map((host) => host.id)).toEqual(
        [...peers, ...[...peers].reverse()].map((peer) => peer.id),
      );
      expect(queries).not.toHaveBeenCalled();
      expect(connections).not.toHaveBeenCalled();
    } finally {
      queries.mockRestore();
      connections.mockRestore();
    }
  });

  it('keeps hash-first and legacy variants fresh across key rotation and status changes', async () => {
    const hashed = await seed(),
      legacy = await seed({ apiKeyHash: null });
    expect((await auth.authenticate(request(legacy.key), opts)).id).toBe(legacy.id);
    expect((await auth.authenticate(request(hashed.key), opts)).id).toBe(hashed.id);
    const next = randomUUID();
    await changeRow(owner.db, 'hosts', hashed.id, { apiKeyHash: hashApiKey(next), credentialLookupHash: hashApiKey(next) } as never);
    await expect(auth.authenticate(request(hashed.key), opts)).rejects.toMatchObject({
      code: 'invalid_api_key',
    });
    expect((await auth.authenticate(request(next), opts)).id).toBe(hashed.id);
    await changeRow(owner.db, 'hosts', legacy.id, { status: 'inactive' });
    await expect(auth.authenticate(request(legacy.key), opts)).rejects.toMatchObject({
      code: 'host_inactive',
    });
  });

  it('refuses disabled admission before binding, DNS or checkpoint side effects, including absent credentials', async () => {
    const peer = await seed({ ip4: null, lastContactAt: '2000-01-01T00:00:00Z' });
    await flag('api_disabled', '1');
    await flag('reverse_dns_enabled', '1');
    const tx = vi.spyOn(handle!.db, 'transaction');
    try {
      for (const key of [peer.key, randomUUID(), undefined])
        await expect(auth.authenticate(request(key), opts)).rejects.toMatchObject({ code: 'api_disabled' });
      expect(tx).not.toHaveBeenCalled();
      expect(assertReverseDnsMatch).not.toHaveBeenCalled();
      const [row] = await handle!.db.select().from(hosts).where(eq(hosts.id, peer.id));
      expect(row).toMatchObject({ ip4: null, lastContactAt: '2000-01-01T00:00:00Z' });
    } finally {
      tx.mockRestore();
    }
  });

  it('retains strict kill-switch values and fresh inherited versus explicit reverse-DNS policy', async () => {
    const peer = await seed();
    await flag('api_disabled', 'true'); // The existing transport kills only on exact '1'.
    expect((await auth.authenticate(request(peer.key), opts)).id).toBe(peer.id);
    await flag('reverse_dns_enabled', '1');
    vi.mocked(assertReverseDnsMatch).mockRejectedValue(new Error('DNS failure'));
    await expect(auth.authenticate(request(peer.key), opts)).rejects.toMatchObject({
      code: 'reverse_dns_failed',
    });
    await changeRow(owner.db, 'hosts', peer.id, { reverseDnsMode: 0 });
    expect((await auth.authenticate(request(peer.key), opts)).id).toBe(peer.id);
    await changeRow(owner.db, 'hosts', peer.id, { reverseDnsMode: 1 });
    await flag('reverse_dns_enabled', '0');
    await expect(auth.authenticate(request(peer.key), opts)).rejects.toMatchObject({
      code: 'reverse_dns_failed',
    });
  });

  it('uses the policy at arrival while the next request sees a concurrent change', async () => {
    const peer = await seed();
    vi.mocked(assertReverseDnsMatch).mockRejectedValue(new Error('DNS failure'));
    const [host] = await Promise.all([auth.authenticate(request(peer.key), opts), flag('reverse_dns_enabled', '1')]);
    expect(host.id).toBe(peer.id);
    expect(assertReverseDnsMatch).not.toHaveBeenCalled();
    await expect(auth.authenticate(request(peer.key), opts)).rejects.toMatchObject({ code: 'reverse_dns_failed' });
  });

  it('keeps temporary expiry and checkpoint revalidation', async () => {
    const expired = await seed({ expiresAt: '2000-01-01T00:00:00Z' });
    await expect(auth.authenticate(request(expired.key), opts)).rejects.toMatchObject({
      code: 'host_expired',
    });
    const peer = await seed({ lastContactAt: '2000-01-01T00:00:00Z' });
    // The key changes while the contact of the old one waits to be stored.
    const [, refused] = await Promise.allSettled([
      changeRow(owner.db, 'hosts', peer.id, { apiKeyHash: hashApiKey('rotated'), credentialLookupHash: hashApiKey('rotated') } as never),
      auth.authenticate(request(peer.key), opts),
    ]);
    expect(refused).toMatchObject({ status: 'rejected', reason: { code: 'invalid_api_key' } });
    expect((await handle!.db.select().from(hosts).where(eq(hosts.id, peer.id)))[0]!.lastContactAt).toBe('2000-01-01T00:00:00Z');
  });
});
