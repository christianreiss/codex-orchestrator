/**
 * A wrapper that outlives an outage must not be turned into a dead lifecycle
 * right after the API starts, and a lifecycle that was ended as abandoned must
 * say how its agent gets the same address back.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { agentBusAddresses, agentFreshStartGrants, agentSessions, hosts } from '../../../src/db/schema.js';
import type { Env } from '../../../src/env.js';
import { AgentCoordination } from '../../../src/services/agent-coordination/index.js';
import { AgentMessagingService } from '../../../src/services/agent-messaging.js';
import {
  createIsolatedTestDb,
  isolatedDbSetupTimeoutMs,
  isolatedDbTeardownTimeoutMs,
  readDbConfig,
} from '../../helpers/test-db.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';
import { sqlOwner, type SqlOwner } from '../../helpers/test-owner.js';

let handle: Awaited<ReturnType<typeof createIsolatedTestDb>>;
const TTL_MS = 900_000, HOUR_MS = 3600_000;

describe.skipIf(!readDbConfig())('abandoned bridge recovery', { timeout: 120_000 }, () => {
  let host: typeof hosts.$inferSelect;
  let owner: SqlOwner;
  let messaging: AgentMessagingService;
  let coordination: AgentCoordination;
  const username = `abandoned-${randomUUID()}`;

  beforeAll(async () => {
    // Reconciliation covers the entire database, including other hosts.
    handle = await createIsolatedTestDb('recovery');
    const db = handle!.db, now = new Date().toISOString();
    const fqdn = `abandoned-${randomUUID()}.test`;
    await db.insert(hosts).values({ fqdn, apiKey: 'f'.repeat(64), engines: 'codex', status: 'active', secure: 1, createdAt: now, updatedAt: now });
    host = (await db.select().from(hosts).where(eq(hosts.fqdn, fqdn)))[0]!;
    await db.execute(sql`INSERT INTO versions (name,version,updated_at) VALUES ('agent_messaging_enabled','1',${now}) ON DUPLICATE KEY UPDATE version=VALUES(version)`);
  }, isolatedDbSetupTimeoutMs);
  beforeEach(async () => {
    const env = { ...loadTestEnv(), AGENT_PORTAL_BRIDGE_TTL_SECONDS: TTL_MS / 1000, AGENT_PORTAL_RETENTION_HOURS: 24 } as Env;
    owner = await sqlOwner(handle!.db);
    messaging = new AgentMessagingService(owner.db, env, testKeyring());
    coordination = new AgentCoordination(owner.db, env, testKeyring(), messaging);
  });
  afterEach(async () => {
    owner.close();
    const db = handle!.db;
    await db.execute(sql`DELETE FROM agent_events WHERE session_id IN (SELECT id FROM agent_sessions WHERE host_id=${host.id})`);
    await db.execute(sql`UPDATE agent_name_pool SET current_session_id=NULL WHERE current_session_id IN (SELECT id FROM agent_sessions WHERE host_id=${host.id})`);
    await db.execute(sql`DELETE FROM agent_name_leases WHERE address_id IN (SELECT id FROM agent_bus_addresses WHERE host_id=${host.id})`);
    await db.execute(sql`DELETE FROM agent_sessions WHERE host_id=${host.id}`);
    await db.execute(sql`DELETE FROM agent_bus_addresses WHERE host_id=${host.id}`);
  });
  afterAll(async () => { await handle?.close(); }, isolatedDbTeardownTimeoutMs);

  async function register(native: string, sessionId = randomUUID(), token = randomBytes(32).toString('base64url'), options: { resumed?: boolean; suspend?: boolean } = {}) {
    const out = await messaging.registerSession(host, {
      sessionId, bridgeToken: token, engine: 'codex', username, cwd: '/tmp/abandoned-recovery',
      invocationKind: 'interactive', upstreamSessionId: native, resumed: options.resumed ?? false,
      ...(options.suspend ? { adapterCapabilities: { suspend_recovery_version: 1 } } : {}),
    });
    return { sessionId, token, address: out.address as { id: string; address: string; binding_generation: number } };
  }
  const connect = (a: Awaited<ReturnType<typeof register>>) => owner.presence.attach({
    connectionId: randomUUID(), hostId: host.id, username,
    scope: { topic: 'session', session_id: a.sessionId, binding_generation: a.address.binding_generation, native_instance_id: randomUUID() },
  });
  const stored = async (id: string) => (await handle!.db.select().from(agentSessions).where(eq(agentSessions.id, id)))[0]!;

  it('holds the sweep for the abandon grace after a restart, so a reconnecting wrapper keeps its lifecycle', async () => {
    const a = await register(randomUUID());
    // Last seen long ago, and the server has only just started.
    await handle!.db.update(agentSessions).set({ heartbeatAt: new Date(Date.now() - 8 * HOUR_MS).toISOString() }).where(eq(agentSessions.id, a.sessionId));
    await owner.sync();
    await coordination.reconcileOwned();
    expect((await stored(a.sessionId)).endedAt).toBeNull();
    await expect(messaging.self(a.sessionId, a.token)).resolves.toMatchObject({ address: a.address.address, session_id: a.sessionId });

    // Connected again: no amount of time abandons it.
    const live = connect(a);
    await coordination.reconcileOwned(Date.now() + 48 * HOUR_MS);
    expect((await stored(a.sessionId)).endedAt).toBeNull();
    live.detach();
    await coordination.reconcileOwned(Date.now() + TTL_MS + 60_000);
    expect(await stored(a.sessionId)).toMatchObject({ status: 'failed', endedAt: expect.any(String) });
  });

  it('names the recovery route of an abandoned lifecycle and gives it back to its own process', async () => {
    const native = randomUUID();
    const a = await register(native);
    await coordination.reconcileOwned(Date.now() + TTL_MS + 60_000);

    const refusal = { code: 'agent_session_finished', extra: { ended_reason: 'abandoned', recovery: 'reregister' }, message: expect.stringMatching(/abandoned.*own process re-registers/s) };
    await expect(messaging.self(a.sessionId, a.token)).rejects.toMatchObject(refusal);
    await expect(messaging.heartbeatSession(a.sessionId, a.token, {})).rejects.toMatchObject(refusal);
    // Another credential never revives it.
    await expect(register(native, a.sessionId)).rejects.toMatchObject({ status: 409 });
    expect((await stored(a.sessionId)).endedAt).not.toBeNull();

    const again = await register(native, a.sessionId, a.token);
    expect(again.address.id).toBe(a.address.id);
    expect(await stored(a.sessionId)).toMatchObject({ status: 'active', endedAt: null });
    await expect(messaging.self(a.sessionId, a.token)).resolves.toMatchObject({ address: a.address.address, session_id: a.sessionId });
  });

  it('rebinds the address to an exact native resume, and the abandoned lifecycle stays ended', async () => {
    const native = randomUUID();
    const a = await register(native);
    await coordination.reconcileOwned(Date.now() + TTL_MS + 60_000);

    const b = await register(native, undefined, undefined, { resumed: true });
    expect(b.address.id).toBe(a.address.id);
    expect(b.address.binding_generation).toBeGreaterThan(a.address.binding_generation);
    const [address] = await handle!.db.select().from(agentBusAddresses).where(eq(agentBusAddresses.id, a.address.id));
    expect(address).toMatchObject({ currentSessionId: b.sessionId, continuity: 'native', lastUpstreamSessionId: native });
    expect(await handle!.db.select().from(agentFreshStartGrants).where(eq(agentFreshStartGrants.targetAddressId, a.address.id))).toHaveLength(0);
    await expect(messaging.self(b.sessionId, b.token)).resolves.toMatchObject({ address: a.address.address, session_id: b.sessionId });

    connect(b);
    await expect(register(native, a.sessionId, a.token)).rejects.toMatchObject({ status: 409 });
    expect((await stored(a.sessionId)).endedAt).not.toBeNull();
    await expect(messaging.self(b.sessionId, b.token)).resolves.toMatchObject({ session_id: b.sessionId });
  });

  it('keeps advertised interactive suspend recovery nonterminal for one day', async () => {
    const a = await register(randomUUID(), undefined, undefined, { suspend: true });
    await coordination.reconcileOwned(Date.now() + 23 * HOUR_MS);
    expect((await stored(a.sessionId)).endedAt).toBeNull();
    await expect(messaging.self(a.sessionId, a.token)).resolves.toMatchObject({ session_id: a.sessionId });
    await coordination.reconcileOwned(Date.now() + 25 * HOUR_MS);
    expect(await stored(a.sessionId)).toMatchObject({ status: 'failed', endedAt: expect.any(String) });
  });

  it('keeps the plain wording for a lifecycle its wrapper finished, and never revives it', async () => {
    const native = randomUUID(), a = await register(native);
    await messaging.finishSession(a.sessionId, a.token, 'completed');
    const refusal = { code: 'agent_session_finished', extra: { ended_reason: 'finished', recovery: 'resume_native_conversation' }, message: expect.stringMatching(/^Agent session is finished\. /) };
    await expect(messaging.self(a.sessionId, a.token)).rejects.toMatchObject(refusal);
    await expect(register(native, a.sessionId, a.token)).rejects.toMatchObject({ code: 'agent_session_finished' });
  });
});
