import { randomBytes, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { hosts, agentBusAddresses, agentBusMessages, agentQuotaStops, agentSchedules, agentSessions, agentWatchdogs, hostDaemonSessions, sessionHousekeepingReservations, versions } from '../../../src/db/schema.js';
import { registerHousekeepingRoutes } from '../../../src/routes/session-housekeeping.js';
import { reserveHousekeeping, releaseHousekeeping, validateHousekeeping, storeHousekeepingReport } from '../../../src/services/session-housekeeping.js';
import { AgentMessagingService } from '../../../src/services/agent-messaging.js';
import type { Host } from '../../../src/db/schema.js';
import type { Engine } from '../../../src/util/engine.js';
import type { RouteContext } from '../../../src/routes/index.js';
import { buildRouteApp } from '../../helpers/build-route-app.js';
import { createDbFake } from '../../helpers/db-fake.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';
import { storedRow } from '../../helpers/owner-rows.js';

async function build() {
  const app = await buildRouteApp();
  const db = createDbFake();
  db.tables.set(hosts, [{ id: 32 }]);
  await registerHousekeepingRoutes(app, { db, env: {}, keyring: {} } as unknown as RouteContext);
  return { app, db };
}
const rule = { enabled: true, retention_days: 30, min_age_days: 7, max_bytes: 5 * 1024 ** 3 };
describe('session housekeeping', () => {
  it('defaults equally across all engines and resolves/reset host overrides', async () => {
    const { app, db } = await build();
    const fleet = (await app.inject({ method: 'GET', url: '/admin/session-housekeeping' })).json();
    for (const engine of ['codex', 'claude', 'grok', 'kimi']) expect(fleet[engine]).toMatchObject({ ...rule, source: 'fleet' });
    const set = await app.inject({ method: 'POST', url: '/admin/hosts/32/session-housekeeping/grok', payload: { ...rule, retention_days: 60 } });
    expect(set.statusCode).toBe(200);
    expect(set.json()).toMatchObject({ retention_days: 60, source: 'host' });
    const reset = await app.inject({ method: 'POST', url: '/admin/hosts/32/session-housekeeping/grok', payload: { inherit: true } });
    expect(reset.statusCode).toBe(200);
    expect(reset.json()).toMatchObject({ retention_days: 30, source: 'fleet' });
    expect(db.tables.get(versions)?.some(row => row.name === 'session_housekeeping_grok_host_32')).toBe(true);
    await app.close();
  });
  it('validates engine, duration relationships, budget and host existence', async () => {
    const { app } = await build();
    for (const payload of [{}, { ...rule, min_age_days: 31 }, { ...rule, max_bytes: 0 }, { ...rule, enabled: 'yes' }, { ...rule, retention_days: 1.5 }]) {
      expect((await app.inject({ method: 'POST', url: '/admin/session-housekeeping/codex', payload })).statusCode).toBe(422);
    }
    expect((await app.inject({ method: 'POST', url: '/admin/session-housekeeping/bad', payload: rule })).statusCode).toBe(422);
    expect((await app.inject({ method: 'GET', url: '/admin/hosts/999/session-housekeeping' })).statusCode).toBe(404);
    await app.close();
  });
  it('fences registrations, preserves all resumable bindings, and recovers only the same journal token', async () => {
    const { app, db } = await build();
    const host = storedRow(hosts, { id: 32, fqdn: 'one.example', apiKey: 'housekeeping-host-key', engines: 'codex,claude' }) as unknown as Host;
    db.tables.set(hosts, [host]);
    db.tables.set(versions, [{ name: 'agent_messaging_enabled', version: '1', updatedAt: '2026-11-01T00:00:00Z' }]);
    db.tables.set(agentBusAddresses, [{ id:'address-codex', hostId: 32, engine: 'codex', lastUpstreamSessionId: 'paused-wake' }, { id:'address-grok', hostId: 32, engine: 'grok', lastUpstreamSessionId: 'other-engine' }]);
    db.tables.set(agentSessions, [{ id: 'session-live', hostId: 32, engine: 'codex', upstreamSessionId: 'live', endedAt: null }]);
    db.tables.set(agentWatchdogs, [{ id: 'watchdog-recovery', targetAddressId: 'address-codex', nativeSessionId: 'earlier-recovery', status: 'recovering' }]);
    // A paused wake still resumes the address's last session when it is resumed.
    db.tables.set(agentSchedules, [{ id: 'schedule-paused', targetAddressId: 'address-codex', enabled: 0, deletedAt: null }]);
    const token = '11111111-1111-4111-8111-111111111111';
    const database = db as unknown as RouteContext['db'];
    const messaging = new AgentMessagingService(database, loadTestEnv(), testKeyring());
    const register = (engine: Engine) => messaging.registerSession(host, {
      sessionId: randomUUID(), bridgeToken: randomBytes(32).toString('base64url'), engine, username: 'root', cwd: '/srv/a',
      invocationKind: 'interactive', upstreamSessionId: randomUUID(),
    });
    const result = await reserveHousekeeping(database, 32, 'codex', token);
    expect(result.protected_ids).toEqual(['paused-wake', 'live','earlier-recovery']);
    expect(db.tables.get(sessionHousekeepingReservations)).toHaveLength(1);
    await expect(register('codex')).rejects.toMatchObject({ code: 'session_housekeeping_busy' });
    // Another engine keeps its own files, so it may start.
    await expect(register('claude')).resolves.toMatchObject({ enabled: true });
    await expect(reserveHousekeeping(database, 32, 'codex', 'other-token')).rejects.toMatchObject({ code: 'session_housekeeping_busy' });
    await reserveHousekeeping(database, 32, 'codex', token);
    await releaseHousekeeping(database, 32, 'codex', 'other-token');
    expect(db.tables.get(sessionHousekeepingReservations)).toHaveLength(1);
    await releaseHousekeeping(database, 32, 'codex', token);
    await expect(register('codex')).resolves.toMatchObject({ enabled: true });
    await app.close();
  });
  it('keeps an address\'s last session only while work can still resume it or the address was seen within retention_days', async () => {
    const { app, db } = await build();
    db.tables.set(hosts, [storedRow(hosts, { id: 32, fqdn: 'one.example', apiKey: 'housekeeping-host-key', engines: 'claude' })]);
    const day = 86_400_000, ago = (days: number) => new Date(Date.now() - days * day).toISOString();
    const address = (id: string, lastSeenAt: string, extra: Record<string, unknown> = {}) =>
      ({ id, hostId: 32, engine: 'claude', lastUpstreamSessionId: `${id}-native`, lastSeenAt, archivedAt: null, ...extra });
    db.tables.set(agentBusAddresses, [
      address('recent', ago(29)),
      address('idle', ago(31)),
      address('archived', ago(1), { archivedAt: ago(1) }),
      address('woken', ago(400)),
      address('paused', ago(400)),
      address('standing', ago(400)),
      address('helper', ago(400)),
      address('messaged', ago(400)),
      address('stopped', ago(400)),
      address('ambiguous', ago(400)),
      address('unknown-result', ago(400)),
      address('other-engine', ago(1), { engine: 'codex' }),
    ]);
    db.tables.set(agentSchedules, [
      { id: 'wake', targetAddressId: 'woken', enabled: 1, deletedAt: null },
      { id: 'gone', targetAddressId: 'idle', enabled: 1, deletedAt: ago(40) },
      // Paused, not deleted: resuming it resumes the address's last session.
      { id: 'paused-wake', targetAddressId: 'paused', enabled: 0, deletedAt: null },
    ]);
    // A standing agent is woken by its next delivery from any resting state; a
    // closed ordinary helper needs an operator, which is not a hold.
    db.tables.set(hostDaemonSessions, [
      { id: 'daemon-standing', hostId: 32, addressId: 'standing', standingName: 'keeper', status: 'closed', lastActivityAt: ago(400) },
      { id: 'daemon-helper', hostId: 32, addressId: 'helper', standingName: null, status: 'closed', lastActivityAt: ago(400) },
    ]);
    db.tables.set(agentBusMessages, [
      { id: 'queued', status: 'queued', taskResultStatus: null, senderAddressId: 'peer', targetAddressId: 'messaged', conversationId: null },
      { id: 'done', status: 'completed', taskResultStatus: 'succeeded', senderAddressId: 'peer', targetAddressId: 'idle', conversationId: null },
      // Settled but unresolved: a redrive or fresh-start grant resumes the address's last session.
      { id: 'unclear', status: 'ambiguous', taskResultStatus: null, senderAddressId: 'peer', targetAddressId: 'ambiguous', conversationId: null },
      { id: 'unsure', status: 'completed', taskResultStatus: 'unknown', senderAddressId: 'peer', targetAddressId: 'unknown-result', conversationId: null },
    ]);
    db.tables.set(agentQuotaStops, [
      { id: 'stop-open', state: 'open', addressId: 'stopped', hostId: 32, engine: 'claude', nativeSessionId: 'quota-stopped-native', stoppedAt: ago(1) },
      { id: 'stop-done', state: 'resumed', addressId: 'stopped', hostId: 32, engine: 'claude', nativeSessionId: 'quota-resumed-native', stoppedAt: ago(1) },
    ]);
    const token = '22222222-2222-4222-8222-222222222222';
    const result = await reserveHousekeeping(db as unknown as RouteContext['db'], 32, 'claude', token);
    expect([...result.protected_ids].sort()).toEqual(['ambiguous-native', 'messaged-native', 'paused-native', 'quota-stopped-native', 'recent-native', 'standing-native', 'unknown-result-native', 'woken-native']);
    // The window follows the host's effective policy.
    await app.inject({ method: 'POST', url: '/admin/hosts/32/session-housekeeping/claude', payload: { ...rule, retention_days: 60 } });
    const wider = await reserveHousekeeping(db as unknown as RouteContext['db'], 32, 'claude', token);
    expect([...wider.protected_ids].sort()).toEqual(['ambiguous-native', 'idle-native', 'messaged-native', 'paused-native', 'quota-stopped-native', 'recent-native', 'standing-native', 'unknown-result-native', 'woken-native']);
    await app.close();
  });
  it('keeps one report per engine and lists hosts without a completed run for a week', async () => {
    const { app, db } = await build();
    db.tables.set(hosts, [{ id: 32, fqdn: 'one.example', engines: 'codex,claude' }, { id: 33, fqdn: 'two.example', engines: 'claude' }]);
    const database = db as unknown as RouteContext['db'];
    const since = new Date(Date.now() - 8 * 86_400_000).toISOString();
    await storeHousekeepingReport(database, 32, 'codex', { outcome: 'skipped', reason: 'native_process_active', skipped_since: since, detail: 'pid 4 codex', deleted: -1 });
    await storeHousekeepingReport(database, 32, 'claude', { outcome: 'completed', reason: 'budget exceeded by young sessions', deleted: 4, freed_bytes: 10 });
    await storeHousekeepingReport(database, 33, 'claude', { outcome: 'skipped', reason: 'policy_changed', skipped_since: new Date(Date.now() - 86_400_000).toISOString() });
    // Not assigned to this host any more.
    await storeHousekeepingReport(database, 33, 'grok', { outcome: 'skipped', reason: 'native_process_active', skipped_since: since });

    const runs = (await app.inject({ method: 'GET', url: '/admin/hosts/32/session-housekeeping' })).json().last_runs;
    expect(runs.codex).toEqual({ engine: 'codex', observed_at: expect.any(String), outcome: 'skipped', reason: 'native_process_active', skipped_since: since });
    expect(runs.claude).toEqual({ engine: 'claude', observed_at: expect.any(String), outcome: 'completed', deleted: 4, freed_bytes: 10 });
    expect(runs.grok).toBeNull();

    const stalled = async () => (await app.inject({ method: 'GET', url: '/admin/session-housekeeping' })).json().stalled;
    expect(await stalled()).toEqual([{ host_id: 32, fqdn: 'one.example', engine: 'codex', reason: 'native_process_active', skipped_since: since, observed_at: expect.any(String) }]);
    await app.inject({ method: 'POST', url: '/admin/hosts/32/session-housekeeping/codex', payload: { ...rule, enabled: false } });
    expect(await stalled()).toEqual([]);
    await app.close();
  });
  it('accepts boundary values without coercing invalid policies', () => {
    expect(validateHousekeeping({ ...rule, max_bytes: 1024 ** 2, retention_days: 1, min_age_days: 1 })).toMatchObject({ min_age_days: 1 });
    expect(() => validateHousekeeping(null)).toThrow();
  });
});
