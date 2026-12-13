import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { beforeEach, describe, expect, it } from 'vitest';
import { HostDaemonService } from '../../../src/services/host-daemon/service.js';
import { daemonSettingsSchema } from '../../../src/services/host-daemon/policy.js';
import { InsecureWindowAdminService } from '../../../src/services/insecure-window-admin.js';
import { makeAdminEventsWriter } from '../../../src/services/admin-events-writer.js';
import { registerHostDaemonRoutes } from '../../../src/routes/host-daemon.js';
import {
  hosts,
  versions,
  hostDaemonOperations,
  adminEvents,
  logs,
} from '../../../src/db/schema.js';
import type { RouteContext } from '../../../src/routes/index.js';
import { createDbFake } from '../../helpers/db-fake.js';
import { addRow, bridgeSession, changeRow, storedRow } from '../../helpers/owner-rows.js';
import { requireOwnerRuntime } from '../../../src/control-plane/state/runtime.js';
import type { OwnedTableName } from '../../../src/control-plane/state/catalog.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';

describe('insecure persistent daemon', () => {
  let fake: ReturnType<typeof createDbFake>, ctx: RouteContext, svc: HostDaemonService, generation: string;
  let runtime: Parameters<HostDaemonService['connect']>[1];
  /** The first row of a table as the owner holds it; `change` edits it through the owner. */
  const row = (name: OwnedTableName) => [...requireOwnerRuntime(fake).state.snapshot().table(name).all()][0] as any;
  const change = (name: OwnedTableName, patch: Record<string, unknown>) => {
    const first = row(name);
    return changeRow(fake, name, first.id ?? first.hostId ?? first.name, patch as never);
  };
  const input = () => ({
    host_id: 1,
    engine: 'codex' as const,
    cwd: '/tmp',
    title: 'Work',
    prompt: 'Hello',
    client_message_id: randomUUID(),
  });
  beforeEach(async () => {
    fake = createDbFake(
      new Map([
        [
          hosts,
          [
            storedRow(hosts, {
              id: 1,
              fqdn: 'insecure.test',
              apiKey: 'insecure-host-key',
              secure: 0,
              status: 'active',
              engines: 'codex,claude,grok,kimi',
              insecureEnabledUntil: new Date(Date.now() + 60_000),
              insecureWindowMinutes: 10,
              insecureSessionRenewalBlocked: 0,
            }),
          ],
        ],
        [versions, [{ name: 'agent_messaging_enabled', version: '1' }]],
      ] as [unknown, Record<string, unknown>[]][]),
    );
    ctx = { db: fake as unknown as RouteContext['db'], env: loadTestEnv(), keyring: testKeyring() };
    svc = new HostDaemonService(ctx);
    await svc.configure(1, daemonSettingsSchema.parse({ enabled: true }));
    runtime = {
      instance_id: randomUUID(),
      username: 'root',
      version: 'test',
      engines: ['codex', 'claude', 'grok', 'kimi'],
      error: null,
    };
    generation = (await svc.connect(1, runtime)).generation;
  });
  const running = async () => {
    await svc.start(input(), 'agent:owner');
    const op = (await svc.offer(1, generation))!;
    await svc.accept(1, op.operation_id, op.claim_id);
    return op;
  };
  it('keeps a closed-window daemon connected but blocks new work', async () => {
    await change('hosts', { insecureEnabledUntil: null });
    generation = (await svc.connect(1, runtime)).generation;
    await svc.heartbeat(1, generation, ['codex'], null);
    expect(await svc.view(1)).toMatchObject({
      health: { state: 'yellow' },
      access: { allowed: false, reason: 'insecure_window_closed' },
    });
    expect(row('hosts').insecureEnabledUntil).toBeNull();
    await expect(svc.start(input(), 'owner')).rejects.toMatchObject({ code: 'daemon_insecure_window_closed' });
    await expect(svc.offer(1, generation)).rejects.toMatchObject({ code: 'daemon_insecure_window_closed' });
    expect(fake.tables.get(hostDaemonOperations) ?? []).toHaveLength(0);
  });
  it.each(['codex', 'claude', 'grok', 'kimi'] as const)(
    'never extends the window from a heartbeat, and lets accepted %s work finish after it closes',
    async (engine) => {
      await svc.start({ ...input(), engine }, 'owner');
      const op = (await svc.offer(1, generation))!;
      await svc.accept(1, op.operation_id, op.claim_id);
      const until = row('hosts').insecureEnabledUntil;
      await svc.heartbeat(1, generation, [engine], null);
      expect(row('hosts').insecureEnabledUntil).toEqual(until);
      await change('hosts', { insecureEnabledUntil: new Date(Date.now() - 1000) });
      const expired = row('hosts').insecureEnabledUntil;
      await svc.heartbeat(1, generation, [engine], null);
      expect(row('hosts').insecureEnabledUntil).toEqual(expired);
      await svc.complete(1, op.operation_id, op.claim_id, { status: 'completed', reply: 'Done' });
      expect((await svc.session(op.session_id)).status).toBe('idle');
      await expect(svc.turn(op.session_id, 'Next', randomUUID())).rejects.toMatchObject({
        code: 'daemon_insecure_window_closed',
      });
    },
  );
  it.each(['idle', 'waiting'])('retains a %s conversation until its own timeout', async (status) => {
    const op = await running();
    await svc.bind(1, op.operation_id, op.claim_id, 'native', 'address');
    if (status === 'waiting')
      await addRow(fake, 'agentPrompts', {
        id: 'question', sessionId: 'native', status: 'open', version: 1, createdAt: new Date().toISOString(),
      } as never);
    await svc.complete(1, op.operation_id, op.claim_id, { status: 'completed', reply: 'Done' });
    const until = row('hosts').insecureEnabledUntil;
    await svc.heartbeat(1, generation, ['codex'], null);
    await svc.sweep(1);
    expect(row('hostDaemonSessions').status).toBe(status);
    expect(row('hosts').insecureEnabledUntil).toEqual(until);
    await change('hostDaemonSessions', { lastActivityAt: '2000-01-01T00:00:00Z' });
    await svc.sweep(1);
    expect(row('hostDaemonSessions').status).toBe('closed');
  });
  it('refuses a heartbeat from a superseded generation', async () => {
    await expect(svc.heartbeat(1, 'old', ['codex'], null)).rejects.toThrow('generation');
  });
  it('fences manual Disable until an explicit grant and retains stop/result receipts', async () => {
    const op = await running();
    const admin = new InsecureWindowAdminService({
      db: ctx.db,
      env: ctx.env,
      events: makeAdminEventsWriter(ctx.db),
    });
    await admin.disable(1);
    await svc.heartbeat(1, generation, ['codex'], null);
    expect(row('hosts')).toMatchObject({ insecureEnabledUntil: null, insecureSessionRenewalBlocked: 1 });
    expect(await svc.accept(1, op.operation_id, op.claim_id)).toEqual({ accepted: true });
    await svc.stop(op.session_id);
    await svc.complete(1, op.operation_id, op.claim_id, { status: 'stopped', reply: 'Stopped' });
    await admin.enable(1, 10);
    expect(row('hosts').insecureSessionRenewalBlocked).toBe(0);
    await expect(svc.start(input(), 'owner')).resolves.toHaveProperty('operation_id');
  });
  it('judges access at acceptance on the window as it is when the acceptance runs', async () => {
    await svc.start(input(), 'owner');
    const op = (await svc.offer(1, generation))!;
    const [closed, accepted] = await Promise.allSettled([
      change('hosts', { insecureEnabledUntil: null }),
      svc.accept(1, op.operation_id, op.claim_id),
    ]);
    expect(closed.status).toBe('fulfilled');
    expect(accepted).toMatchObject({ status: 'rejected', reason: { code: 'daemon_insecure_window_closed' } });
    expect(row('hostDaemonOperations').status).toBe('offered');
  });
  it('allows only authenticated secure-host agents to open an audited target window', async () => {
    await change('hosts', { insecureEnabledUntil: null });
    const caller = storedRow(hosts, { id: 2, fqdn: 'secure.test', apiKey: 'secure-host-key', status: 'active', secure: 1, engines: 'codex' });
    const session = { id: randomUUID(), agentBusAddressId: randomUUID() };
    await addRow(fake, 'hosts', caller);
    await addRow(fake, 'agentSessions', bridgeSession(session.id, 'fixture', caller, { agentBusAddressId: session.agentBusAddressId }));
    const app = Fastify();
    app.decorate('requireAdmin', async () => {});
    await registerHostDaemonRoutes(app, ctx);
    try {
      const request = {
        method: 'POST' as const,
        url: `/host/agent-sessions/${session.id}/agent-messaging/insecure-enable`,
        headers: { 'x-agent-bridge-token': 'fixture' },
        payload: { host_id: 1, duration_minutes: 10 },
      };
      expect((await app.inject(request)).statusCode).toBe(200);
      expect(row('hosts').insecureEnabledUntil).toBeInstanceOf(Date);
      expect(fake.tables.get(logs)?.at(-1)?.details).toContain(session.agentBusAddressId);
      expect(fake.tables.get(adminEvents)?.at(-1)?.payload).toMatchObject({
        source: 'secure_host',
        actor: { host_id: 2, session_id: session.id },
      });
      await changeRow(fake, 'hosts', 2, { secure: 0, insecureEnabledUntil: new Date(Date.now() + 60_000) });
      expect((await app.inject(request)).statusCode).toBe(403);
      await changeRow(fake, 'hosts', 2, { secure: 1 });
      expect(
        (await app.inject({ ...request, payload: { host_id: 1, duration_minutes: 481 } })).statusCode,
      ).toBe(500); // standalone Fastify has no Zod envelope plugin
      const forged = { ...request, headers: { 'x-agent-bridge-token': 'forged' } };
      expect((await app.inject(forged)).statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });
});
