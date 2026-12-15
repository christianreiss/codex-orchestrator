import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '../../../src/db/client.js';
import { adminEvents, hosts, logs, versions } from '../../../src/db/schema.js';
import { decrypt } from '../../../src/security/secret-box.js';
import { makeAdminEventsWriter } from '../../../src/services/admin-events-writer.js';
import { HostManagementService } from '../../../src/services/host-management.js';
import { wsPublisher } from '../../../src/ws/publisher.js';
import { createDbFake } from '../../helpers/db-fake.js';
import { changeRow } from '../../helpers/owner-rows.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';
import { sha256Hex } from '../../../src/security/hash.js';

const fqdn = 'registered.example.test';
const oldKey = 'fixture-old-key';
const oldHash = sha256Hex(oldKey);
const createdAt = '2020-01-01T00:00:00Z';

function existingHost(engines = 'codex,claude') {
  return { id: 7, fqdn, apiKey: oldHash, apiKeyHash: oldHash, apiKeyEnc: null,
    status: 'active', secure: 1, engines, createdAt, updatedAt: createdAt, lastContactAt: new Date().toISOString() };
}

function harness(rows: Record<string, unknown>[] = [], defaultEngines = 'codex') {
  const fake = createDbFake();
  fake.tables.set(hosts, rows);
  const db = fake as unknown as Database;
  const keyring = testKeyring();
  const service = new HostManagementService({
    db, keyring, env: { ...loadTestEnv(), DEFAULT_HOST_ENGINES: defaultEngines },
    events: makeAdminEventsWriter(db),
  });
  return { fake, service, keyring };
}

afterEach(() => vi.restoreAllMocks());

describe('registration through the admin host service', () => {
  it.each([false, true])('stores key hashes and a decryptable envelope, then audits and publishes (rotation: %s)', async rotation => {
    const { fake, service, keyring } = harness(rotation ? [existingHost()] : []);
    const publish = vi.spyOn(wsPublisher, 'publish');
    const { host, apiKeyPlain } = await service.register({ fqdn: '  ' + fqdn + '\n', engines: ['codex', 'claude'] });
    const hash = sha256Hex(apiKeyPlain);
    expect(apiKeyPlain).not.toBe(oldKey);
    expect(hash).not.toBe(oldHash);
    const stored = fake.tables.get(hosts)!;
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ id: host.id, fqdn, apiKey: hash, apiKeyHash: hash, engines: 'codex,claude', status: 'active' });
    expect(decrypt(String(stored[0]!.apiKeyEnc), keyring)).toBe(apiKeyPlain);
    if (rotation) {
      expect(host.id).toBe(7);
      expect(stored[0]!.createdAt).toBe(createdAt);
      expect(stored[0]!.updatedAt).not.toBe(createdAt);
      expect(fake.inserts.filter(row => row.table === hosts)).toHaveLength(0);
    }
    const event = rotation ? 'host.updated' : 'host.created';
    expect(fake.tables.get(adminEvents)).toContainEqual(expect.objectContaining({
      type: event, hostId: host.id,
      payload: expect.objectContaining({ fqdn, secure: true, engines: 'codex,claude' }),
    }));
    expect(fake.tables.get(logs)).toContainEqual(expect.objectContaining({ hostId: host.id,
      action: rotation ? 'host.rotated' : 'host.created',
      details: JSON.stringify({ fqdn, engines: 'codex,claude' }),
    }));
    expect(publish).toHaveBeenCalledWith(event, { id: host.id, fqdn });
  });

  it('judges a disabled engine on the assignment at the time the rotation runs', async () => {
    const { fake, service } = harness([existingHost()]);
    fake.tables.set(versions, [{ name: 'codex_engine_disabled', version: '1' }]);
    const [changed, registered] = await Promise.allSettled([
      changeRow(fake, 'hosts', 7, { engines: 'claude' }),
      service.register({ fqdn, engines: ['codex', 'claude'] }),
    ]);
    expect(changed.status).toBe('fulfilled');
    expect(registered).toMatchObject({ status: 'rejected', reason: { code: 'engine_disabled' } });
    expect(fake.tables.get(hosts)?.[0]).toMatchObject({ engines: 'claude', apiKeyHash: oldHash });
  });

  it('rejects an unavailable default before writing credentials and removes disabled engines from mixed defaults', async () => {
    const blocked = harness();
    blocked.fake.tables.set(versions, [{ name: 'codex_engine_disabled', version: '1' }]);
    await expect(blocked.service.register({ fqdn })).rejects.toMatchObject({ code: 'engine_disabled', status: 409 });
    expect(blocked.fake.tables.get(hosts)).toEqual([]);
    const mixed = harness([], 'codex,claude');
    mixed.fake.tables.set(versions, [{ name: 'codex_engine_disabled', version: '1' }]);
    expect((await mixed.service.register({ fqdn })).host.engines).toBe('claude');
  });

  it('preserves a suspended assignment when omitted and replaces it on an explicit engine change', async () => {
    const { service, fake } = harness([existingHost()]);
    fake.tables.set(versions, [{ name: 'codex_engine_disabled', version: '1' }]);
    expect((await service.register({ fqdn })).host.engines).toBe('codex,claude');
    expect((await service.register({ fqdn, engines: ['claude'] })).host.engines).toBe('claude');
    expect(fake.tables.get(hosts)?.[0]?.engines).toBe('claude');
  });

  it.each([false, true])('opens the requested initial or rotated insecure window (rotation: %s)', async rotation => {
    const { service } = harness(rotation ? [existingHost()] : []);
    const before = Date.now();
    const { host } = await service.register({ fqdn, secure: false, duration_minutes: 45 });
    const deadline = new Date(host.insecureEnabledUntil!).getTime();
    expect(host.secure).toBe(0);
    expect(deadline).toBeGreaterThanOrEqual(before + 45 * 60_000);
    expect(deadline).toBeLessThanOrEqual(Date.now() + 45 * 60_000);
    expect((await service.findById(host.id))!.insecureEnabledUntil!.getTime()).toBe(deadline);
  });

  it('keeps the default secure host outside the insecure window', async () => {
    const { service } = harness();
    const { host } = await service.register({ fqdn });
    expect(host.secure).toBe(1);
    expect(host.insecureEnabledUntil ?? null).toBeNull();
  });
});

describe('D-3: Add host refuses a known name, Renew key changes only the key', () => {
  const kept = { vip: 1, curlInsecure: 1, expiresAt: '2099-01-01T00:00:00.000Z', reverseDnsMode: 1 };

  it.each([fqdn, fqdn.toUpperCase(), `${fqdn}.`, ` ${fqdn} `])('create_only refuses %j without touching the host', async (name) => {
    const { fake, service } = harness([{ ...existingHost(), ...kept }]);
    await expect(service.register({ fqdn: name, secure: true, vip: false }, { createOnly: true }))
      .rejects.toMatchObject({ status: 409, code: 'host_fqdn_conflict', extra: { host_id: 7, fqdn } });
    expect(fake.tables.get(hosts)).toHaveLength(1);
    expect(fake.tables.get(hosts)?.[0]).toMatchObject({ apiKeyHash: oldHash, ...kept });
    expect(fake.tables.get(adminEvents) ?? []).toEqual([]);
  });

  it('create_only still registers a new name', async () => {
    const { fake, service } = harness([existingHost()]);
    const { host } = await service.register({ fqdn: 'other.example.test' }, { createOnly: true });
    expect(host.fqdn).toBe('other.example.test');
    expect(fake.tables.get(hosts)).toHaveLength(2);
  });

  it.each([
    ['advisor.internal', 'advisor', {}],
    ['Advisor.Internal.', 'advisor', {}],
    ['external.internal', 'external', { engines: ['codex'] }],
  ] as const)('never re-keys the server-owned host %s by name', async (name, role, extra) => {
    const owned = { ...existingHost('codex'), fqdn: role === 'advisor' ? 'advisor.internal' : 'external.internal', internalRole: role };
    const { fake, service } = harness([owned]);
    const publish = vi.spyOn(wsPublisher, 'publish');
    const refusal = await service.register({ fqdn: name, ...extra }).then(() => null, (error: unknown) => error);
    expect(refusal).toMatchObject({ code: 'host_fqdn_conflict' });
    // The hidden host's id stays hidden.
    expect(JSON.stringify(refusal)).not.toContain('host_id');
    expect(fake.tables.get(hosts)).toEqual([owned]);
    expect(publish).not.toHaveBeenCalled();
  });

  it('renews the key and keeps trust, VIP, TLS, expiry and engines, even when the old key cannot be read', async () => {
    const { fake, service, keyring } = harness([{ ...existingHost(), ...kept, apiKeyEnc: 'sbox:v1:not-decryptable' }]);
    const { host, apiKeyPlain, installer } = await service.rotateKey(7, fqdn);
    const stored = fake.tables.get(hosts)?.[0];
    expect(stored).toMatchObject({ id: 7, apiKeyHash: sha256Hex(apiKeyPlain), secure: 1, engines: 'codex,claude', ...kept });
    expect(decrypt(String(stored!.apiKeyEnc), keyring)).toBe(apiKeyPlain);
    expect(host.id).toBe(7);
    expect(installer.command).toContain('/install/');
    expect(fake.tables.get(adminEvents)).toContainEqual(expect.objectContaining({ type: 'host.key_rotated', hostId: 7 }));
  });

  it('keeps an untrusted host untrusted, opens its provisioning window and keeps its own window length', async () => {
    const { fake, service } = harness([{ ...existingHost(), secure: 0, insecureWindowMinutes: 45, insecureEnabledUntil: null }]);
    const before = Date.now();
    const { host } = await service.rotateKey(7, fqdn);
    const stored = fake.tables.get(hosts)?.[0];
    expect(stored).toMatchObject({ secure: 0, insecureWindowMinutes: 45 });
    const until = new Date(host.insecureEnabledUntil!).getTime();
    expect(until).toBeGreaterThanOrEqual(before + 30 * 60_000);
    expect(until).toBeLessThanOrEqual(Date.now() + 30 * 60_000);
  });

  it('refuses a name that is not exactly the host, and an unknown host', async () => {
    const { fake, service } = harness([existingHost()]);
    await expect(service.rotateKey(7, fqdn.toUpperCase())).rejects.toMatchObject({ status: 422, code: 'host_fqdn_mismatch' });
    await expect(service.rotateKey(8, fqdn)).rejects.toMatchObject({ status: 404 });
    expect(fake.tables.get(hosts)?.[0]).toMatchObject({ apiKeyHash: oldHash });
  });
});
