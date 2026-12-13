import { randomUUID, randomBytes } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import { beforeAll, beforeEach, afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
  agentTaskResults,
  agentFreshStartGrants,
  agentBusAddresses,
  agentBusRelays,
  agentBusConversations,
  agentBusMessages,
  agentWatchdogs,
  agentPrompts,
  agentSchedules,
  agentScheduleRuns,
  agentSessions,
  agentEvents,
  hostDaemons,
  hosts,
  versions,
} from '../../../src/db/schema.js';
import { AgentMessagingService } from '../../../src/services/agent-messaging.js';
import { AgentPortalService } from '../../../src/services/agent-portal.js';
import { WatchdogsService } from '../../../src/services/watchdogs.js';
import { SchedulesService } from '../../../src/services/schedules.js';
import { decrypt } from '../../../src/security/secret-box.js';
import { getTestDb, type TestDb } from '../../helpers/test-db.js';
import { messagingOwner, type MessagingOwner } from '../../helpers/messaging-owner.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';
import type { Engine } from '../../../src/util/engine.js';
import { markPersistentHost } from '../../helpers/persistent-host.js';
const handle = await getTestDb();
describe.skipIf(!handle)('bounded task watchdogs on MySQL', { timeout: 120000 }, () => {
  const db = handle?.db as TestDb,
    keyring = testKeyring();
  let owner: MessagingOwner, watchdogs: WatchdogsService;
  let service: SchedulesService, bus: AgentMessagingService, host: typeof hosts.$inferSelect;
  const addressIds: string[] = [],
    sessionIds: string[] = [],
    scheduleIds: string[] = [];
  const flags = [
    'api_disabled',
    'agent_messaging_enabled',
    'agent_portal_enabled',
    'codex_engine_disabled',
    'claude_engine_disabled',
    'grok_engine_disabled',
  ];
  let savedFlags: (typeof versions.$inferSelect)[];
  beforeAll(async () => {
    savedFlags = await db.select().from(versions).where(inArray(versions.name, flags));
    for (const name of flags)
      await db
        .insert(versions)
        .values({
          name,
          version: name === 'agent_messaging_enabled' ? '1' : '0',
          updatedAt: new Date().toISOString(),
        })
        .onDuplicateKeyUpdate({ set: { version: name === 'agent_messaging_enabled' ? '1' : '0' } });
    await db.insert(hosts).values({
      fqdn: 'ztest-watchdogs.example',
      apiKey: 'e'.repeat(64),
      status: 'active',
      secure: 1,
      engines: 'codex,claude,grok,kimi',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    host = (await db.select().from(hosts).where(eq(hosts.fqdn, 'ztest-watchdogs.example')))[0]!;
  });
  beforeEach(async () => {
    await markPersistentHost(db, host.id, 'ztest-watchdogs');
    owner = await messagingOwner(db);
    bus = owner.connect(new AgentMessagingService(owner.db, loadTestEnv(), keyring));
    service = new SchedulesService(owner.db, keyring);
    watchdogs = new WatchdogsService(owner.db, keyring);
  });
  afterEach(async () => {
    owner.close();
    if (scheduleIds.length) {
      await db.delete(agentWatchdogs).where(inArray(agentWatchdogs.scheduleId, scheduleIds));
      await db.delete(agentScheduleRuns).where(inArray(agentScheduleRuns.scheduleId, scheduleIds));
      await db.delete(agentSchedules).where(inArray(agentSchedules.id, scheduleIds));
    }
    if (addressIds.length) {
      await db.delete(agentTaskResults).where(
        inArray(
          agentTaskResults.messageId,
          (
            await db
              .select({ id: agentBusMessages.id })
              .from(agentBusMessages)
              .where(inArray(agentBusMessages.targetAddressId, addressIds))
          ).map((r) => r.id),
        ),
      );
      await db
        .delete(agentFreshStartGrants)
        .where(inArray(agentFreshStartGrants.targetAddressId, addressIds));
      await db.delete(agentBusMessages).where(inArray(agentBusMessages.targetAddressId, addressIds));
      await db.delete(agentBusConversations).where(inArray(agentBusConversations.addressBId, addressIds));
      await db.delete(agentBusAddresses).where(inArray(agentBusAddresses.id, addressIds));
    }
    if (host) await db.delete(agentBusRelays).where(eq(agentBusRelays.hostId, host.id));
    if (sessionIds.length) await db.delete(agentPrompts).where(inArray(agentPrompts.sessionId, sessionIds));
    if (sessionIds.length) await db.delete(agentEvents).where(inArray(agentEvents.sessionId, sessionIds));
    if (sessionIds.length) await db.delete(agentSessions).where(inArray(agentSessions.id, sessionIds));
    scheduleIds.length = addressIds.length = sessionIds.length = 0;
    for (const name of flags)
      await db
        .update(versions)
        .set({ version: name === 'agent_messaging_enabled' ? '1' : '0' })
        .where(eq(versions.name, name));
  });
  afterAll(async () => {
    if (host) await db.delete(hosts).where(eq(hosts.id, host.id));
    await db.delete(versions).where(inArray(versions.name, flags));
    for (const row of savedFlags) await db.insert(versions).values(row);
    await handle!.pool.end();
  });
  async function agent(engine: Engine, upstreamSessionId = randomUUID(), invocationKind: 'interactive' | 'execute' | 'peer_delivery' = 'interactive') {
    const id = randomUUID(),
      token = randomBytes(32).toString('base64url');
    sessionIds.push(id);
    const result = await bus.registerSession(host, {
      engine,
      username: 'ztest-watchdogs',
      cwd: '/tmp/ztest-watchdogs',
      sessionId: id,
      bridgeToken: token,
      invocationKind,
      upstreamSessionId,
      continuity: 'native',
      adapterProtocol: 'cxx-agent-listen-v1',
      adapterCapabilities: { execution_contract_version: 2, watchdog_protocol_version: 1 },
    });
    const address = result.address as { id: string; address: string };
    addressIds.push(address.id);
    return { id, token, address };
  }
  async function runs(id: string) {
    return db.select().from(agentScheduleRuns).where(eq(agentScheduleRuns.scheduleId, id));
  }

  async function enable(a: Awaited<ReturnType<typeof agent>>, extra: Record<string, unknown> = {}) {
    const w = await watchdogs.enable(
      {
        target: a.address.address,
        task_key: 'current-task',
        continuation: 'Finish current authorized task and check the result.',
        ...extra,
      },
      'test',
      a.id,
    );
    const [row] = await db.select().from(agentWatchdogs).where(eq(agentWatchdogs.id, w.id));
    if (!scheduleIds.includes(row!.scheduleId)) scheduleIds.push(row!.scheduleId);
    return w;
  }
  describe.each(['codex', 'claude', 'grok', 'kimi'] as const)('%s terminal watchdog receipt', (engine) => {
    it.each(['messaging', 'portal'] as const)('stops atomically through %s when the standalone STOP was lost', async (surface) => {
      const a = await agent(engine), w = await enable(a);
      const finish = async () => {
        if (surface === 'messaging') return bus.finishSession(a.id, a.token, 'completed');
        await owner.setting('agent_portal_enabled', '1');
        return new AgentPortalService(owner.db, loadTestEnv(), keyring).finishAgent(a.id, a.token, { status: 'completed', watchdog_failure: 'user_stop' });
      };
      await finish();
      const stopped = await watchdogs.get(w.id);
      expect(stopped).toMatchObject({ status: 'disabled', last_error: 'user_stop' });
      expect((await db.select().from(agentSessions).where(eq(agentSessions.id, a.id)))[0]!.endedAt).toBeTruthy();
      expect((await db.select().from(agentSchedules).where(eq(agentSchedules.id, scheduleIds[0]!)))[0]).toMatchObject({ enabled: 0, nextDueAt: null });
      await finish(); // lost terminal response: retry the same receipt
      expect((await watchdogs.get(w.id)).version).toBe(stopped.version);
      await watchdogs.tick(new Date(Date.now() + 3600000));
      await service.tick(new Date(Date.now() + 3600000));
      expect(await runs(scheduleIds[0]!)).toHaveLength(0);
    });
    it('keeps worker transport completion separate from the protected task outcome', async () => {
      const a = await agent(engine, randomUUID(), 'peer_delivery'), w = await enable(a);
      await bus.finishSession(a.id, a.token, 'completed');
      expect((await watchdogs.get(w.id)).status).toBe('watching');
      // A run that ended is no proof that the task stopped: nobody resumes it on that evidence.
      await watchdogs.tick(new Date(Date.parse(w.deadline_at) - 1000));
      expect((await watchdogs.get(w.id)).status).toBe('watching');
      await service.tick(new Date(Date.now() + 3600000));
      expect(await runs(scheduleIds[0]!)).toHaveLength(0);
      await watchdogs.tick(new Date(Date.parse(w.deadline_at) + 1));
      expect((await watchdogs.get(w.id)).status).toBe('expired');
    });
  });
  /** A claimed wake may already run natively, so stopping leaves it with its holder; without one it ends. */
  async function settlesUnaccepted(a: Awaited<ReturnType<typeof agent>>, messageId: string) {
    await service.tick();
    const status = async () => (await db.select().from(agentBusMessages).where(eq(agentBusMessages.id, messageId)))[0]!.status;
    expect(await status()).toBe('leased');
    await owner.loseHolder(a.id);
    expect(await status()).toBe('canceled');
    expect((await runs(scheduleIds[0]!))[0]!.status).toBe('canceled');
  }
  it.each(['queued', 'leased', 'accepted'] as const)('clean finish cancels %s recovery only before durable acceptance', async (status) => {
    const a = await agent('codex'), { w, run } = await queued(a), claim = randomUUID();
    if (status !== 'queued') expect(await bus.claimForSession(a.id, a.token, claim)).toBeTruthy();
    if (status === 'accepted') {
      await bus.acknowledgeSessionDelivery(a.id, a.token, run.messageId!, { claimId: claim, outcome: 'accepted' });
      await service.tick();
    }
    await bus.finishSession(a.id, a.token, 'completed', 'user_stop');
    expect((await watchdogs.get(w.id)).status).toBe('disabled');
    if (status === 'leased') return settlesUnaccepted(a, run.messageId!);
    expect((await db.select().from(agentBusMessages).where(eq(agentBusMessages.id, run.messageId!)))[0]!.status).toBe(status === 'accepted' ? 'accepted' : 'canceled');
    await service.tick(new Date(Date.now() + 3600000));
    expect((await runs(scheduleIds[0]!))[0]!.status).toBe(status === 'accepted' ? 'accepted' : 'canceled');
  });
  it.each(['crash', 'capacity', 'hang'] as const)('retains %s recovery from the terminal receipt', async (failure) => {
    const a = await agent('codex'), w = await enable(a);
    await bus.finishSession(a.id, a.token, 'failed', failure);
    expect(await watchdogs.get(w.id)).toMatchObject({ status: failure === 'capacity' ? 'capacity_wait' : 'recovering', last_error: failure });
    await service.tick(new Date((await watchdogs.get(w.id)).next_wake_at!));
    expect((await runs(scheduleIds[0]!))[0]!.status).toBe('queued');
  });
  // docs/host-runtime-policy.md: watchdog recovery resumes an ended session, which is remote execution and exists
  // only on a persistent host. Off it, the due recovery is blocked without queuing work for any relay.
  it('blocks crash recovery once the host is no longer persistent, without queuing work', async () => {
    const a = await agent('codex'), w = await enable(a);
    await bus.finishSession(a.id, a.token, 'failed', 'crash');
    expect(await watchdogs.get(w.id)).toMatchObject({ status: 'recovering' });
    await owner.change((context) => {
      context.draft.remove('hostDaemons', host.id);
      context.write((tx) => tx.delete(hostDaemons).where(eq(hostDaemons.hostId, host.id)));
    });
    await service.tick(new Date((await watchdogs.get(w.id)).next_wake_at!));
    expect((await runs(scheduleIds[0]!))[0]).toMatchObject({ status: 'blocked', lastError: 'schedule_host_not_persistent', messageId: null });
    const queued = await db.select().from(agentBusMessages).where(eq(agentBusMessages.targetAddressId, a.address.id));
    expect(queued.filter((m) => m.kind === 'schedule')).toHaveLength(0);
    await expect(bus.registerRelay(host, { username: 'ztest-watchdogs', instanceId: randomUUID(), wrapperVersion: 'test', capabilities: { execution_contract_version: 2 } }))
      .rejects.toMatchObject({ code: 'agent_messaging_relay_not_persistent', status: 503 });
  });
  it('honors an interrupt despite a failed process exit', async () => {
    const a = await agent('codex'), w = await enable(a);
    await bus.finishSession(a.id, a.token, 'failed', 'user_stop');
    expect((await watchdogs.get(w.id)).status).toBe('disabled');
  });
  it.each([false, true])('leaves ordinary Wake/Cron enabled on the same target (persistent=%s)', async (persistent) => {
    const a = await agent('codex'), w = await enable(a);
    const { schedule } = await service.create({ name: 'Ordinary wake', target: a.address.address, prompt: 'Authorized scheduled task', kind: 'interval', interval_minutes: 1, persistent, ...(persistent ? { progress_timeout_seconds: 60 } : {}) }, 'test');
    scheduleIds.push(schedule.id);
    const [before] = await db.select().from(agentSchedules).where(eq(agentSchedules.id, schedule.id));
    await bus.finishSession(a.id, a.token, 'completed');
    expect((await watchdogs.get(w.id)).status).toBe('disabled');
    expect((await db.select().from(agentSchedules).where(eq(agentSchedules.id, schedule.id)))[0]).toEqual(before);
    await service.tick(new Date(Date.now() + 120000));
    expect((await runs(schedule.id))[0]!.status).toBe(persistent ? 'queued' : 'waiting');
  });
  it('rolls back watchdog cancellation if persisting the session end fails', async () => {
    const a = await agent('codex'), w = await enable(a);
    const transaction = db.transaction.bind(db);
    const fault = vi.spyOn(db, 'transaction').mockImplementationOnce((callback, config) => transaction(async (tx) => {
      const update = tx.update.bind(tx);
      const failUpdate = vi.spyOn(tx, 'update').mockImplementation((table) => {
        if (table === agentSessions) throw new Error('injected session finish failure');
        return update(table);
      });
      try { return await callback(tx); } finally { failUpdate.mockRestore(); }
    }, config));
    try {
      await expect(bus.finishSession(a.id, a.token, 'completed')).rejects.toThrow('injected session finish failure');
    } finally { fault.mockRestore(); }
    expect((await watchdogs.get(w.id)).status).toBe('watching');
    expect((await db.select().from(agentSessions).where(eq(agentSessions.id, a.id)))[0]!.endedAt).toBeNull();
    expect((await db.select().from(agentSchedules).where(eq(agentSchedules.id, scheduleIds[0]!)))[0]!.enabled).toBe(1);
  });
  it('does not stop a newer protection from a delayed old-session receipt', async () => {
    const upstream = randomUUID(), old = await agent('codex', upstream), first = await enable(old);
    await bus.finishSession(old.id, old.token, 'completed');
    const current = await agent('codex', upstream), second = await enable(current, { task_key: 'new-task' });
    expect(current.address.id).toBe(old.address.id);
    await bus.finishSession(old.id, old.token, 'completed', 'user_stop');
    expect((await watchdogs.get(first.id)).status).toBe('disabled');
    expect((await watchdogs.get(second.id)).status).toBe('watching');
  });
  it.each(['codex', 'claude', 'grok', 'kimi'] as const)(
    'arms %s without waking a healthy agent; retries never extend the deadline',
    async (engine) => {
      const a = await agent(engine),
        w = await enable(a),
        repeat = await enable(a);
      expect(w.progress_timeout_seconds).toBe(600);
      expect(Date.parse(w.deadline_at) - Date.now()).toBeGreaterThan(7190000);
      expect(repeat.id).toBe(w.id);
      expect(repeat.deadline_at).toBe(w.deadline_at);
      await watchdogs.tick();
      await service.tick();
      expect(await runs(scheduleIds[0]!)).toHaveLength(0);
      expect((await service.list()).schedules).toHaveLength(0);
      expect((await watchdogs.snapshot(a.id, a.token)).progress_timeout_seconds).toBe(600);
      expect((await service.sessionPolicy(a.id, a.token)).progress_timeout_seconds).toBeNull();
      await expect(enable(a, { task_key: 'other' })).rejects.toMatchObject({
        code: 'watchdog_already_active',
      });
    },
  );
  it('encrypts continuation, scopes activation and fences versions', async () => {
    const a = await agent('codex');
    await expect(
      watchdogs.enable(
        { target: a.address.address, task_key: 'task', continuation: 'continue' },
        'test',
        randomUUID(),
      ),
    ).rejects.toMatchObject({ code: 'watchdog_own_task_only' });
    const w = await enable(a);
    const [s] = await db.select().from(agentSchedules).where(eq(agentSchedules.id, scheduleIds[0]!));
    expect(s!.promptEnc).not.toContain('authorized');
    expect(decrypt(s!.promptEnc, keyring)).toContain('watchdog_finish');
    await expect(service.update({ id: s!.id, version: 1, enabled: false }, 'test')).rejects.toMatchObject({
      code: 'watchdog_schedule_managed',
    });
    await expect(service.remove({ id: s!.id, version: 1 }, 'test')).rejects.toMatchObject({
      code: 'watchdog_schedule_managed',
    });
    await expect(watchdogs.finish({ id: w.id, version: 99 }, 'test', true)).rejects.toMatchObject({
      code: 'watchdog_version_conflict',
    });
    const done = await watchdogs.finish({ id: w.id, version: 1, status: 'succeeded' }, 'test', false, a.id);
    expect(done.status).toBe('completed');
    expect(
      (await watchdogs.finish({ id: w.id, version: 1, status: 'succeeded' }, 'test', false, a.id)).version,
    ).toBe(done.version);
    await expect(enable(a)).rejects.toMatchObject({ code: 'watchdog_version_conflict' });
  });
  it('honors provider reset and coalesces concurrent recovery ticks', async () => {
    const a = await agent('codex'),
      w = await enable(a),
      reset = new Date(Date.now() + 3600000).toISOString();
    await watchdogs.activity(a.id, a.token, {
      last_progress_at: new Date().toISOString(),
      failure: 'capacity',
      retry_not_before: reset,
    });
    expect((await watchdogs.get(w.id)).next_wake_at).toBe(reset);
    await service.tick(new Date(Date.parse(reset) - 1));
    expect(await runs(scheduleIds[0]!)).toHaveLength(0);
    await Promise.all([service.tick(new Date(reset)), service.tick(new Date(reset))]);
    const current = await runs(scheduleIds[0]!);
    expect(current).toHaveLength(1);
    expect(current[0]!.status).toBe('queued');
    await owner.patch('agentBusAddresses', a.address.id, { lastUpstreamSessionId: randomUUID() });
    await watchdogs.tick();
    expect((await watchdogs.get(w.id)).last_error).toBe('native_session_changed');
    expect(
      (await db.select().from(agentBusMessages).where(eq(agentBusMessages.id, current[0]!.messageId!)))[0]!
        .status,
    ).toBe('canceled');
  });
  it('applies a failure observation once and keeps its id on the session (cxx 0.9.222)', async () => {
    const a = await agent('codex'),
      w = await enable(a);
    const report = { last_progress_at: new Date().toISOString(), failure: 'crash' as const, observation_id: 'd'.repeat(32) };
    await watchdogs.activity(a.id, a.token, report);
    const row = async () => (await db.select().from(agentWatchdogs).where(eq(agentWatchdogs.id, w.id)))[0];
    const first = await row();
    expect(first!.lastError).toBe('crash');
    const [session] = await db.select().from(agentSessions).where(eq(agentSessions.id, a.id));
    expect(session!.activity).toMatchObject({ watchdog_observations: [expect.objectContaining({ id: 'd'.repeat(32) })] });
    expect(await watchdogs.activity(a.id, a.token, report)).toMatchObject({ watchdog_observation_v1: true });
    expect(await row()).toEqual(first);
  });
  it('backs off repeated capacity failures', async () => {
    const a = await agent('codex'),
      w = await enable(a);
    await watchdogs.activity(a.id, a.token, {
      last_progress_at: new Date().toISOString(),
      failure: 'capacity',
    });
    const at = (await watchdogs.get(w.id)).next_wake_at!;
    await service.tick(new Date(at));
    const [run] = await runs(scheduleIds[0]!);
    // The wake met the limit before it was accepted. An accepted one is never repeated (scheduled-owner unit tests).
    await owner.patch('agentBusMessages', run!.messageId!, { status: 'ambiguous', lastErrorCode: 'schedule_capacity' });
    await service.tick(new Date(at));
    const backoff = await watchdogs.get(w.id);
    expect(backoff.recovery_status).toBe('capacity_wait');
    expect(Date.parse(backoff.next_wake_at!)).toBeGreaterThanOrEqual(Date.parse(at) + 300000);
    await service.tick(new Date(backoff.next_wake_at!));
    expect((await watchdogs.get(w.id)).recovery_count).toBe(2);
    expect((await watchdogs.get(w.id)).last_wake_at).toBeNull();
  });
  it('protects questions; wrapper heartbeat is not progress', async () => {
    const a = await agent('codex'),
      w = await enable(a),
      now = new Date().toISOString();
    const id = randomUUID();
    await db.insert(agentPrompts).values({ id, sessionId: a.id, questionEnc: 'test', createdAt: now });
    const [prompt] = await db.select().from(agentPrompts).where(eq(agentPrompts.id, id));
    await owner.change((context) => context.draft.upsert('agentPrompts', prompt!));
    expect((await watchdogs.snapshot(a.id, a.token)).progress_timeout_seconds).toBeNull();
    await bus.heartbeatSession(a.id, a.token, {});
    expect((await watchdogs.get(w.id)).last_progress_at).toBe(w.last_progress_at);
  });
  it('deadline cancels pending recovery and preserves accepted work', async () => {
    const a = await agent('codex'),
      w = await enable(a, { duration_seconds: 60 });
    await watchdogs.activity(a.id, a.token, { last_progress_at: new Date().toISOString(), failure: 'crash' });
    await watchdogs.tick(new Date(Date.parse(w.deadline_at) + 1));
    expect((await watchdogs.get(w.id)).status).toBe('expired');
    await service.tick(new Date(Date.now() + 3600000));
    expect(await runs(scheduleIds[0]!)).toHaveLength(0);
  });
  it('STOP and permanent provider errors end recovery; rejects revoked bridges and stale hooks', async () => {
    const a = await agent('codex'),
      w = await enable(a);
    await expect(watchdogs.snapshot(a.id, 'wrong')).rejects.toMatchObject({
      code: 'watchdog_bridge_invalid',
    });
    expect(
      await watchdogs.activity(a.id, a.token, {
        last_progress_at: new Date().toISOString(),
        failure: 'user_stop',
        native_session_id: randomUUID(),
      }),
    ).toEqual({ ignored: true });
    await watchdogs.activity(a.id, a.token, {
      last_progress_at: new Date().toISOString(),
      failure: 'user_stop',
    });
    expect((await watchdogs.get(w.id)).status).toBe('disabled');
    const second = await enable(a, { task_key: 'second' });
    await watchdogs.activity(a.id, a.token, {
      last_progress_at: new Date().toISOString(),
      failure: 'blocked',
    });
    expect((await watchdogs.get(second.id)).status).toBe('blocked');
  });
  it('engine suspension blocks recovery', async () => {
    const a = await agent('codex'),
      w = await enable(a);
    await owner.setting('codex_engine_disabled', '1');
    await watchdogs.tick();
    expect((await watchdogs.get(w.id)).last_error).toBe('target_unavailable');
  });
  it('requires compatible wrappers and fences superseded session bridges', async () => {
    const a = await agent('codex');
    await owner.patch('agentSessions', a.id, { adapterCapabilities: { execution_contract_version: 2 } });
    await expect(enable(a)).rejects.toMatchObject({ code: 'adapter_upgrade_required' });
    await owner.patch('agentSessions', a.id, { adapterCapabilities: { execution_contract_version: 2, watchdog_protocol_version: 1 } });
    await enable(a);
    await owner.patch('agentBusAddresses', a.address.id, { currentSessionId: randomUUID() });
    await expect(watchdogs.snapshot(a.id, a.token)).rejects.toMatchObject({ code: 'watchdog_binding_stale' });
  });
  it('replays versioned updates without extending deadlines or dropping finish instructions', async () => {
    const a = await agent('codex'),
      w = await enable(a);
    const patch = { version: w.version, continuation: 'Updated acceptance criteria' };
    const updated = await enable(a, patch),
      repeated = await enable(a, patch);
    expect(repeated.version).toBe(updated.version);
    expect(repeated.deadline_at).toBe(updated.deadline_at);
    const [schedule] = await db.select().from(agentSchedules).where(eq(agentSchedules.id, scheduleIds[0]!));
    expect(decrypt(schedule!.promptEnc, keyring)).toContain('watchdog_finish');
  });
  async function queued(a: Awaited<ReturnType<typeof agent>>) {
    const w = await enable(a);
    await watchdogs.activity(a.id, a.token, {
      last_progress_at: new Date().toISOString(),
      failure: 'capacity',
    });
    await service.tick(new Date((await watchdogs.get(w.id)).next_wake_at!));
    const [run] = await runs(scheduleIds[0]!);
    await owner.patch('agentBusMessages', run!.messageId!, { nextAttemptAt: new Date().toISOString() });
    return { w, run: run! };
  }
  it('rejects durable recovery acceptance after a clean finish', async () => {
    const a = await agent('codex'), { w, run } = await queued(a), claim = randomUUID();
    expect(await bus.claimForSession(a.id, a.token, claim)).toBeTruthy();
    await bus.finishSession(a.id, a.token, 'completed');
    await expect(bus.acknowledgeSessionDelivery(a.id, a.token, run.messageId!, { claimId: claim, outcome: 'accepted' })).rejects.toThrow();
    expect((await watchdogs.get(w.id)).status).toBe('disabled');
    await settlesUnaccepted(a, run.messageId!);
  });
  it('drops a wake handed back after its watchdog stopped, so later mail still arrives', async () => {
    const sender = await agent('claude'), a = await agent('codex'), { run } = await queued(a), claim = randomUUID();
    expect(await bus.claimForSession(a.id, a.token, claim)).toBeTruthy();
    await watchdogs.activity(a.id, a.token, { last_progress_at: new Date().toISOString(), failure: 'user_stop' });
    await bus.acknowledgeSessionDelivery(a.id, a.token, run.messageId!, { claimId: claim, outcome: 'retry' });
    expect((await db.select().from(agentBusMessages).where(eq(agentBusMessages.id, run.messageId!)))[0]!.status).toBe('canceled');
    const sent = await bus.sendMessage(sender.id, sender.token, { to: a.address.address, content: 'next', clientMessageId: randomUUID() });
    expect((await bus.claimForSession(a.id, a.token, randomUUID()))?.message_id).toBe((sent.message as { id: string }).id);
  });
  it('fences deadline between claim and durable acceptance', async () => {
    const a = await agent('codex'),
      { w, run } = await queued(a),
      claim = randomUUID();
    const delivery = await bus.claimForSession(a.id, a.token, claim);
    expect(delivery?.target.watchdog_native_session_id).toBe(w.native_session_id);
    await owner.patch('agentWatchdogs', w.id, { deadlineAt: new Date(Date.now() - 1000).toISOString() });
    await expect(
      bus.acknowledgeSessionDelivery(a.id, a.token, run.messageId!, { claimId: claim, outcome: 'accepted' }),
    ).rejects.toMatchObject({ code: 'watchdog_recovery_unavailable' });
    await watchdogs.tick();
    expect((await watchdogs.get(w.id)).status).toBe('expired');
    await settlesUnaccepted(a, run.messageId!);
  });
  it('keeps accepted recovery work running at expiry and accepts its final receipt', async () => {
    const a = await agent('codex'),
      { w, run } = await queued(a),
      claim = randomUUID();
    await bus.claimForSession(a.id, a.token, claim);
    await bus.acknowledgeSessionDelivery(a.id, a.token, run.messageId!, {
      claimId: claim,
      outcome: 'accepted',
    });
    expect((await watchdogs.get(w.id)).last_wake_at).not.toBeNull();
    await watchdogs.tick(new Date(Date.parse(w.deadline_at) + 1));
    expect(
      (await db.select().from(agentBusMessages).where(eq(agentBusMessages.id, run.messageId!)))[0]!.status,
    ).toBe('accepted');
    await bus.acknowledgeSessionDelivery(a.id, a.token, run.messageId!, {
      claimId: claim,
      outcome: 'completed',
      taskResult: { status: 'succeeded', summary: 'finished after protection expiry' },
    });
    await service.tick();
    expect((await runs(scheduleIds[0]!))[0]!.status).toBe('completed');
  });
  it('stops capacity recovery when the user closes the original session', async () => {
    const a = await agent('codex'),
      w = await enable(a);
    await watchdogs.activity(a.id, a.token, {
      last_progress_at: new Date().toISOString(),
      failure: 'capacity',
    });
    await owner.patch('agentSessions', a.id, { closeRequestedAt: new Date().toISOString() });
    await watchdogs.tick();
    expect((await watchdogs.get(w.id)).status).toBe('disabled');
  });

  it('ends protection when the original accepted task has an explicit outcome', async () => {
    const sender = await agent('claude'),
      a = await agent('codex');
    const sent = await bus.sendMessage(sender.id, sender.token, {
      to: a.address.address,
      content: 'authorized task',
      kind: 'request',
      clientMessageId: randomUUID(),
    });
    const id = String((sent.message as Record<string, unknown>).id),
      claim = randomUUID();
    await bus.claimForSession(a.id, a.token, claim);
    await bus.acknowledgeSessionDelivery(a.id, a.token, id, { claimId: claim, outcome: 'accepted' });
    const w = await enable(a);
    await bus.acknowledgeSessionDelivery(a.id, a.token, id, {
      claimId: claim,
      outcome: 'completed',
      taskResult: { status: 'succeeded', summary: 'verified' },
    });
    await watchdogs.tick();
    expect((await watchdogs.get(w.id)).status).toBe('completed');
  });
});
