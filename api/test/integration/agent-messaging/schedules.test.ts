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
  agentSchedules,
  agentScheduleRuns,
  agentSessions,
  hostDaemons,
  hosts,
  versions,
} from '../../../src/db/schema.js';
import { AgentMessagingService } from '../../../src/services/agent-messaging.js';
import { SchedulesService } from '../../../src/services/schedules.js';
import { decrypt } from '../../../src/security/secret-box.js';
import { getTestDb, type TestDb } from '../../helpers/test-db.js';
import { messagingOwner, type MessagingOwner } from '../../helpers/messaging-owner.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';
import type { Engine } from '../../../src/util/engine.js';
import { markPersistentHost } from '../../helpers/persistent-host.js';
const handle = await getTestDb();
describe.skipIf(!handle)('durable Wake/Cron schedules on MySQL', { timeout: 120000 }, () => {
  const db = handle?.db as TestDb,
    keyring = testKeyring();
  let owner: MessagingOwner, service: SchedulesService, bus: AgentMessagingService, host: typeof hosts.$inferSelect;
  const addressIds: string[] = [],
    sessionIds: string[] = [],
    scheduleIds: string[] = [];
  const flags = [
    'api_disabled',
    'agent_messaging_enabled',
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
      fqdn: 'ztest-schedules.example',
      apiKey: 'e'.repeat(64),
      status: 'active',
      secure: 1,
      engines: 'codex,claude,grok,kimi',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    host = (await db.select().from(hosts).where(eq(hosts.fqdn, 'ztest-schedules.example')))[0]!;
  });
  beforeEach(async () => {
    await markPersistentHost(db, host.id, 'ztest-schedules');
    owner = await messagingOwner(db);
    bus = owner.connect(new AgentMessagingService(owner.db, loadTestEnv(), keyring));
    service = new SchedulesService(owner.db, keyring);
  });
  afterEach(async () => {
    owner.close();
    if (scheduleIds.length) {
      await db.delete(agentScheduleRuns).where(inArray(agentScheduleRuns.scheduleId, scheduleIds));
      await db.delete(agentSchedules).where(inArray(agentSchedules.id, scheduleIds));
    }
    if (addressIds.length) {
      await db.delete(agentTaskResults).where(inArray(agentTaskResults.messageId, (await db.select({id:agentBusMessages.id}).from(agentBusMessages).where(inArray(agentBusMessages.targetAddressId,addressIds))).map(r=>r.id)));
      await db.delete(agentFreshStartGrants).where(inArray(agentFreshStartGrants.targetAddressId,addressIds));
      await db.delete(agentBusMessages).where(inArray(agentBusMessages.targetAddressId, addressIds));
      await db.delete(agentBusConversations).where(inArray(agentBusConversations.addressBId, addressIds));
      await db.delete(agentBusAddresses).where(inArray(agentBusAddresses.id, addressIds));
    }
    if (host) await db.delete(agentBusRelays).where(eq(agentBusRelays.hostId, host.id));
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
  async function agent(engine: Engine) {
    const id = randomUUID(),
      token = randomBytes(32).toString('base64url');
    sessionIds.push(id);
    const result = await bus.registerSession(host, {
      engine,
      username: 'ztest-schedules',
      cwd: '/tmp/ztest-schedules',
      sessionId: id,
      bridgeToken: token,
      invocationKind: 'interactive',
      upstreamSessionId: randomUUID(),
      continuity: 'native',
      adapterProtocol: 'cxx-agent-listen-v1',
      adapterCapabilities: { execution_contract_version: 2 },
    });
    const address = result.address as { id: string; address: string };
    addressIds.push(address.id);
    return { id, token, address };
  }
  const withoutDaemon = () => owner.change((context) => {
    context.draft.remove('hostDaemons', host.id);
    context.write((tx) => tx.delete(hostDaemons).where(eq(hostDaemons.hostId, host.id)));
  });
  async function create(target: string, persistent = true) {
    const value = await service.create(
      {
        name: 'Continue',
        target,
        prompt: 'continue task',
        kind: 'interval',
        interval_minutes: 1,
        persistent,
        ...(persistent ? { progress_timeout_seconds: 60 } : {}),
      },
      'host:fixture',
    );
    scheduleIds.push(value.schedule.id);
    return value.schedule;
  }
  async function runs(id: string) {
    return db.select().from(agentScheduleRuns).where(eq(agentScheduleRuns.scheduleId, id));
  }
  const due = () => new Date(Date.now() + 120000);
  it('CRUD preserves prompt encryption and rejects conflicting edits', async () => {
    const target = await agent('codex'),
      schedule = await create(target.address.address);
    const [row] = await db.select().from(agentSchedules).where(eq(agentSchedules.id, schedule.id));
    expect(row!.promptEnc).not.toContain('continue task');
    expect(decrypt(row!.promptEnc, keyring)).toBe('continue task');
    const edited = await service.update({ id: schedule.id, version: 1, name: 'Changed' }, 'host:other');
    expect(edited.schedule.name).toBe('Changed');
    expect(edited.schedule.updated_by).toBe('host:other');
    await expect(
      service.update({ id: schedule.id, version: 1, name: 'Stale' }, 'host:other'),
    ).rejects.toMatchObject({ code: 'schedule_version_conflict' });
    await service.remove({ id: schedule.id, version: 2 }, 'host:other');
    await expect(service.get(schedule.id)).rejects.toMatchObject({ code: 'schedule_not_found' });
  });
  it.each(['codex', 'claude', 'grok', 'kimi'] as const)(
    'dispatches persistent %s work once across concurrent ticks with a native target',
    async (engine) => {
      const target = await agent(engine),
        schedule = await create(target.address.address);
      await bus.finishSession(target.id, target.token, 'completed');
      const now = due();
      await Promise.all([service.tick(now), service.tick(now)]);
      const values = await runs(schedule.id);
      expect(values).toHaveLength(1);
      const [message] = await db
        .select()
        .from(agentBusMessages)
        .where(eq(agentBusMessages.id, values[0]!.messageId!));
      expect(message).toMatchObject({
        kind: 'schedule',
        sourceEngine: 'server',
        targetEngine: engine,
        status: 'queued',
      });
      const [row] = await db
        .select()
        .from(agentBusAddresses)
        .where(eq(agentBusAddresses.id, target.address.id));
      expect(row!.lastUpstreamSessionId).toBeTruthy();
      await owner.patch('agentBusMessages', message!.id, { nextAttemptAt: new Date().toISOString() });
      const relay = await bus.registerRelay(host, {
        username: 'ztest-schedules',
        instanceId: randomUUID(),
        wrapperVersion: 'test',
        capabilities: { execution_contract_version: 2 },
      });
      const delivery = await bus.claimForRelay(
        String(relay.relay_id),
        String(relay.relay_token),
        randomUUID(),
      );
      expect(delivery).toMatchObject({
        kind: 'schedule',
        target: {
          engine,
          upstream_session_id: row!.lastUpstreamSessionId,
          schedule_persistent: true,
          progress_timeout_seconds: 60,
        },
      });

      await service.tick(new Date(now.getTime() + 600000));
      expect(await runs(schedule.id)).toHaveLength(1);
    },
  );
  // docs/host-runtime-policy.md: resuming dormant agents is remote execution and exists only on persistent hosts.
  it('refuses user relays and persistent schedules on a normal host, then admits them once the host is persistent', async () => {
    const target = await agent('codex');
    const relay = await bus.registerRelay(host, { username: 'ztest-schedules', instanceId: randomUUID(), wrapperVersion: 'test', capabilities: { execution_contract_version: 2 } });
    await withoutDaemon();
    try {
      await expect(bus.registerRelay(host, { username: 'ztest-schedules', instanceId: randomUUID(), wrapperVersion: 'test', capabilities: { execution_contract_version: 2 } }))
        .rejects.toMatchObject({ code: 'agent_messaging_relay_not_persistent', status: 503 });
      // An already registered relay is cut off on its next heartbeat and claim.
      await expect(bus.heartbeatRelay(String(relay.relay_id), String(relay.relay_token))).rejects.toMatchObject({ code: 'agent_messaging_relay_not_persistent' });
      await expect(bus.claimForRelay(String(relay.relay_id), String(relay.relay_token), randomUUID())).rejects.toMatchObject({ code: 'agent_messaging_relay_not_persistent' });
      await expect(create(target.address.address)).rejects.toMatchObject({ code: 'schedule_host_not_persistent' });
      // An ordinary schedule needs no resume and stays allowed.
      await create(target.address.address, false);
      // Persistence belongs to the daemon's account: another user on that persistent host is a normal user
      // (feedback d69d6e38).
      await owner.persistentUser(host.id, 'someone-else');
      await expect(bus.registerRelay(host, { username: 'ztest-schedules', instanceId: randomUUID(), wrapperVersion: 'test', capabilities: { execution_contract_version: 2 } }))
        .rejects.toMatchObject({ code: 'agent_messaging_relay_not_persistent' });
      await expect(bus.heartbeatRelay(String(relay.relay_id), String(relay.relay_token))).rejects.toMatchObject({ code: 'agent_messaging_relay_not_persistent' });
      await expect(create(target.address.address)).rejects.toMatchObject({ code: 'schedule_host_not_persistent' });
      await withoutDaemon();
      // A persistent host whose remote starts expired is not persistent either.
      await owner.persistentUser(host.id, 'root');
      await owner.patch('hostDaemons', host.id, { settings: { enabled: true, expires_at: '2020-01-01T00:00:00.000Z', username: 'root', default_cwd: '', max_parallel: 8, idle_minutes: 60, question_minutes: 1440 } });
      await expect(create(target.address.address)).rejects.toMatchObject({ code: 'schedule_host_not_persistent' });
    } finally {
      await owner.persistentUser(host.id, 'ztest-schedules');
    }
    await expect(bus.heartbeatRelay(String(relay.relay_id), String(relay.relay_token))).resolves.toMatchObject({ enabled: true });
    await create(target.address.address);
  });
  it('blocks an existing persistent schedule once its host is no longer persistent, without queuing work', async () => {
    const target = await agent('claude'),
      schedule = await create(target.address.address);
    await bus.finishSession(target.id, target.token, 'completed');
    await withoutDaemon();
    try {
      await service.tick(due());
      const [run] = await runs(schedule.id);
      expect(run).toMatchObject({ status: 'blocked', lastError: 'schedule_host_not_persistent', messageId: null });
      // The list carries the newest run, so the console can flag a wake-up that keeps stopping on its configuration.
      const listed = (await service.list()).schedules.find((row) => row.id === schedule.id);
      expect(listed?.last_run).toEqual({ status: 'blocked', reason: 'schedule_host_not_persistent', at: run!.dueAt });
      // It is stuck until the host changes: flagged on its row and counted over the whole list, whatever the page (D-12).
      expect(listed?.needs_operator).toBe(true);
      const page = await service.list({ limit: 1 });
      expect(page.needs_operator).toBeGreaterThanOrEqual(1);
      expect(page.needs_operator).toBe((await service.list({ limit: 200 })).schedules.filter((row) => row.needs_operator).length);
      expect(await db.select().from(agentBusMessages).where(eq(agentBusMessages.targetAddressId, target.address.id))).toHaveLength(0);
    } finally {
      await owner.persistentUser(host.id, 'ztest-schedules');
    }
  });
  it('regular schedules wait instead of resuming an ended session', async () => {
    const target = await agent('claude'),
      schedule = await create(target.address.address, false);
    await bus.finishSession(target.id, target.token, 'completed');
    await service.tick(due());
    expect((await runs(schedule.id))[0]).toMatchObject({ status: 'waiting', messageId: null });
  });
  it('recovers ambiguous failures after the interval and blocks missing transcripts', async () => {
    const target = await agent('grok'),
      schedule = await create(target.address.address);
    await bus.finishSession(target.id, target.token, 'completed');
    const now = due();
    await service.tick(now);
    const [run] = await runs(schedule.id);
    await owner.patch('agentBusMessages', run!.messageId!, { status: 'ambiguous', lastErrorCode: 'native_outcome_ambiguous' });
    await service.tick(now);
    expect((await runs(schedule.id))[0]!.status).toBe('recovering');
    await service.tick(new Date(now.getTime() + 59000));
    expect((await runs(schedule.id))[0]!.recoveryCount).toBe(0);
    await service.tick(new Date(now.getTime() + 72000));
    expect((await runs(schedule.id))[0]!.recoveryCount).toBe(1);
    await owner.patch('agentBusMessages', run!.messageId!, { status: 'dead', lastErrorCode: 'schedule_transcript_missing' });
    await service.tick(now);
    expect((await runs(schedule.id))[0]!.status).toBe('blocked');
  });
  it.each(['queued', 'leased'])('pause cancels %s work before acceptance', async (status) => {
    const target = await agent('codex'),
      schedule = await create(target.address.address);
    await bus.finishSession(target.id, target.token, 'completed');
    await service.tick(due());
    const [run] = await runs(schedule.id);
    await owner.patch('agentBusMessages', run!.messageId!, { status });
    await service.update({ id: schedule.id, version: 1, enabled: false }, 'admin:1');
    const [message] = await db
      .select()
      .from(agentBusMessages)
      .where(eq(agentBusMessages.id, run!.messageId!));
    expect(message!.status).toBe('canceled');
    expect((await runs(schedule.id))[0]!.status).toBe('canceled');
  });
  it('answers the polled session policy from memory', async () => {
    const target = await agent('codex');
    await create(target.address.address);
    const query = vi.spyOn(handle!.pool, 'query');
    const execute = vi.spyOn(handle!.pool, 'execute');
    try {
      expect(await service.sessionPolicy(target.id, target.token)).toMatchObject({ progress_timeout_seconds: null });
      expect(query.mock.calls.length + execute.mock.calls.length).toBe(0);
    } finally {
      query.mockRestore();
      execute.mockRestore();
    }
    await expect(service.sessionPolicy(target.id, 'wrong-token')).rejects.toMatchObject({ code: 'schedule_bridge_invalid' });
  });
  it('running recovery keeps its timeout snapshot; pausing protects accepted work', async () => {
    const target = await agent('codex'),
      schedule = await create(target.address.address);
    const now = due();
    await service.tick(now);
    expect(await service.sessionPolicy(target.id, target.token)).toMatchObject({
      progress_timeout_seconds: null,
    });
    const [run] = await runs(schedule.id);
    await owner.patch('agentBusMessages', run!.messageId!, { status: 'accepted' });
    await service.update(
      { id: schedule.id, version: 1, persistent: false, progress_timeout_seconds: null },
      'admin:1',
    );
    expect(await service.sessionPolicy(target.id, target.token)).toMatchObject({
      progress_timeout_seconds: 60,
    });
    await service.update({ id: schedule.id, version: 2, enabled: false }, 'admin:1');
    expect(await service.sessionPolicy(target.id, target.token)).toMatchObject({
      progress_timeout_seconds: null,
    });
    const [message] = await db
      .select()
      .from(agentBusMessages)
      .where(eq(agentBusMessages.id, run!.messageId!));
    expect(message!.status).toBe('accepted');
    await owner.patch('agentBusMessages', run!.messageId!, { status: 'ambiguous' });
    await service.tick(new Date(now.getTime() + 600000));
    expect((await runs(schedule.id))[0]).toMatchObject({ status: 'canceled', recoveryCount: 0 });
  });
  it('kill switch and engine suspension retain waiting work', async () => {
    const target = await agent('codex'),
      schedule = await create(target.address.address);
    await owner.setting('api_disabled', '1');
    await service.tick(due());
    expect(await runs(schedule.id)).toHaveLength(0);
    await owner.setting('api_disabled', '0');
    await owner.setting('codex_engine_disabled', '1');
    await service.tick(due());
    expect((await runs(schedule.id))[0]).toMatchObject({ status: 'waiting', messageId: null });
  });
  it('timeout policy needs current bridge, active work and enabled opt-in', async () => {
    const target = await agent('codex'),
      schedule = await create(target.address.address);
    expect(await service.sessionPolicy(target.id, target.token)).toMatchObject({
      progress_timeout_seconds: null,
    });
    await owner.patch('agentSessions', target.id, { activeTurnId: 'working' });
    expect(await service.sessionPolicy(target.id, target.token)).toMatchObject({
      progress_timeout_seconds: 60,
    });
    await service.update({ id: schedule.id, version: 1, enabled: false }, 'host:other');
    expect(await service.sessionPolicy(target.id, target.token)).toMatchObject({
      progress_timeout_seconds: null,
    });
    await expect(service.sessionPolicy(target.id, 'invalid')).rejects.toMatchObject({
      code: 'schedule_bridge_invalid',
    });
  });
  it.each(['codex','claude','grok','kimi'] as const)('stores encrypted %s outcomes idempotently, with an atomic peer reply', async engine => {
    const sender=await agent(engine), target=await agent(engine);
    const sent=await bus.sendMessage(sender.id,sender.token,{to:target.address.address,content:'check fixture',kind:'request',clientMessageId:randomUUID()});
    const messageId=String((sent.message as Record<string,unknown>).id), claimId=randomUUID();
    const delivery=await bus.claimForSession(target.id,target.token,claimId);
    expect(delivery).toMatchObject({message_id:messageId,work_kind:'request',execution_contract_version:2});
    const report={status:'succeeded' as const,summary:'Fixture check passed',evidence:[{description:'checked fixture',reference:'/tmp/fixture'}]};
    await expect(bus.acknowledgeSessionDelivery(target.id,target.token,messageId,{claimId,outcome:'completed',taskResult:report})).rejects.toMatchObject({code:'agent_task_result_not_accepted'});
    await bus.acknowledgeSessionDelivery(target.id,target.token,messageId,{claimId,outcome:'accepted'});
    const input={claimId,taskResult:report,content:'Fixture checked',clientMessageId:randomUUID()};
    await bus.replyMessage(target.id,target.token,messageId,input);
    const completedAt = '2026-01-01T00:00:00.000Z';
    await owner.patch('agentBusMessages', messageId, { completedAt });
    await bus.replyMessage(target.id,target.token,messageId,input);
    const [message]=await db.select().from(agentBusMessages).where(eq(agentBusMessages.id,messageId));
    expect(message).toMatchObject({status:'completed',taskResultStatus:'succeeded'});
    expect(message!.completedAt).toBe(completedAt);
    const rows=await db.select().from(agentTaskResults).where(eq(agentTaskResults.messageId,messageId));
    expect(rows).toHaveLength(1); expect(rows[0]!.bodyEnc).not.toContain(report.summary);
    expect(JSON.parse(decrypt(rows[0]!.bodyEnc,keyring))).toEqual(report);
    await expect(bus.acknowledgeSessionDelivery(target.id,target.token,messageId,{claimId,outcome:'completed',taskResult:{...report,status:'failed'}})).rejects.toMatchObject({code:'agent_task_result_conflict'});
    await expect(bus.acknowledgeSessionDelivery(target.id,target.token,messageId,{claimId:randomUUID(),outcome:'completed',taskResult:report})).rejects.toMatchObject({code:'agent_messaging_lease_lost'});
  });
  it('keeps work queued for legacy adapters and accepts informational traffic',async()=>{
    const sender=await agent('codex'),target=await agent('claude');
    await bus.heartbeatSession(target.id,target.token,{adapterCapabilities:{listen:true},receiveCapable:true});
    const sent=await bus.sendMessage(sender.id,sender.token,{to:target.address.address,content:'legacy upgrade required',kind:'request',clientMessageId:randomUUID()});
    expect(await bus.claimForSession(target.id,target.token,randomUUID())).toBeNull();
    const [row]=await db.select().from(agentBusMessages).where(eq(agentBusMessages.id,String((sent.message as Record<string,unknown>).id)));
    expect(row!.lastErrorCode).toBe('adapter_upgrade_required');
  });
  it('consumes one operator grant for ordinary missing transcripts and rejects wakes',async()=>{
    const sender=await agent('codex'),target=await agent('grok');
    const sent=await bus.sendMessage(sender.id,sender.token,{to:target.address.address,content:'ordinary task',kind:'request',clientMessageId:randomUUID()});
    const messageId=String((sent.message as Record<string,unknown>).id),claimId=randomUUID();
    await bus.claimForSession(target.id,target.token,claimId);
    await bus.acknowledgeSessionDelivery(target.id,target.token,messageId,{claimId,outcome:'dead',errorCode:'native_transcript_missing'});
    // The operator can approve recovery after the original queue TTL elapsed.
    await owner.patch('agentBusMessages', messageId, { expiresAt: '2026-01-01T00:00:00.000Z', attempts: 12 });
    await expect(bus.approveMessageFreshStart(messageId,2,'Operator requests replacement','host:fixture')).rejects.toMatchObject({code:'agent_execution_version_conflict'});
    await bus.approveMessageFreshStart(messageId,1,'Operator requests replacement','host:fixture');
    await bus.approveMessageFreshStart(messageId,1,'Operator requests replacement','host:fixture');
    expect(await bus.claimForSession(target.id,target.token,randomUUID())).toBeNull();
    await bus.finishSession(target.id,target.token,'completed');
    const relay=await bus.registerRelay(host,{username:'ztest-schedules',instanceId:randomUUID(),wrapperVersion:'test',capabilities:{execution_contract_version:2}});
    const nextClaim=randomUUID();
    const replacement=await bus.claimForRelay(String(relay.relay_id),String(relay.relay_token),nextClaim);
    expect(replacement?.target.fresh_start_approved).toBe(true);
    await bus.acknowledgeRelayDelivery(String(relay.relay_id),String(relay.relay_token),messageId,{claimId:nextClaim,outcome:'accepted'});
    const [grant]=await db.select().from(agentFreshStartGrants).where(eq(agentFreshStartGrants.messageId,messageId));
    expect(grant?.consumedClaimId).toBe(nextClaim);
    await bus.acknowledgeRelayDelivery(String(relay.relay_id),String(relay.relay_token),messageId,{claimId:nextClaim,outcome:'dead',errorCode:'native_transcript_missing'});
    await expect(bus.approveMessageFreshStart(messageId,2,'Again','host:fixture')).rejects.toMatchObject({code:'agent_fresh_start_already_granted'});
    const schedule=await create(target.address.address);
    await service.tick(due()); const [run]=await runs(schedule.id);
    await expect(bus.approveMessageFreshStart(run!.messageId!,1,'Fresh wake','host:fixture')).rejects.toThrow();
  });
  it('approves a fresh start for dead work after an owner restart left it out of memory',async()=>{
    const sender=await agent('codex'),target=await agent('grok');
    const sent=await bus.sendMessage(sender.id,sender.token,{to:target.address.address,content:'restarted task',kind:'request',clientMessageId:randomUUID()});
    const messageId=String((sent.message as Record<string,unknown>).id),claimId=randomUUID();
    await bus.claimForSession(target.id,target.token,claimId);
    await bus.acknowledgeSessionDelivery(target.id,target.token,messageId,{claimId,outcome:'dead',errorCode:'native_transcript_missing'});
    await owner.sync();
    expect(owner.snapshot().table('agentBusMessages').get(messageId)).toBeUndefined();
    await bus.approveMessageFreshStart(messageId,1,'Operator requests replacement','host:fixture');
    const [message]=await db.select().from(agentBusMessages).where(eq(agentBusMessages.id,messageId));
    expect(message).toMatchObject({status:'queued',executionVersion:2,lastErrorCode:null});
    expect(owner.snapshot().table('agentBusMessages').get(messageId)?.status).toBe('queued');
    const [grant]=await db.select().from(agentFreshStartGrants).where(eq(agentFreshStartGrants.messageId,messageId));
    expect(grant).toMatchObject({executionVersion:2,consumedClaimId:null});
    // The replacement starts through the host relay, as without the restart.
    await bus.finishSession(target.id,target.token,'completed');
    const relay=await bus.registerRelay(host,{username:'ztest-schedules',instanceId:randomUUID(),wrapperVersion:'test',capabilities:{execution_contract_version:2}});
    const nextClaim=randomUUID();
    const replacement=await bus.claimForRelay(String(relay.relay_id),String(relay.relay_token),nextClaim);
    expect(replacement?.target.fresh_start_approved).toBe(true);
    await bus.acknowledgeRelayDelivery(String(relay.relay_id),String(relay.relay_token),messageId,{claimId:nextClaim,outcome:'accepted'});
    expect((await db.select().from(agentFreshStartGrants).where(eq(agentFreshStartGrants.messageId,messageId)))[0]?.consumedClaimId).toBe(nextClaim);
  });
  it('discards work waiting for a fresh start without a grant, also after an owner restart',async()=>{
    const sender=await agent('codex'),target=await agent('grok');
    const sent=await bus.sendMessage(sender.id,sender.token,{to:target.address.address,content:'unwanted task',kind:'request',clientMessageId:randomUUID()});
    const messageId=String((sent.message as Record<string,unknown>).id),claimId=randomUUID();
    await bus.claimForSession(target.id,target.token,claimId);
    await expect(bus.discardMessageFreshStart(messageId,1,'admin:1')).rejects.toMatchObject({code:'agent_fresh_start_not_blocked'});
    await bus.acknowledgeSessionDelivery(target.id,target.token,messageId,{claimId,outcome:'dead',errorCode:'native_transcript_missing'});
    await owner.sync();
    expect(owner.snapshot().table('agentBusMessages').get(messageId)).toBeUndefined();
    await expect(bus.discardMessageFreshStart(messageId,2,'admin:1')).rejects.toMatchObject({code:'agent_execution_version_conflict'});
    expect(await bus.discardMessageFreshStart(messageId,1,'admin:1')).toMatchObject({message_id:messageId,status:'canceled'});
    // A lost response is safe to retry; approving afterwards is refused.
    expect(await bus.discardMessageFreshStart(messageId,1,'admin:1')).toMatchObject({message_id:messageId,status:'canceled'});
    await expect(bus.approveMessageFreshStart(messageId,1,'Too late','admin:1')).rejects.toMatchObject({code:'agent_fresh_start_not_blocked'});
    const [message]=await db.select().from(agentBusMessages).where(eq(agentBusMessages.id,messageId));
    expect(message).toMatchObject({status:'canceled',lastErrorCode:'native_transcript_missing',executionVersion:1});
    expect(message?.canceledAt).toBeTruthy();
    expect(await db.select().from(agentFreshStartGrants).where(eq(agentFreshStartGrants.messageId,messageId))).toEqual([]);
    await bus.finishSession(target.id,target.token,'completed');
    const relay=await bus.registerRelay(host,{username:'ztest-schedules',instanceId:randomUUID(),wrapperVersion:'test',capabilities:{execution_contract_version:2}});
    expect(await bus.claimForRelay(String(relay.relay_id),String(relay.relay_token),randomUUID())).toBeNull();
  });
  it('pauses the entire schedule when recovery attempts are exhausted and starts a new budget on re-enable',async()=>{
    const target=await agent('codex'),schedule=await create(target.address.address);
    await service.update({id:schedule.id,version:1,max_recovery_attempts:1},'host:fixture');
    await service.tick(due()); const [run]=await runs(schedule.id);
    await owner.patch('agentScheduleRuns', run!.id, {recoveryCount:1});
    await owner.patch('agentBusMessages', run!.messageId!, {status:'ambiguous',lastErrorCode:'schedule_capacity'});
    await service.tick(due());
    const paused=await service.get(schedule.id); expect(paused.schedule).toMatchObject({enabled:false,pause_reason:'recovery_limit_reached'});
    // Stopped for good until an operator enables it again: counted for the Overview's stuck wake-ups (D-12).
    expect((await service.list({ limit: 200 })).schedules.find((row) => row.id === schedule.id)?.needs_operator).toBe(true);
    await service.tick(new Date(Date.now()+86400000)); expect(await runs(schedule.id)).toHaveLength(1);
    await service.update({id:schedule.id,version:paused.schedule.version,enabled:true},'host:fixture');
    await service.tick(due()); expect((await runs(schedule.id)).map(r=>r.recoveryCount).sort()).toEqual([0,1]);
  });

 it('fences a headless result while allowing its accepted child to bind the same target',async()=>{
  const sender=await agent('codex'), target=await agent('claude');
  const sent=await bus.sendMessage(sender.id,sender.token,{to:target.address.address,content:'headless check',kind:'request',clientMessageId:randomUUID()});
  const messageId=String((sent.message as Record<string,unknown>).id);
  await bus.finishSession(target.id,target.token,'completed');
  const relay=await bus.registerRelay(host,{username:'ztest-schedules',instanceId:randomUUID(),wrapperVersion:'test',capabilities:{execution_contract_version:2}}),claimId=randomUUID();
  const delivery=await bus.claimForRelay(String(relay.relay_id),String(relay.relay_token),claimId);
  await bus.acknowledgeRelayDelivery(String(relay.relay_id),String(relay.relay_token),messageId,{claimId,outcome:'accepted'});
  const childId=randomUUID(),token=randomBytes(32).toString('base64url');sessionIds.push(childId);
  const registration={engine:'claude' as const,username:'ztest-schedules',cwd:'/tmp/ztest-schedules',sessionId:childId,bridgeToken:token,invocationKind:'peer_delivery' as const,requestedAddress:target.address.address,expectedBindingGeneration:Number(delivery!.target.binding_generation),upstreamSessionId:String(delivery!.target.upstream_session_id),deliveryMessageId:messageId,deliveryClaimId:claimId,adapterCapabilities:{execution_contract_version:2}};
  await expect(bus.registerSession(host,{...registration,deliveryClaimId:randomUUID()})).rejects.toMatchObject({code:'agent_messaging_lease_lost'});
  await expect(bus.registerSession(host,{...registration,upstreamSessionId:null})).rejects.toMatchObject({code:'agent_fresh_start_not_authorized'});
  await bus.registerSession(host,registration);
  await bus.renewRelayDelivery(String(relay.relay_id),String(relay.relay_token),messageId,claimId);
  await bus.finishSession(childId,token,'completed');
  await bus.replyFromRelayDelivery(String(relay.relay_id),String(relay.relay_token),messageId,{claimId,content:'checked',clientMessageId:randomUUID(),upstreamSessionId:'replacement-native',taskResult:{status:'succeeded',summary:'checked'}});
  const [message]=await db.select().from(agentBusMessages).where(eq(agentBusMessages.id,messageId));
  expect(message).toMatchObject({status:'completed',taskResultStatus:'succeeded',deliverySessionId:childId,targetBindingGeneration:Number(delivery!.target.binding_generation)+1});
  const [address]=await db.select().from(agentBusAddresses).where(eq(agentBusAddresses.id,target.address.id));expect(address!.lastUpstreamSessionId).toBe('replacement-native');
 });

 it('queues one correlated summary for a result-only peer completion, and none for a wake',async()=>{
  const sender=await agent('codex'),target=await agent('claude');
  const sent=await bus.sendMessage(sender.id,sender.token,{to:target.address.address,content:'check fixture',kind:'request',clientMessageId:randomUUID()}),messageId=String((sent.message as Record<string,unknown>).id),claimId=randomUUID();
  await bus.claimForSession(target.id,target.token,claimId);
  await bus.acknowledgeSessionDelivery(target.id,target.token,messageId,{claimId,outcome:'accepted'});
  const report={status:'blocked' as const,summary:'Operator input required'};
  const input={claimId,outcome:'completed' as const,taskResult:report};
  await bus.acknowledgeSessionDelivery(target.id,target.token,messageId,input);
  await bus.acknowledgeSessionDelivery(target.id,target.token,messageId,input);
  const replies=await db.select().from(agentBusMessages).where(eq(agentBusMessages.replyToMessageId,messageId));
  expect(replies).toHaveLength(1);expect(replies[0]).toMatchObject({kind:'reply',status:'queued',targetAddressId:sender.address.id});
  expect(decrypt(replies[0]!.contentEnc,keyring)).toBe(report.summary);
  const schedule=await create(target.address.address);await service.tick(due());const [run]=await runs(schedule.id);
  await owner.patch('agentBusMessages', run!.messageId!, {nextAttemptAt:new Date().toISOString()});
  const wakeClaim=randomUUID();await bus.claimForSession(target.id,target.token,wakeClaim);
  await bus.acknowledgeSessionDelivery(target.id,target.token,run!.messageId!,{claimId:wakeClaim,outcome:'accepted'});
  await bus.acknowledgeSessionDelivery(target.id,target.token,run!.messageId!,{claimId:wakeClaim,outcome:'completed',taskResult:{status:'failed',summary:'Fixture domain failure'}});
  expect(await db.select().from(agentBusMessages).where(eq(agentBusMessages.replyToMessageId,run!.messageId!))).toHaveLength(0);
  await service.tick(due());expect((await runs(schedule.id))[0]).toMatchObject({status:'completed',recoveryCount:0});
 });


 describe('stale wake-up sweep (24 h rule)', () => {
  const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
  async function gone(target: { id: string; address: { id: string } }, hours: number) {
    await owner.patch('agentSessions', target.id, { endedAt: ago(hours), bridgeExpiresAt: ago(hours) });
    await owner.patch('agentBusAddresses', target.address.id, { lastSeenAt: ago(hours) });
  }
  const row = async (id: string) => (await db.select().from(agentSchedules).where(eq(agentSchedules.id, id)))[0]!;
  async function once(target: string) {
    const value = await service.create({ name: 'Once', target, prompt: 'go', kind: 'once', at: new Date(Date.now() + 120_000).toISOString() }, 'host:fixture');
    scheduleIds.push(value.schedule.id);
    return value.schedule;
  }
  it('pauses a recurring wake-up 24 h after its agent ended, cancels waiting work, and is idempotent', async () => {
    const target = await agent('codex'), schedule = await create(target.address.address, false);
    await service.tick(due());
    expect((await runs(schedule.id)).length).toBe(1);
    await gone(target, 23);
    expect(await service.sweepStale()).toEqual([]);
    expect((await row(schedule.id)).enabled).toBe(1);
    await gone(target, 25);
    expect(await service.sweepStale()).toEqual([{ id: schedule.id, action: 'paused_agent_gone' }]);
    expect(await row(schedule.id)).toMatchObject({ enabled: 0, pauseReason: 'agent_gone', version: 2 });
    expect((await runs(schedule.id)).every((run) => run.status === 'canceled')).toBe(true);
    expect(await service.sweepStale()).toEqual([]);
  });
  it('leaves a persistent wake-up alone while its address exists, but pauses it once archived', async () => {
    const target = await agent('claude'), schedule = await create(target.address.address, true);
    await gone(target, 30);
    expect(await service.sweepStale()).toEqual([]);
    await owner.patch('agentBusAddresses', target.address.id, { archivedAt: ago(30) });
    expect(await service.sweepStale()).toEqual([{ id: schedule.id, action: 'paused_agent_gone' }]);
    expect((await row(schedule.id)).pauseReason).toBe('agent_gone');
  });
  it('keeps a persistent one-shot whose wake waits for an agent dormant for days, but deletes an ordinary one', async () => {
    const target = await agent('claude'), plain = await once(target.address.address);
    const persistent = (await service.create({ name: 'Resume', target: target.address.address, prompt: 'go', kind: 'once', at: new Date(Date.now() + 120_000).toISOString(), persistent: true, progress_timeout_seconds: 600 }, 'host:fixture')).schedule;
    scheduleIds.push(persistent.id);
    await service.tick(due());
    expect((await runs(plain.id)).length).toBe(1);
    expect((await runs(persistent.id)).length).toBe(1);
    await gone(target, 72);
    expect(await service.sweepStale()).toEqual([{ id: plain.id, action: 'expired' }]);
    expect(await row(persistent.id)).toMatchObject({ enabled: 1, deletedAt: null });
  });
  it('deletes a fired one-shot after 24 h, keeps a fresh one, and never touches an unfired one with a live agent', async () => {
    const target = await agent('grok'), fired = await once(target.address.address), fresh = await once(target.address.address), waiting = await once(target.address.address);
    await owner.patch('agentSchedules', fired.id, { nextDueAt: null, updatedAt: ago(26) });
    await owner.patch('agentSchedules', fresh.id, { nextDueAt: null, updatedAt: ago(1) });
    expect(await service.sweepStale()).toEqual([{ id: fired.id, action: 'expired' }]);
    await expect(service.get(fired.id)).rejects.toMatchObject({ code: 'schedule_not_found' });
    expect((await row(fresh.id)).deletedAt).toBeNull();
    expect((await row(waiting.id)).enabled).toBe(1);
  });
 });

});
