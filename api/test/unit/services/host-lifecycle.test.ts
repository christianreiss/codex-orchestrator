import { describe, it, expect, vi } from 'vitest';
import Fastify from 'fastify';
import { hosts, hostAuthStates, hostAuthDigests, hostUsers, installTokens, authPayloads, logs, versions, type Host } from '../../../src/db/schema.js';
import { previewInactivityWindow, pruneHosts, recordHostContact } from '../../../src/services/host-lifecycle.js';
import { makeAuthHostPlugin } from '../../../src/http/plugins/auth-host.js';
import { createDbFake, asDatabase } from '../../helpers/db-fake.js';
import { changeRow, removeRow, storedRow } from '../../helpers/owner-rows.js';
import { requireOwnerRuntime } from '../../../src/control-plane/state/runtime.js';
import { loadTestEnv } from '../../helpers/test-keyring.js';
import { hashApiKey } from '../../../src/util/api-key-helpers.js';
import type { SettingsService } from '../../../src/services/settings.js';
const now = new Date('2026-10-11T16:00:00Z');
const settings = { getInt: async () => 0 } as unknown as SettingsService;
function row(patch: Partial<Host> = {}): Host {
  return storedRow(hosts, { id: 1, fqdn: 'lifecycle.test', apiKey: `lifecycle-key-${patch.id ?? 1}`, status: 'active', engines: 'codex', apiCalls: 0,
    createdAt: '2026-10-11T15:00:00Z', updatedAt: '2026-10-11T15:00:00Z', ...patch });
}
function setup(rows: Host[]) {
  const db = createDbFake(); db.tables.set(hosts, rows as any); return db;
}
describe('host lifecycle', () => {
  it.each([
    ['provisioned', 1, 6 * 3_600_000],
    ['not yet provisioned', 0, 5 * 60_000],
  ])('writes the contact of a permanent %s host once per interval and judges every contact on the current row', async (_name, apiCalls, interval) => {
    const live = row({ apiCalls });
    const db = setup([live]);
    await recordHostContact(asDatabase(db), live, now);
    for (let i = 1; i < 30; i++) {
      const at = new Date(now.getTime() + (i * interval) / 30);
      expect((await recordHostContact(asDatabase(db), live, at)).lastContactAt).toBe(at.toISOString());
    }
    expect(db.updates.filter(update => update.table === hosts)).toHaveLength(1);
    expect(db.tables.get(hosts)![0]!.lastContactAt).toBe(now.toISOString());
    const later = new Date(now.getTime() + interval);
    await recordHostContact(asDatabase(db), live, later);
    expect(db.tables.get(hosts)![0]!.lastContactAt).toBe(later.toISOString());
    await changeRow(db, 'hosts', 1, { status: 'disabled' });
    await expect(recordHostContact(asDatabase(db), live, later)).rejects.toMatchObject({ code: 'host_disabled' });
    await changeRow(db, 'hosts', 1, { status: 'active', apiKeyHash: 'rotated' });
    await expect(recordHostContact(asDatabase(db), live, later)).rejects.toMatchObject({ code: 'invalid_api_key' });
    await removeRow(db, 'hosts', 1);
    await expect(recordHostContact(asDatabase(db), live, later)).rejects.toMatchObject({ code: 'invalid_api_key' });
  });
  it('judges a contact that waits behind a key rotation on the rotated key', async () => {
    const live = row({ apiCalls: 1 });
    const db = setup([live]);
    const [, contact] = await Promise.allSettled([
      changeRow(db, 'hosts', 1, { apiKeyHash: 'rotated' }),
      recordHostContact(asDatabase(db), live, now),
    ]);
    expect(contact).toMatchObject({ status: 'rejected', reason: { code: 'invalid_api_key' } });
    expect(db.tables.get(hosts)![0]!.lastContactAt ?? null).toBeNull();
  });
  it('prunes abandoned provisioning and expired hosts even when inactivity pruning is off', async () => {
    const db = setup([row(), row({ id: 2, apiCalls: 5, expiresAt: '2026-10-11T15:59:59Z' }), row({ id: 3, createdAt: '2026-10-11T15:31:00Z' })]);
    const at = now.toISOString();
    const each = (table: typeof installTokens | typeof hostUsers | typeof hostAuthStates | typeof hostAuthDigests, values: object) =>
      db.tables.set(table, [1, 2, 3].map(hostId => storedRow(table as typeof hostUsers, { id: hostId, hostId, token: `token-${hostId}`, createdAt: at, ...values } as never)));
    each(installTokens, { fqdn: 'lifecycle.test', apiKey: '', baseUrl: 'https://fleet.test', expiresAt: at });
    each(hostUsers, { username: 'worker', firstSeen: at, lastSeen: at });
    each(hostAuthStates, { engine: 'codex', payloadId: 1, seenDigest: 'digest', seenAt: at });
    each(hostAuthDigests, { engine: 'codex', digest: 'digest', lastSeen: at });
    db.tables.set(authPayloads, [storedRow(authPayloads, { id: 1, sourceHostId: 1, accountId: 7, lastRefresh: at, sha256: 'digest', createdAt: at })]);
    expect(await pruneHosts(asDatabase(db), settings, now)).toBe(2);
    expect(db.tables.get(hosts)?.map(h => h.id)).toEqual([3]);
    for (const table of [installTokens, hostUsers, hostAuthStates, hostAuthDigests]) expect(db.tables.get(table)!.map(child => child.hostId)).toEqual([3]);
    expect(db.tables.get(authPayloads)).toMatchObject([{ id: 1, accountId: 7 }]);
    expect(requireOwnerRuntime(db).state.snapshot().hosts.all().map(h => h.id)).toEqual([3]);
    expect(db.tables.get(logs)?.filter(log => log.action === 'host.pruned').map(log => JSON.parse(log.details as string).reason)).toEqual(['never_provisioned', 'expired']);
  });
  it.each(['codex', 'claude', 'grok', 'kimi'])('retains %s provisioning metadata and pooled-account contacts', async engine => {
    const version = engine === 'codex' ? 'wrapperVersion' : `${engine}WrapperVersion`;
    const db = setup([row({ engines: engine, [version]: '0.9.45' }), row({ id: 2, engines: engine, apiCalls: 1 })]);
    expect(await pruneHosts(asDatabase(db), settings, now)).toBe(0);
  });
  it.each(['codex', 'claude', 'grok', 'kimi'])('renews %s temporary contact for two hours and refuses resurrection', async engine => {
    const live = row({ engines: engine, expiresAt: '2026-10-11T16:01:00Z' });
    const db = setup([live]);
    const touched = await recordHostContact(asDatabase(db), live, now);
    expect(touched).toMatchObject({ updatedAt: now.toISOString(), expiresAt: '2026-10-11T18:00:00Z' });
    expect(await pruneHosts(asDatabase(db), settings, now)).toBe(0);
    await expect(recordHostContact(asDatabase(db), live, new Date('2026-10-11T18:00:00Z'))).rejects.toMatchObject({ code: 'host_expired' });
  });
  it('rechecks a stale candidate when a contact wins the race', async () => {
    const live = row(), db = setup([live]);
    const owner = requireOwnerRuntime(db), execute = owner.execute.bind(owner);
    vi.spyOn(owner, 'execute').mockImplementationOnce(async command => {
      await recordHostContact(asDatabase(db), live, now);
      return execute(command);
    });
    expect(await pruneHosts(asDatabase(db), settings, now)).toBe(0);
    expect(db.tables.get(hosts)).toMatchObject([{ id: 1, lastContactAt: now.toISOString() }]);
  });
  it('administrative edits and provider refreshes cannot postpone inactivity pruning', async () => {
    const db = setup([row({ apiCalls: 5, createdAt: '2026-08-01T00:00:00Z', lastContactAt: '2026-08-01T00:00:00Z', updatedAt: now.toISOString(), lastRefresh: now.toISOString() })]);
    expect(await pruneHosts(db as never, { getInt: async () => 30 } as unknown as SettingsService, now)).toBe(1);
  });
  it('previews what a shorter inactivity window removes at once, removes nothing, and matches the prune run (D-5)', async () => {
    const seen = (days: number) => new Date(now.getTime() - days * 86_400_000).toISOString();
    const old = { apiCalls: 5, createdAt: '2026-06-01T00:00:00Z' };
    const db = setup([
      row({ id: 1, fqdn: 'b-ten-days.test', ...old, lastContactAt: seen(10) }),
      row({ id: 2, fqdn: 'a-twenty-days.test', ...old, lastContactAt: seen(20) }),
      row({ id: 3, fqdn: 'already-due.test', ...old, lastContactAt: seen(40) }),
      row({ id: 4, fqdn: 'recent.test', ...old, lastContactAt: seen(1) }),
    ]);
    // The prune run rechecks against the stored window; store the shorter one it will run with.
    db.tables.set(versions, [{ name: 'inactivity_window_days', version: '7', updatedAt: now.toISOString() }] as never);
    const saved = { getInt: async () => 30 } as unknown as SettingsService;
    const preview = await previewInactivityWindow(asDatabase(db), 7, saved, now);
    expect(preview).toMatchObject({ inactivity_window_days: 7, current_days: 30, would_remove: 2 });
    expect(preview.hosts.map(h => h.fqdn)).toEqual(['a-twenty-days.test', 'b-ten-days.test']);
    // Turning inactivity pruning on (0 -> 7) counts the same way; turning it off removes nothing.
    expect((await previewInactivityWindow(asDatabase(db), 7, settings, now)).would_remove).toBe(3);
    expect((await previewInactivityWindow(asDatabase(db), 0, saved, now)).would_remove).toBe(0);
    expect(db.tables.get(hosts)).toHaveLength(4);
    expect(await pruneHosts(asDatabase(db), { getInt: async () => 7 } as unknown as SettingsService, now)).toBe(3);
    expect(db.tables.get(hosts)?.map(h => h.id)).toEqual([4]);
  });
  it('rejects expired credentials immediately while leaving cleanup to the retention sweep', async () => {
    const db = setup([row({ secure: 1, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), apiCalls: 1, apiKeyHash: hashApiKey('good'), expiresAt: new Date(Date.now()+60_000).toISOString() }), row({ id: 2, apiKeyHash: hashApiKey('expired'), expiresAt: '2020-01-01T00:00:00Z' }), row({ id: 3 })]);
    const app = Fastify(); await app.register(makeAuthHostPlugin(asDatabase(db), loadTestEnv()));
    app.get('/probe', { preHandler: app.requireHost }, async () => ({ ok: true }));
    try {
      const response = await app.inject({ url: '/probe', headers: { 'x-api-key': 'good' } });
      expect(response.statusCode).toBe(200);
      expect(db.tables.get(hosts)?.map(h => h.id)).toEqual([1, 2, 3]);
      const expiry = Date.parse(db.tables.get(hosts)![0]!.expiresAt as string);
      expect(expiry - Date.now()).toBeGreaterThan(7190_000);
      expect((await app.inject({ url: '/probe', headers: { 'x-api-key': 'expired' } })).statusCode).toBe(401);
      await pruneHosts(db as never, settings);
      expect(db.tables.get(hosts)?.map(h => h.id)).toEqual([1]);
    } finally { await app.close(); }
  });
});
