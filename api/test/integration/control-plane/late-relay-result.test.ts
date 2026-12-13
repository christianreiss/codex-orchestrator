import { randomUUID } from 'node:crypto';
import mysql from 'mysql2/promise';
import { drizzle, type MySql2Database } from 'drizzle-orm/mysql2';
import { and, eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as schema from '../../../src/db/schema.js';
import { createOwnedControlPlane } from '../../../src/control-plane/bootstrap.js';
import { registerOwnedMessagingSession } from '../../../src/control-plane/state/session-registration.js';
import { registerOwnedRelay } from '../../../src/control-plane/streams/relay.js';
import { OWNER_RECONNECT_GRACE_MS } from '../../../src/control-plane/state/owner-liveness.js';
import { mutateOwnerState } from '../../../src/control-plane/state/runtime.js';
import { stageUpdate } from '../../../src/control-plane/state/rows.js';
import { AgentMessagingService } from '../../../src/services/agent-messaging.js';
import { maintainOwnedMessaging } from '../../../src/services/agent-messaging/owned-maintenance.js';
import { daemonSettingsSchema } from '../../../src/services/host-daemon/policy.js';
import { readDbConfig } from '../../helpers/test-db.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';
import { sha256Hex } from '../../../src/security/hash.js';

const config = readDbConfig();
const succeeded = { status: 'succeeded' as const, summary: 'built and tested' };

/**
 * The worker keeps a finished result in a private journal until the server has
 * it. A restart in between gives its relay a new generation, so the server has
 * to recognise the execution by relay row and claim, not by generation.
 */
describe.skipIf(!config)('outcome of a run reported after its worker restarted', () => {
  let pool: mysql.Pool,
    db: MySql2Database<typeof schema> & { $client: mysql.Pool },
    owner: Awaited<ReturnType<typeof createOwnedControlPlane>>,
    bus: AgentMessagingService,
    host: typeof schema.hosts.$inferSelect,
    flag: typeof schema.versions.$inferSelect | undefined;
  const addresses: string[] = [],
    sessions: string[] = [];

  const agent = async () => {
    const sessionId = randomUUID(),
      token = `fixture-${randomUUID()}-${randomUUID()}`;
    await registerOwnedMessagingSession(
      owner.runtime,
      host,
      {
        sessionId,
        bridgeToken: token,
        engine: 'claude',
        username: 'fixture',
        cwd: '/fixture',
        invocationKind: 'interactive',
        upstreamSessionId: randomUUID(),
        adapterCapabilities: { execution_contract_version: 2 },
      },
      loadTestEnv(),
    );
    const address = owner.runtime.state.snapshot().sessions.get(sessionId)!.agentBusAddressId!;
    addresses.push(address);
    sessions.push(sessionId);
    return { sessionId, token, address };
  };
  const relay = async () => {
    const r = (await registerOwnedRelay(owner.runtime, host, {
      username: 'fixture',
      instanceId: randomUUID(),
      wrapperVersion: 'test',
    })) as { relay_id: string; relay_token: string; generation: number };
    return { id: r.relay_id, token: r.relay_token, generation: r.generation };
  };
  type Relay = Awaited<ReturnType<typeof relay>>;
  const row = async (id: string) =>
    (await db.select().from(schema.agentBusMessages).where(eq(schema.agentBusMessages.id, id)))[0]!;
  const replies = (id: string) =>
    db.select().from(schema.agentBusMessages).where(eq(schema.agentBusMessages.replyToMessageId, id));
  const reports = (id: string) =>
    db.select().from(schema.agentTaskResults).where(eq(schema.agentTaskResults.messageId, id));

  /** Work a relay accepted and finished; its outcome has not reached the server. */
  const finishedRun = async (worker: Relay, patch: Partial<typeof schema.agentBusMessages.$inferInsert> = {}) => {
    const [requester, target] = [await agent(), await agent()];
    const sent = (await bus.sendMessage(requester.sessionId, requester.token, {
      to: `agent:${target.address}`,
      content: 'please build',
      clientMessageId: randomUUID(),
      kind: 'request',
    })) as { message: { id: string } };
    const id = sent.message.id,
      claimId = randomUUID(),
      snapshot = owner.runtime.state.snapshot();
    await mutateOwnerState(owner.runtime, {
      kind: 'fixture.accepted',
      payload: { id },
      prepare(ctx) {
        stageUpdate(ctx, 'agentBusMessages', id, {
          status: 'accepted',
          attempts: 1,
          acceptedAt: new Date().toISOString(),
          claimId,
          leaseOwner: `relay:${worker.id}:${worker.generation}`,
          relayGeneration: worker.generation,
          ownerInstanceId: snapshot.table('agentBusRelays').get(worker.id)!.instanceId,
          ownershipMode: 'connection',
          targetBindingGeneration: snapshot.addresses.get(target.address)!.bindingGeneration,
          ...patch,
        });
        return null;
      },
    });
    const body = { claimId, content: 'done', taskResult: succeeded as typeof succeeded | { status: 'failed'; summary: string }, clientMessageId: randomUUID() };
    return { id, claimId, requester, target, body };
  };
  /** The old process is gone past the grace; the server settles its work and lets a new one in. */
  const restartWorker = async () => {
    vi.setSystemTime(Date.now() + OWNER_RECONNECT_GRACE_MS + 1000);
    await maintainOwnedMessaging(owner.runtime);
    return relay();
  };
  const report = (worker: Relay, run: Awaited<ReturnType<typeof finishedRun>>, patch = {}) =>
    bus.replyFromRelayDelivery(worker.id, worker.token, run.id, { ...run.body, ...patch });

  beforeAll(async () => {
    pool = mysql.createPool({ ...config!, connectionLimit: 3 });
    db = drizzle(pool, { schema, mode: 'default' });
    const env = { ...loadTestEnv(), DB_DATABASE: String(config!.database) },
      now = new Date().toISOString();
    [flag] = await db.select().from(schema.versions).where(eq(schema.versions.name, 'agent_messaging_enabled'));
    await db
      .insert(schema.versions)
      .values({ name: 'agent_messaging_enabled', version: '1', updatedAt: now })
      .onDuplicateKeyUpdate({ set: { version: '1' } });
    const [created] = await db.insert(schema.hosts).values({
      fqdn: `late-result-${randomUUID()}.test`,
      apiKey: 'fixture-key',
      apiKeyHash: sha256Hex('fixture-key'),
      secure: 1,
      status: 'active',
      engines: 'codex,claude,grok,kimi',
      createdAt: now,
      updatedAt: now,
    });
    const hostId = Number(created.insertId);
    await db.insert(schema.hostDaemons).values({
      hostId,
      settings: daemonSettingsSchema.parse({ enabled: true, resident_enabled: true, username: 'fixture' }),
      updatedAt: now,
    });
    [host] = (await db.select().from(schema.hosts).where(eq(schema.hosts.id, hostId))) as [typeof host];
    owner = await createOwnedControlPlane({
      pool,
      handle: db,
      env,
      keyring: testKeyring(),
      error: (error) => {
        throw error;
      },
    });
    bus = new AgentMessagingService(db, env, testKeyring());
  }, 90_000);
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    return () => vi.useRealTimers();
  });
  afterAll(async () => {
    if (!pool) return;
    const epoch = owner?.runtime.state.revision().epoch;
    await owner?.close();
    if (epoch) await pool.execute('DELETE FROM control_plane_command_receipts WHERE owner_epoch = ?', [epoch]);
    if (addresses.length) {
      const messages = await db
        .select({ id: schema.agentBusMessages.id, conversationId: schema.agentBusMessages.conversationId })
        .from(schema.agentBusMessages)
        .where(inArray(schema.agentBusMessages.targetAddressId, addresses));
      if (messages.length) {
        await db.delete(schema.agentTaskResults).where(inArray(schema.agentTaskResults.messageId, messages.map((m) => m.id)));
        await db.delete(schema.agentBusMessages).where(inArray(schema.agentBusMessages.targetAddressId, addresses));
        await db.delete(schema.agentBusConversations).where(inArray(schema.agentBusConversations.id, messages.map((m) => m.conversationId)));
      }
      await db.delete(schema.agentNameLeases).where(inArray(schema.agentNameLeases.sessionId, sessions));
      await db.update(schema.agentNamePool).set({ currentSessionId: null }).where(inArray(schema.agentNamePool.currentSessionId, sessions));
      await db.delete(schema.agentSessions).where(inArray(schema.agentSessions.id, sessions));
      await db.delete(schema.agentBusAddresses).where(inArray(schema.agentBusAddresses.id, addresses));
    }
    if (host) {
      await db.delete(schema.agentBusRelays).where(eq(schema.agentBusRelays.hostId, host.id));
      await db.delete(schema.hosts).where(eq(schema.hosts.id, host.id));
    }
    if (flag) await db.update(schema.versions).set({ version: flag.version }).where(eq(schema.versions.name, flag.name));
    else await db.delete(schema.versions).where(eq(schema.versions.name, 'agent_messaging_enabled'));
    await pool.end();
  });

  it('stores the result of a worker that restarted between finishing and storing', async () => {
    const run = await finishedRun(await relay()),
      next = await restartWorker();
    expect(await row(run.id)).toMatchObject({ status: 'ambiguous', lastErrorCode: 'relay_instance_lost' });

    await report(next, run);
    expect(await row(run.id)).toMatchObject({
      status: 'completed',
      taskResultStatus: 'succeeded',
      ambiguousAt: null,
      lastErrorCode: null,
      claimId: run.claimId,
      attempts: 1,
    });
    // The requester sees the real outcome as the answer to its request.
    const [answer, ...more] = await replies(run.id);
    expect(more).toEqual([]);
    expect(answer).toMatchObject({
      conversationId: (await row(run.id)).conversationId,
      targetAddressId: run.requester.address,
      kind: 'reply',
    });
  });

  it('answers a repetition after another restart with the stored outcome, and refuses a different one', async () => {
    const run = await finishedRun(await relay()),
      second = await restartWorker();
    const stored = await report(second, run);
    // The worker stopped before it saw that answer.
    const third = await restartWorker();
    const again = await report(third, run);
    expect((again.message as { id: string }).id).toBe((stored.message as { id: string }).id);
    const fourth = await restartWorker();
    await expect(report(fourth, run, { taskResult: { status: 'failed', summary: 'changed' } })).rejects.toMatchObject({
      code: 'agent_task_result_conflict',
    });
    await expect(report(fourth, run, { content: 'changed' })).rejects.toMatchObject({
      code: 'agent_messaging_idempotency_conflict',
    });
    expect(await replies(run.id)).toHaveLength(1);
    expect(await reports(run.id)).toHaveLength(1);
    await expect(
      bus.acknowledgeRelayDelivery(fourth.id, fourth.token, run.id, { claimId: run.claimId, outcome: 'completed' }),
    ).resolves.toMatchObject({ message: { status: 'completed' } });
  });

  it('takes the report once when two workers of one relay race', async () => {
    const old = await relay(),
      run = await finishedRun(old),
      next = await restartWorker();
    const outcomes = await Promise.allSettled([report(old, run), report(next, run), report(next, run)]);
    expect(outcomes.map((outcome) => outcome.status)).toEqual(['rejected', 'fulfilled', 'fulfilled']);
    expect((outcomes[0] as PromiseRejectedResult).reason).toMatchObject({ code: 'agent_messaging_relay_unauthorized' });
    expect(await replies(run.id)).toHaveLength(1);
    expect(await reports(run.id)).toHaveLength(1);
  });

  it('keeps a result that arrives after a redrive beside the original message only', async () => {
    const run = await finishedRun(await relay()),
      next = await restartWorker();
    const redriven = (await bus.redriveMessage(run.id)) as { message: { id: string } };
    for (let i = 0; i < 2; i++)
      await expect(report(next, run)).rejects.toMatchObject({ status: 409, code: 'agent_message_replaced' });
    expect(await row(run.id)).toMatchObject({ status: 'ambiguous', taskResultStatus: null });
    expect(await row(redriven.message.id)).toMatchObject({ status: 'queued', taskResultStatus: null });
    expect(await replies(run.id)).toEqual([]);
    expect(await reports(run.id)).toMatchObject([{ claimId: run.claimId, status: 'succeeded' }]);
    expect(
      (await db.select().from(schema.logs).where(eq(schema.logs.action, 'agent_message.late_result'))).filter((entry) =>
        String(entry.details).includes(run.id),
      ),
    ).toHaveLength(1);
  });

  it('refuses another claim, another relay and any other uncertain outcome', async () => {
    const first = await relay(),
      run = await finishedRun(first),
      foreign = await finishedRun(first, { leaseOwner: `relay:${randomUUID()}:1` }),
      uncertain = await finishedRun(first, {
        status: 'ambiguous',
        ambiguousAt: new Date().toISOString(),
        lastErrorCode: 'native_outcome_ambiguous',
      }),
      next = await restartWorker();
    const lost = { status: 409, code: 'agent_messaging_lease_lost' };
    await expect(report(next, run, { claimId: randomUUID() })).rejects.toMatchObject(lost);
    await expect(report(next, foreign)).rejects.toMatchObject(lost);
    await expect(report(next, uncertain)).rejects.toMatchObject(lost);
    for (const { id } of [run, foreign, uncertain]) {
      expect(await replies(id)).toEqual([]);
      expect(await reports(id)).toEqual([]);
    }
  });

  it('records an uncertain or failed end under its real reason', async () => {
    const run = await finishedRun(await relay()),
      next = await restartWorker();
    await bus.acknowledgeRelayDelivery(next.id, next.token, run.id, {
      claimId: run.claimId,
      outcome: 'ambiguous',
      errorCode: 'native_outcome_ambiguous',
    });
    expect(await row(run.id)).toMatchObject({ status: 'ambiguous', lastErrorCode: 'native_outcome_ambiguous' });
    expect(await db.select().from(schema.agentBusMessages).where(and(eq(schema.agentBusMessages.id, run.id), eq(schema.agentBusMessages.attempts, 1)))).toHaveLength(1);
  });
});
