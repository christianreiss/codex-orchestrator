import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { registerHostDaemonRoutes } from '../../../src/routes/host-daemon.js';
import { InsecureWindowAdminService } from '../../../src/services/insecure-window-admin.js';
import { makeAdminEventsWriter } from '../../../src/services/admin-events-writer.js';
import { hosts, logs, versions } from '../../../src/db/schema.js';
import type { RouteContext } from '../../../src/routes/index.js';
import { createDbFake } from '../../helpers/db-fake.js';
import { addRow, bridgeSession, changeRow, storedRow } from '../../helpers/owner-rows.js';
import { requireOwnerRuntime } from '../../../src/control-plane/state/runtime.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';

/**
 * `host_insecure_enable` / `host_insecure_revoke` (feedback 4a9fae94): an agent
 * on a secure host grants another host a bounded window that leaves the host's
 * stored sliding duration alone, and can take back exactly its own grant.
 */
describe('agent insecure-window grants', () => {
  const MIN = 60_000;
  let fake: ReturnType<typeof createDbFake>, ctx: RouteContext, app: FastifyInstance;
  const host = (id = 1) => requireOwnerRuntime(fake).state.snapshot().hosts.get(id)!;
  const until = (id = 1) => host(id).insecureEnabledUntil?.getTime() ?? null;
  const admin = () => new InsecureWindowAdminService({ db: ctx.db, env: ctx.env, events: makeAdminEventsWriter(ctx.db) });

  /** A bridge-authenticated agent on secure host `hostId`. */
  const agent = async (hostId: number, values: Record<string, unknown> = {}) => {
    if (!requireOwnerRuntime(fake).state.snapshot().hosts.get(hostId))
      await addRow(fake, 'hosts', storedRow(hosts, {
        id: hostId, fqdn: `secure${hostId}.test`, apiKey: `secure-key-${hostId}`, status: 'active', secure: 1, engines: 'codex', ...values,
      }) as never);
    const session = { id: randomUUID(), addressId: randomUUID(), token: `token-${hostId}-${randomUUID()}` };
    await addRow(fake, 'agentSessions', bridgeSession(session.id, session.token, { id: hostId, apiKey: `secure-key-${hostId}` }, { agentBusAddressId: session.addressId }));
    const call = (tool: 'insecure-enable' | 'insecure-revoke', payload: Record<string, unknown>) =>
      app.inject({
        method: 'POST',
        url: `/host/agent-sessions/${session.id}/agent-messaging/${tool}`,
        headers: { 'x-agent-bridge-token': session.token },
        payload,
      });
    return {
      ...session,
      grant: async (payload: Record<string, unknown>) => call('insecure-enable', { host_id: 1, ...payload }),
      revoke: async (grantId: string) => call('insecure-revoke', { grant_id: grantId }),
    };
  };

  beforeEach(async () => {
    fake = createDbFake(new Map([
      [hosts, [storedRow(hosts, {
        id: 1, fqdn: 'insecure.test', apiKey: 'insecure-host-key', secure: 0, status: 'active', engines: 'codex',
        insecureEnabledUntil: null, insecureWindowMinutes: 10, insecureSessionRenewalBlocked: 0,
      })]],
      [versions, [{ name: 'agent_messaging_enabled', version: '1' }]],
    ] as [unknown, Record<string, unknown>[]][]));
    ctx = { db: fake as unknown as RouteContext['db'], env: loadTestEnv(), keyring: testKeyring() };
    app = Fastify();
    app.decorate('requireAdmin', async () => {});
    await registerHostDaemonRoutes(app, ctx);
  });
  afterEach(async () => {
    await app.close();
  });

  it('never stacks past now + 480 minutes and leaves the stored duration alone', async () => {
    const a = await agent(2);
    const first = await a.grant({ duration_minutes: 480, reason: 'rescue media test' });
    expect(first.statusCode).toBe(200);
    const body = first.json();
    expect(body).toMatchObject({ host_id: 1, granted_minutes: 480, window_minutes: 10, previous_until: null });
    expect(body.grant_id).toMatch(/^[0-9a-f-]{36}$/);
    const second = (await a.grant({ duration_minutes: 480, reason: 'again' })).json();
    expect(second.grant_id).toBe(body.grant_id); // one live grant per agent and host
    expect(until()! - Date.now()).toBeLessThanOrEqual(480 * MIN + 5_000);
    expect(host().insecureWindowMinutes).toBe(10);
    const audit = (fake.tables.get(logs) ?? []).filter((row) => row.action === 'admin.host.insecure_enable').map((row) => JSON.parse(String(row.details)));
    expect(audit.at(-1)).toMatchObject({ source: 'secure_host', grant_id: body.grant_id, reason: 'again', granted_minutes: 480, window_minutes: 10 });
    expect(audit.at(-1).actor).toMatchObject({ host_id: 2, agent_address: `agent:${a.addressId}`, session_id: a.id });
  });

  it('treats zero minutes as a read that changes nothing, not even an operator fence', async () => {
    await changeRow(fake, 'hosts', 1, { insecureSessionRenewalBlocked: 1 });
    const a = await agent(2);
    const res = await a.grant({ duration_minutes: 0 });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ host_id: 1, grant_id: null, granted_minutes: 0, enabled_until: null, window_minutes: 10 });
    expect(host()).toMatchObject({ insecureEnabledUntil: null, insecureSessionRenewalBlocked: 1, insecureWindowMinutes: 10 });
  });

  it('revoke restores the window that was open before the grant', async () => {
    const before = new Date(Date.now() + 60 * MIN);
    await changeRow(fake, 'hosts', 1, { insecureEnabledUntil: before });
    const a = await agent(2);
    const { grant_id } = (await a.grant({ duration_minutes: 480, reason: 'test' })).json();
    expect(until()).toBeGreaterThan(before.getTime());
    const res = await a.revoke(grant_id);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ grant_id, host_id: 1, revoked: true, window_changed: true });
    expect(until()).toBe(before.getTime());
    expect(host().insecureWindowMinutes).toBe(10);
  });

  it('revoke closes a window only the grant opened and puts the operator fence back', async () => {
    await changeRow(fake, 'hosts', 1, { insecureSessionRenewalBlocked: 1 });
    const a = await agent(2);
    const { grant_id } = (await a.grant({ duration_minutes: 2, reason: 'short test' })).json();
    expect(host().insecureSessionRenewalBlocked).toBe(0);
    expect((await a.revoke(grant_id)).json()).toMatchObject({ revoked: true, window_changed: true, enabled_until: null });
    expect(host()).toMatchObject({ insecureEnabledUntil: null, insecureGraceUntil: null, insecureSessionRenewalBlocked: 1 });
    expect((await a.revoke(grant_id)).json()).toMatchObject({ revoked: true, window_changed: false });
    const audit = (fake.tables.get(logs) ?? []).filter((row) => row.action === 'admin.host.insecure_revoke');
    expect(audit).toHaveLength(1);
  });

  it('an operator grant made after the agent grant survives its revoke', async () => {
    const a = await agent(2);
    const { grant_id } = (await a.grant({ duration_minutes: 30 })).json();
    await admin().enable(1, 120);
    const operator = until();
    expect((await a.revoke(grant_id)).json()).toMatchObject({ revoked: true, window_changed: false });
    expect(until()).toBe(operator);
  });

  it('a fleet window opened after the grant survives its revoke', async () => {
    const a = await agent(2);
    const { grant_id } = (await a.grant({ duration_minutes: 30 })).json();
    await admin().openFleetWindow(60);
    const fleet = until();
    expect((await a.revoke(grant_id)).json()).toMatchObject({ window_changed: false });
    expect(until()).toBe(fleet);
  });

  it("revoking one agent's grant keeps another agent's deadline", async () => {
    const a = await agent(2), b = await agent(3);
    const ga = (await a.grant({ duration_minutes: 120 })).json();
    const gb = (await b.grant({ duration_minutes: 30 })).json();
    expect(gb.grant_id).not.toBe(ga.grant_id);
    await a.revoke(ga.grant_id);
    expect(until()! - Date.now()).toBeGreaterThan(25 * MIN);
    expect(until()! - Date.now()).toBeLessThanOrEqual(30 * MIN + 5_000);
    await b.revoke(gb.grant_id);
    expect(until()).toBeNull();
  });

  it('a grant onto a closed window starts a new chain, so an old one cannot reopen anything', async () => {
    const a = await agent(2), b = await agent(3);
    const old = (await a.grant({ duration_minutes: 2 })).json();
    await changeRow(fake, 'hosts', 1, { insecureEnabledUntil: new Date(Date.now() - 1000) });
    const fresh = (await b.grant({ duration_minutes: 30 })).json();
    expect(fresh.previous_until).toBeNull();
    expect((await a.revoke(old.grant_id)).statusCode).toBe(404);
    await b.revoke(fresh.grant_id);
    expect(until()).toBeNull();
  });

  it('a domain allow that admits the host supersedes the grants of its old chain', async () => {
    const a = await agent(2);
    const { grant_id } = (await a.grant({ duration_minutes: 30 })).json();
    await addRow(fake, 'insecureDomainAllows', { id: 1, domain: 'insecure.test', windowMinutes: 60, enabledUntil: null, revokedAt: null, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' } as never);
    expect(requireOwnerRuntime(fake).state.snapshot().table('insecureAgentGrants').get(grant_id)!.supersededAt).toBeNull();
    await admin().disable(1);
    expect(until()).toBeNull();
    const { createInsecureWindowService } = await import('../../../src/services/insecure-window.js');
    await createInsecureWindowService({ db: ctx.db, env: ctx.env }).enforce({ ...host(), apiKey: 'insecure-host-key' } as never, 'retrieve');
    expect(until()).not.toBeNull();
    expect(requireOwnerRuntime(fake).state.snapshot().table('insecureAgentGrants').get(grant_id)!.supersededAt).not.toBeNull();
  });

  it('revoke never closes a window that was open before the grant and that host traffic kept sliding', async () => {
    await changeRow(fake, 'hosts', 1, { insecureEnabledUntil: new Date(Date.now() + 8 * MIN) });
    const a = await agent(2);
    const { grant_id } = (await a.grant({ duration_minutes: 2 })).json();
    // Ten minutes later: the old deadline and the grant have passed, traffic slid the window on.
    const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
    await changeRow(fake, 'insecureAgentGrants', grant_id, { previousUntil: ago(2 * MIN), grantedUntil: ago(8 * MIN), createdAt: ago(10 * MIN) });
    await changeRow(fake, 'hosts', 1, { insecureEnabledUntil: new Date(Date.now() + 20 * MIN) });
    expect((await a.revoke(grant_id)).json()).toMatchObject({ window_changed: true });
    // Falls back to what the host's own sliding window would hold: now + stored 10 minutes.
    expect(until()! - Date.now()).toBeGreaterThan(9 * MIN);
    expect(until()! - Date.now()).toBeLessThanOrEqual(10 * MIN + 5_000);
  });

  it('the same agent can grant again after its window expired', async () => {
    const a = await agent(2);
    const first = (await a.grant({ duration_minutes: 2 })).json();
    await changeRow(fake, 'hosts', 1, { insecureEnabledUntil: new Date(Date.now() - 1000) });
    const again = await a.grant({ duration_minutes: 2 });
    expect(again.statusCode).toBe(200);
    expect(again.json().grant_id).not.toBe(first.grant_id);
    expect((await a.revoke(again.json().grant_id)).json()).toMatchObject({ window_changed: true, enabled_until: null });
  });

  it('only the granting agent can revoke a grant', async () => {
    const a = await agent(2), other = await agent(3);
    const { grant_id } = (await a.grant({ duration_minutes: 30 })).json();
    const res = await other.revoke(grant_id);
    expect(res.statusCode).toBe(404);
    expect(until()).not.toBeNull();
    expect((await other.revoke(randomUUID())).statusCode).toBe(404);
  });

  it('refuses a caller whose host has a secret scope', async () => {
    const scoped = await agent(4, { secretScope: [] });
    const res = await scoped.grant({ duration_minutes: 10 });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ code: 'insecure_grant_outside_scope' });
    expect(until()).toBeNull();
  });

  it('refuses a server-internal target host', async () => {
    await addRow(fake, 'hosts', storedRow(hosts, { id: 9, fqdn: 'advisor.internal', apiKey: 'internal-key', secure: 0, status: 'active', internalRole: 'advisor' }) as never);
    const a = await agent(2);
    const res = await a.grant({ host_id: 9, duration_minutes: 10 });
    expect(res.statusCode).toBe(403);
    expect(host(9).insecureEnabledUntil).toBeNull();
  });

  it('refuses an insecure caller', async () => {
    const a = await agent(2);
    await changeRow(fake, 'hosts', 2, { secure: 0, insecureEnabledUntil: new Date(Date.now() + 60_000) });
    expect((await a.grant({ duration_minutes: 10 })).statusCode).toBe(403);
    expect(until()).toBeNull();
  });
});
