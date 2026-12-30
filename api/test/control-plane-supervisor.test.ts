import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { supervisorFixture } from './helpers/supervisor.js';
import { mutateOwnerState } from '../src/control-plane/state/runtime.js';
import { stageUpdate } from '../src/control-plane/state/rows.js';
import { watchdogPolicy } from '../src/control-plane/streams/policies.js';
import { WatchdogsService } from '../src/services/watchdogs.js';
import { watchdogProgressAt } from '../src/control-plane/progress.js';
import { tickOwnedSchedules } from '../src/services/schedules/owner.js';
import { recoveryBudget } from '../src/services/agent-supervisor/policy.js';
import { OwnerStateSnapshot } from '../src/control-plane/state/store.js';
import { decrypt } from '../src/security/secret-box.js';
import { stageOwnerLiveness } from '../src/control-plane/state/session-abandonment.js';
import { stageSessionFinish } from '../src/control-plane/state/session-lifecycle.js';
import { loadTestEnv } from './helpers/test-keyring.js';
import { stagePortalEvent } from '../src/control-plane/state/portal-events.js';
import { stageSupervisorAttention, supervisorNoticeSubject } from '../src/services/agent-supervisor/notices.js';
import { newQueuedMessage } from '../src/services/agent-messaging/views.js';

const closers: Array<() => void> = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
});
function fixture(engine = 'codex') {
  const f = supervisorFixture(engine);
  closers.push(f.close);
  return f;
}
async function patch(
  f: ReturnType<typeof fixture>,
  table: 'agentWorkStates' | 'agentSessions' | 'agentWatchdogs' | 'agentScheduleRuns',
  id: string,
  value: Record<string, unknown>,
) {
  await mutateOwnerState(f.owner, {
    kind: 'test.patch',
    payload: { id },
    prepare: (ctx) => {
      stageUpdate(ctx, table, id, value);
      return null;
    },
  });
}
async function observe(f: ReturnType<typeof fixture>, state: 'idle' | 'working') {
  const a = f.agents[0]!, generation = randomUUID();
  await patch(f, 'agentSessions', a.id, {
    activeTurnId: null,
    receiver: { generation, native_session_id: a.native, heartbeat_at: f.now, probes: {}, failure: null },
    activity: { generation, native_session_id: a.native, binding_generation: 1, state,
      sequence: 1, received_at: f.now, expires_at: '2099-01-01T00:00:00Z', receiver_bound: true },
  });
}
async function uncertainWork(f: ReturnType<typeof fixture>) {
  const [a, peer] = f.agents, id = randomUUID();
  await mutateOwnerState(f.owner, {
    kind: 'test.accepted', payload: {}, prepare(ctx) {
      ctx.draft.upsert('agentBusMessages', {
        ...newQueuedMessage({ id, conversationId: randomUUID(), sequence: 1,
          sender: ctx.draft.table('agentBusAddresses').get(peer!.addressId)!, senderSessionId: peer!.id,
          target: ctx.draft.table('agentBusAddresses').get(a!.addressId)!, kind: 'request',
          content: 'existing work', contentEnc: 'fixture', clientMessageId: randomUUID(),
          expiresAt: '2099-01-01T00:00:00Z', now: f.now }),
        dispatchOrder: 1, status: 'ambiguous', acceptedAt: f.now,
      } as never);
      return null;
    },
  });
  return id;
}

describe('external fleet task supervisor', () => {
  it.each(['codex', 'claude', 'grok', 'kimi'])('retires completed native %s observation at confirmed idle and observes the next working turn', async engine => {
    const f = fixture(engine), a = f.agents[0]!;
    await f.service.tick();
    await observe(f, 'idle');
    await f.service.tick();
    expect(f.service.list(`agent:${a.addressId}`).states[0]?.state).toBe('completed');
    await observe(f, 'working');
    await f.service.tick();
    expect(f.service.list(`agent:${a.addressId}`).states[0]?.state).toBe('working');
  });
  it('does not treat idle as the result of accepted ambiguous work or an explicit operator task', async () => {
    const f = fixture(), a = f.agents[0]!;
    await f.service.tick();
    const id = await uncertainWork(f);
    await observe(f, 'idle');
    await f.service.tick();
    expect(f.service.list(`agent:${a.addressId}`).states[0]?.state).toBe('working');
    expect(f.state.snapshot().messages.get(id)?.status).toBe('ambiguous');
    await f.service.report(a.id, f.token, { state: 'working', task_key: 'explicit-task' });
    await f.service.tick();
    expect(f.service.list(`agent:${a.addressId}`).states[0]?.taskKey).toBe('explicit-task');
    expect(f.service.list(`agent:${a.addressId}`).states[0]?.state).toBe('working');
  });
  it.each(['none', 'bus', 'portal', 'question', 'successor', 'paused'])('cleans historical abandonment incidents only without outstanding execution (%s)', async pending => {
    const f = fixture(), a = f.agents[0]!;
    await f.service.tick();
    const work = f.state.snapshot().table('agentWorkStates').get(a.addressId)!;
    if (pending === 'bus') await uncertainWork(f);
    await mutateOwnerState(f.owner, {
      kind: 'test.legacy-abandonment', payload: {}, prepare(ctx) {
        stageSessionFinish(ctx, ctx.draft.table('agentSessions').get(a.id)!, 'failed', f.now, 'crash');
        if (pending === 'portal') ctx.draft.upsert('agentMessages', {
          id: 1, messageId: randomUUID(), sessionId: a.id, kind: 'message', status: 'accepted',
        } as never);
        if (pending === 'question') ctx.draft.upsert('agentPrompts', {
          id: randomUUID(), sessionId: a.id, status: 'open',
        } as never);
        if (pending === 'successor') {
          const id = randomUUID();
          ctx.draft.upsert('agentSessions', { ...ctx.draft.table('agentSessions').get(a.id)!, id,
            endedAt: null, status: 'active', activeTurnId: null, bindingGeneration: 2 });
          stageUpdate(ctx, 'agentBusAddresses', a.addressId, { currentSessionId: id, bindingGeneration: 2 });
        }
        stagePortalEvent(ctx, { sessionId: a.id, clientEventId: 'server:abandoned', eventType: 'failed',
          source: 'bridge', payloadEnc: 'fixture', createdAt: f.now });
        stageUpdate(ctx, 'agentWorkStates', a.addressId, { escalation: 'recovery_deadline' });
        if (pending === 'paused') stageUpdate(ctx, 'agentWorkStates', a.addressId, { paused: 1 });
        stageSupervisorAttention(ctx, f.keyring, { sessionId: a.id, target: `agent:${a.addressId}`,
          taskKey: work.taskKey, reason: 'recovery_deadline' }, f.now);
        stageSupervisorAttention(ctx, f.keyring, { sessionId: a.id, target: `agent:${a.addressId}`,
          taskKey: 'unrelated-work', reason: 'handoff_unanswered' }, f.now);
        return null;
      },
    });
    await f.service.tick();
    expect(f.state.snapshot().table('agentWorkStates').get(a.addressId)?.state).toBe(pending !== 'none' ? 'working' : 'canceled');
    const dog = f.state.snapshot().table('agentWatchdogs').get(work.watchdogId!)!;
    expect(dog.status).toBe(pending !== 'none' ? 'recovering' : 'disabled');
    expect(f.state.snapshot().table('agentChatNotices').all()[0]?.resolvedAt === null).toBe(pending !== 'none');
    // Nothing carries the unrelated task, so its notice settles on its own.
    expect(f.state.snapshot().table('agentChatNotices').all()[1]?.resolvedAt).not.toBeNull();
    const events = f.fake.inserts.length;
    await f.service.tick();
    expect(f.fake.inserts).toHaveLength(events);
  });
  it.each(['paused', 'escalated', 'incident'])('preserves %s automatic work even when its native session is idle', async condition => {
    const f = fixture(), a = f.agents[0]!;
    await f.service.tick();
    await observe(f, 'idle');
    await patch(f, 'agentWorkStates', a.addressId, condition === 'paused' ? { paused: 1 }
      : condition === 'escalated' ? { escalation: 'recovery_deadline' }
      : { incidentAt: f.now, deadlineAt: new Date(Date.parse(f.now) + 7200000).toISOString() });
    await f.service.tick();
    expect(f.service.list(`agent:${a.addressId}`).states[0]?.state).toBe('working');
  });
  it.each(['codex', 'claude', 'grok', 'kimi'])(
    'cleans up abandoned %s observation without starting recovery or generating deadline attention',
    async (engine) => {
      const f = fixture(engine), a = f.agents[0]!;
      await f.service.tick();
      const work = f.state.snapshot().table('agentWorkStates').get(a.addressId)!;
      for (const agent of f.agents) await patch(f, 'agentSessions', agent.id, { bridgeExpiresAt: f.now });
      f.presence.close();
      const later = Date.parse(f.now) + 25 * 3600000;
      await mutateOwnerState(f.owner, {
        kind: 'test.abandon', payload: {},
        prepare(ctx) { stageOwnerLiveness(ctx, f.owner, f.keyring, loadTestEnv(), later); return null; },
      });
      expect(f.state.snapshot().sessions.get(a.id)?.endedAt).not.toBeNull();
      expect(f.state.snapshot().table('agentWatchdogs').get(work.watchdogId!)?.status).toBe('disabled');
      expect(f.state.snapshot().table('agentWorkStates').get(a.addressId)).toMatchObject({
        state: 'canceled', reason: 'session_abandoned', incidentAt: null, deadlineAt: null,
      });
      await f.service.tick(new Date(later + 7200001));
      expect(f.state.snapshot().table('agentChatNotices').all()).toHaveLength(0);
      expect(f.state.snapshot().table('agentScheduleRuns').all()).toHaveLength(0);
    },
  );
  it('continues to recover an explicitly reported crash', async () => {
    const f = fixture(), a = f.agents[0]!;
    await f.service.tick();
    const work = f.state.snapshot().table('agentWorkStates').get(a.addressId)!;
    await mutateOwnerState(f.owner, {
      kind: 'test.crash', payload: {},
      prepare(ctx) { stageSessionFinish(ctx, ctx.draft.table('agentSessions').get(a.id)!, 'failed', f.now, 'crash'); return null; },
    });
    expect(f.state.snapshot().table('agentWatchdogs').get(work.watchdogId!)?.status).toBe('recovering');
    expect(f.state.snapshot().table('agentWorkStates').get(a.addressId)?.incidentAt).toBe(f.now);
  });
  it.each(['codex', 'claude', 'grok', 'kimi'])(
    'automatically arms %s once and preserves the launch model',
    async (engine) => {
      const f = fixture(engine);
      await f.service.tick();
      await f.service.tick();
      expect(f.state.snapshot().table('agentWatchdogs').all()).toHaveLength(3);
      const work = f.service.list().states[0]!;
      expect(work.model).toBe('fixture-model');
      expect(work.attempts).toBe(0);
      expect(
        watchdogPolicy(f.state.snapshot(), f.state.snapshot().sessions.get(f.agents[0]!.id)!)
          .progress_timeout_seconds,
      ).toBe(900);
    },
  );
  it('persists a ten-minute reminder and does not repeat it on an unchanged scan', async () => {
    const f = fixture();
    await f.service.tick();
    const at = new Date(Date.parse(f.now) + 601000);
    await f.service.tick(at);
    const count = f.state.snapshot().messages.all().length;
    expect(count).toBe(3);
    await f.service.tick(at);
    expect(f.state.snapshot().messages.all()).toHaveLength(count);
  });
  it('protects explicit agent waits, user questions, idle observations, STOP and paused incidents', async () => {
    const f = fixture();
    await f.service.tick();
    const a = f.agents[0]!;
    await f.service.report(a.id, f.token, {
      task_key: 'wait',
      state: 'waiting_agent',
      waiting_for: `agent:${f.agents[1]!.addressId}`,
    });
    expect(
      watchdogPolicy(f.state.snapshot(), f.state.snapshot().sessions.get(a.id)!).progress_timeout_seconds,
    ).toBeNull();
    await f.service.report(a.id, f.token, { task_key: 'wait', state: 'waiting_user' });
    expect(
      watchdogPolicy(f.state.snapshot(), f.state.snapshot().sessions.get(a.id)!).terminate_requested,
    ).toBe(false);
    await f.service.report(a.id, f.token, { task_key: 'wait', state: 'working' });
    await patch(f, 'agentSessions', a.id, { activity: { state: 'idle' } });
    expect(
      watchdogPolicy(f.state.snapshot(), f.state.snapshot().sessions.get(a.id)!).progress_timeout_seconds,
    ).toBeNull();
    await patch(f, 'agentSessions', a.id, { activity: null, closeRequestedAt: new Date().toISOString() });
    expect(
      watchdogPolicy(f.state.snapshot(), f.state.snapshot().sessions.get(a.id)!).progress_timeout_seconds,
    ).toBeNull();
  });
  it('detects a three-agent cycle once and creates durable operator attention', async () => {
    const f = fixture();
    for (let i = 0; i < 3; i++)
      await f.service.report(f.agents[i]!.id, f.token, {
        task_key: 'cycle',
        state: 'waiting_agent',
        waiting_for: `agent:${f.agents[(i + 1) % 3]!.addressId}`,
      });
    await f.service.tick();
    expect(f.service.list().states.some((w) => w.escalation === 'dependency_cycle')).toBe(true);
    const notices = f.state.snapshot().table('agentChatNotices').all().length;
    expect(notices).toBeGreaterThan(0);
    await f.service.tick();
    expect(f.state.snapshot().table('agentChatNotices').all()).toHaveLength(notices);
  });
  describe('supervision notices resolve when their incident is over', () => {
    async function escalate(f: ReturnType<typeof fixture>, reason: string, taskKey?: string) {
      const a = f.agents[0]!;
      await mutateOwnerState(f.owner, {
        kind: 'test.escalate', payload: {}, prepare(ctx) {
          const work = ctx.draft.table('agentWorkStates').get(a.addressId)!;
          if (!taskKey) stageUpdate(ctx, 'agentWorkStates', a.addressId, { escalation: reason, updatedAt: f.now });
          stageSupervisorAttention(ctx, f.keyring, { sessionId: a.id, target: `agent:${a.addressId}`,
            taskKey: taskKey ?? work.taskKey, reason }, f.now);
          return null;
        },
      });
    }
    const notice = (f: ReturnType<typeof fixture>) => f.state.snapshot().table('agentChatNotices').all()[0]!;
    function settledSummary(f: ReturnType<typeof fixture>) {
      const row = f.fake.inserts.map((i) => i.values as Record<string, unknown>)
        .find((v) => v.eventType === 'attention_resolved' && String(v.clientEventId).startsWith('supervisor:settled:'));
      return row ? JSON.parse(decrypt(String(row.payloadEnc), f.keyring)).summary : null;
    }

    it('keeps the notice while the escalation stands and resolves it once the task finishes', async () => {
      const f = fixture(), a = f.agents[0]!;
      await f.service.tick();
      await escalate(f, 'provider_error');
      await f.service.tick();
      await f.service.tick();
      expect(notice(f).resolvedAt).toBeNull();
      const work = f.state.snapshot().table('agentWorkStates').get(a.addressId)!;
      await f.service.report(a.id, f.token, { task_key: work.taskKey, state: 'completed' });
      await f.service.tick();
      expect(notice(f).resolvedAt).not.toBeNull();
      expect(settledSummary(f)).toBe('Resolved automatically: the task finished.');
      const inserts = f.fake.inserts.length;
      await f.service.tick();
      expect(f.fake.inserts).toHaveLength(inserts);
    });

    it('resolves the notice when the agent moves on to another task', async () => {
      const f = fixture(), a = f.agents[0]!;
      await f.service.tick();
      await escalate(f, 'quota_policy_disabled');
      await f.service.report(a.id, f.token, { task_key: 'next-task', state: 'working' });
      await f.service.tick();
      expect(notice(f).resolvedAt).not.toBeNull();
      expect(settledSummary(f)).toBe('Resolved automatically: the agent moved on to other work.');
    });

    it('keeps a handoff notice while its edge waits and resolves it once the handoff is answered', async () => {
      const f = fixture(), [a, peer] = f.agents, edgeId = randomUUID();
      await f.service.tick();
      await mutateOwnerState(f.owner, {
        kind: 'test.edge', payload: {}, prepare(ctx) {
          ctx.draft.upsert('agentWorkDependencies', { id: edgeId, waiterAddressId: a!.addressId,
            dependencyAddressId: peer!.addressId, messageId: randomUUID(), workflowTaskId: null,
            status: 'attention', reminderAt: f.now, createdAt: f.now, updatedAt: f.now } as never);
          return null;
        },
      });
      await escalate(f, 'handoff_unanswered', edgeId);
      await f.service.tick();
      expect(notice(f).resolvedAt).toBeNull();
      await mutateOwnerState(f.owner, {
        kind: 'test.edge-notified', payload: {}, prepare(ctx) {
          stageUpdate(ctx, 'agentWorkDependencies', edgeId, { status: 'notified' });
          return null;
        },
      });
      await f.service.tick();
      expect(notice(f).resolvedAt).not.toBeNull();
      expect(settledSummary(f)).toBe('Resolved automatically: the handoff was answered.');
    });

    it('ends an escalated task when the agent works again after the stop, then resolves its notice', async () => {
      const f = fixture(), a = f.agents[0]!;
      await f.service.tick();
      await escalate(f, 'quota_policy_disabled');
      await observe(f, 'working');
      await f.service.tick();
      expect(f.state.snapshot().table('agentWorkStates').get(a.addressId)?.escalation).toBe('quota_policy_disabled');
      const later = new Date(Date.parse(f.now) + 60000).toISOString();
      const session = f.state.snapshot().sessions.get(a.id)!;
      await patch(f, 'agentSessions', a.id, { activity: { ...(session.activity as object), changed_at: later } });
      await f.service.tick();
      expect(f.state.snapshot().table('agentWorkStates').get(a.addressId)).toMatchObject({ state: 'working', escalation: null });
      await f.service.tick();
      expect(notice(f).resolvedAt).not.toBeNull();
    });

    it.each([
      ['a spent recovery budget', 'recovery_deadline', {}],
      ['a paused task', 'quota_policy_disabled', { paused: 1 }],
    ])('keeps %s stopped although the agent works again', async (_label, reason, extra) => {
      const f = fixture(), a = f.agents[0]!;
      await f.service.tick();
      await escalate(f, reason);
      if (Object.keys(extra).length) await patch(f, 'agentWorkStates', a.addressId, extra);
      await observe(f, 'working');
      const later = new Date(Date.parse(f.now) + 60000).toISOString();
      const session = f.state.snapshot().sessions.get(a.id)!;
      await patch(f, 'agentSessions', a.id, { activity: { ...(session.activity as object), changed_at: later } });
      await f.service.tick();
      await f.service.tick();
      expect(f.state.snapshot().table('agentWorkStates').get(a.addressId)?.escalation).toBe(reason);
      expect(notice(f).resolvedAt).toBeNull();
    });

    it('does not withdraw a later attention of the agent when its notice settles', async () => {
      const f = fixture(), a = f.agents[0]!;
      await f.service.tick();
      await escalate(f, 'quota_policy_disabled');
      await mutateOwnerState(f.owner, {
        kind: 'test.agent-attention', payload: {}, prepare(ctx) {
          stagePortalEvent(ctx, { sessionId: a.id, clientEventId: randomUUID(), eventType: 'attention',
            source: 'bridge', payloadEnc: 'fixture', createdAt: f.now });
          return null;
        },
      });
      await f.service.report(a.id, f.token, { task_key: 'next-task', state: 'working' });
      await f.service.tick();
      expect(notice(f).resolvedAt).not.toBeNull();
      expect(settledSummary(f)).toBeNull();
      const session = f.state.snapshot().sessions.get(a.id)!;
      expect(session.portalAttentionCursor).toBeGreaterThan(session.portalAttentionClearedCursor);
    });

    it('reads the subject of a notice written before it was stored structurally', () => {
      const address = randomUUID();
      expect(supervisorNoticeSubject({
        content: `agent:${address}, task message:abc: handoff_unanswered. Automatic intervention has stopped. Inspect it.`,
      })).toEqual({ addressId: address, taskKey: 'message:abc', reason: 'handoff_unanswered' });
      expect(supervisorNoticeSubject({ summary: 'something else' })).toBeNull();
    });
  });
  it('rejects foreign work messages and stale versions without changing state', async () => {
    const f = fixture(),
      a = f.agents[0]!;
    await f.service.report(a.id, f.token, { task_key: 'one', state: 'working' });
    const before = f.service.list().states[0]!;
    await expect(
      f.service.report(a.id, f.token, { task_key: 'one', state: 'waiting_agent', message_id: randomUUID() }),
    ).rejects.toThrow('not owned');
    await expect(
      f.service.report(a.id, f.token, { task_key: 'one', state: 'completed', version: before.version + 1 }),
    ).rejects.toThrow('changed');
  });
  // Feedback dd58a42f: the conflict did not name the live version, so the agent
  // needed an extra read to learn it.
  it('names the live version in a version conflict', async () => {
    const f = fixture(),
      a = f.agents[0]!;
    await expect(
      f.service.report(a.id, f.token, { task_key: 'one', state: 'working', version: 1 }),
    ).rejects.toMatchObject({
      status: 409,
      code: 'agent_work_state_version_conflict',
      extra: { current_version: null },
      message: expect.stringContaining('no work state is recorded yet'),
    });
    await f.service.report(a.id, f.token, { task_key: 'one', state: 'working' });
    const live = f.service.list().states[0]!.version;
    await expect(
      f.service.report(a.id, f.token, { task_key: 'one', state: 'waiting_user', version: live + 1 }),
    ).rejects.toMatchObject({
      status: 409,
      code: 'agent_work_state_version_conflict',
      extra: { current_version: live },
      message: expect.stringContaining(`current version is ${live}`),
    });
    await f.service.report(a.id, f.token, { task_key: 'one', state: 'waiting_user', version: live });
    expect(f.service.list().states[0]).toMatchObject({ state: 'waiting_user', version: live + 1 });
  });
  // Feedback d96522bb: the tool text asked for waiting_for or message_id on every wait,
  // but waiting_user has no agent to name, and a task the operator gave has no work message.
  it.each(['codex', 'claude', 'grok', 'kimi'])(
    'records a %s wait for the operator with only task_key and reason, and does not remind it',
    async (engine) => {
      const f = fixture(engine),
        a = f.agents[0]!,
        sent = () => f.state.snapshot().messages.by('targetAddressId', a.addressId).length;
      await f.service.report(a.id, f.token, { task_key: 'one', state: 'waiting_user', reason: 'Which host?' });
      expect(f.service.list(`agent:${a.addressId}`).states[0]).toMatchObject({
        state: 'waiting_user',
        reason: 'Which host?',
        waitingForAddressId: null,
        waitingForMessageId: null,
      });
      const before = sent();
      for (const seconds of [601, 1202, 7300]) await f.service.tick(new Date(Date.parse(f.now) + seconds * 1000));
      expect(sent()).toBe(before);
      expect(f.service.list(`agent:${a.addressId}`).states[0]).toMatchObject({
        state: 'waiting_user',
        escalation: null,
        reminderAt: null,
      });
      await f.service.report(a.id, f.token, { task_key: 'one', state: 'working' });
      expect(f.service.list(`agent:${a.addressId}`).states[0]).toMatchObject({ state: 'working', taskKey: 'one' });
      // A wait for an agent still has to name what it waits for.
      await expect(f.service.report(a.id, f.token, { task_key: 'one', state: 'waiting_agent' })).rejects.toThrow(
        /agent or work message/,
      );
    },
  );
  // Feedback ec11d65f: the report stored a null native session id, which the
  // NOT NULL column refused at commit as a generic server error.
  it('refuses a report by name while the session has no native session id yet', async () => {
    const f = fixture(),
      a = f.agents[0]!;
    await patch(f, 'agentSessions', a.id, { upstreamSessionId: null });
    await mutateOwnerState(f.owner, {
      kind: 'test.patch',
      payload: { id: a.addressId },
      prepare: (ctx) => {
        stageUpdate(ctx, 'agentBusAddresses', a.addressId, { lastUpstreamSessionId: null });
        return null;
      },
    });
    await expect(f.service.report(a.id, f.token, { task_key: 'one', state: 'working' })).rejects.toMatchObject({
      status: 409,
      code: 'agent_work_state_native_session_unknown',
    });
    expect(f.state.snapshot().table('agentWorkStates').get(a.addressId)).toBeUndefined();
  });
  describe('task_key derivation', () => {
    async function ownedMessage(f: ReturnType<typeof fixture>, addressId: string) {
      await f.service.tick();
      await f.service.tick(new Date(Date.parse(f.now) + 601000));
      return f.state
        .snapshot()
        .messages.all()
        .find((m) => m.senderAddressId === addressId || m.targetAddressId === addressId)!;
    }
    it('derives the task key from the work message when task_key is omitted', async () => {
      const f = fixture(),
        a = f.agents[0]!,
        message = await ownedMessage(f, a.addressId);
      await f.service.report(a.id, f.token, { state: 'working', message_id: message.id });
      expect(f.state.snapshot().table('agentWorkStates').get(a.addressId)!.taskKey).toBe(
        `message:${message.id}`,
      );
    });
    it('keeps the current task key for a wait without task_key', async () => {
      const f = fixture(),
        a = f.agents[0]!,
        message = await ownedMessage(f, a.addressId);
      await f.service.report(a.id, f.token, { task_key: 'stable', state: 'working' });
      await f.service.report(a.id, f.token, { state: 'waiting_agent', message_id: message.id });
      expect(f.state.snapshot().table('agentWorkStates').get(a.addressId)!.taskKey).toBe('stable');
    });
    // Feedback d96522bb: only waiting_agent continues the current task; the tool text said "a wait".
    it('derives the task key from the work message for waiting_user too', async () => {
      const f = fixture(),
        a = f.agents[0]!,
        message = await ownedMessage(f, a.addressId);
      await f.service.report(a.id, f.token, { task_key: 'stable', state: 'working' });
      await f.service.report(a.id, f.token, { state: 'waiting_user', message_id: message.id });
      expect(f.state.snapshot().table('agentWorkStates').get(a.addressId)!.taskKey).toBe(
        `message:${message.id}`,
      );
    });
    it('names both task_key and message_id when neither is supplied', async () => {
      const f = fixture(),
        a = f.agents[0]!;
      await expect(f.service.report(a.id, f.token, { state: 'working' })).rejects.toThrow(
        /task_key or message_id/,
      );
    });
  });
  it('starts an immutable two-hour incident on capacity, including before the first scan', async () => {
    const f = fixture(),
      a = f.agents[0]!,
      dogs = new WatchdogsService(f.db, f.keyring);
    await dogs.activity(a.id, f.token, {
      last_progress_at: f.now,
      failure: 'capacity',
      retry_not_before: new Date(Date.now() + 3600000).toISOString(),
    });
    const work = f.service.list(`agent:${a.addressId}`).states[0]!;
    expect(work.incidentAt).not.toBeNull();
    expect(Date.parse(work.deadlineAt!) - Date.parse(work.incidentAt!)).toBe(7200000);
    const dog = f.state.snapshot().table('agentWatchdogs').get(work.watchdogId!)!;
    expect(dog.status).toBe('capacity_wait');
    const due = f.state.snapshot().table('agentSchedules').get(dog.scheduleId)!.nextDueAt!;
    expect(Date.parse(due)).toBeGreaterThanOrEqual(Date.now() + 3590000);
    await dogs.activity(a.id, f.token, { last_progress_at: f.now, failure: 'capacity' });
    expect(f.service.list(`agent:${a.addressId}`).states[0]!.deadlineAt).toBe(work.deadlineAt);
  });
  it('keeps plain watchdog progress in RAM: no owner command, applied failures', async () => {
    const f = fixture(),
      a = f.agents[0]!,
      dogs = new WatchdogsService(f.db, f.keyring);
    await dogs.activity(a.id, f.token, { last_progress_at: f.now, failure: 'capacity' });
    const id = f.service.list(`agent:${a.addressId}`).states[0]!.watchdogId!;
    await patch(f, 'agentWatchdogs', id, { status: 'watching', lastError: null, lastProgressAt: f.now });
    const revision = f.state.snapshot().revision.sequence;
    const later = new Date(Date.now() + 5_000).toISOString();
    await dogs.activity(a.id, f.token, { last_progress_at: later });
    expect(f.state.snapshot().revision.sequence).toBe(revision);
    const row = f.state.snapshot().table('agentWatchdogs').get(id)!;
    expect(row.lastProgressAt).toBe(f.now);
    expect(Date.parse(watchdogProgressAt(f.owner, row))).toBeGreaterThanOrEqual(Date.parse(f.now));
    expect((await dogs.get(id)).last_progress_at).toBe(watchdogProgressAt(f.owner, row));
    await dogs.activity(a.id, f.token, { last_progress_at: later, failure: 'crash' });
    expect(f.state.snapshot().table('agentWatchdogs').get(id)!.status).toBe('recovering');
  });
  it('sends no reminder while RAM-only watchdog progress continues, and one after it stops', async () => {
    const f = fixture(),
      a = f.agents[0]!,
      dogs = new WatchdogsService(f.db, f.keyring);
    await f.service.tick();
    const work = f.service.list(`agent:${a.addressId}`).states[0]!;
    const id = work.watchdogId!;
    const toA = () => f.state.snapshot().messages.all().filter((m) => m.targetAddressId === a.addressId).length;
    const before = toA();
    const quiet = new Date(Date.parse(f.now) + 900_000);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      // Progress 50 s before the scan, reported only to RAM.
      vi.setSystemTime(new Date(quiet.getTime() - 50_000));
      await dogs.activity(a.id, f.token, { last_progress_at: new Date().toISOString() });
      vi.setSystemTime(quiet);
      await f.service.tick(quiet);
      expect(toA()).toBe(before);
      // Neither the watchdog nor the work row was written for it.
      expect(f.state.snapshot().table('agentWorkStates').get(work.addressId)!.lastProgressAt).toBe(work.lastProgressAt);
      expect(Date.parse(f.state.snapshot().table('agentWatchdogs').get(id)!.lastProgressAt)).toBeLessThan(quiet.getTime() - 50_000);
      const silent = new Date(quiet.getTime() + 601_000);
      vi.setSystemTime(silent);
      await f.service.tick(silent);
      expect(toA()).toBeGreaterThan(before);
    } finally {
      vi.useRealTimers();
    }
  });
  it('retires a stopped watchdog schedule unless a run is still in flight', async () => {
    const f = fixture(),
      a = f.agents[0]!,
      dogs = new WatchdogsService(f.db, f.keyring);
    await dogs.activity(a.id, f.token, { last_progress_at: f.now, failure: 'capacity' });
    const id = f.service.list(`agent:${a.addressId}`).states[0]!.watchdogId!;
    const scheduleId = f.state.snapshot().table('agentWatchdogs').get(id)!.scheduleId;
    await dogs.activity(a.id, f.token, { last_progress_at: f.now, failure: 'user_stop' });
    expect(f.state.snapshot().table('agentWatchdogs').get(id)?.status ?? 'evicted').not.toMatch(/watching|recovering|capacity_wait/);
    const schedule = f.state.snapshot().table('agentSchedules').get(scheduleId);
    // Retired, or already evicted from memory together with its terminal watchdog.
    expect(schedule === undefined || schedule.deletedAt !== null).toBe(true);
  });
  it('retains budget after a snapshot restart and pauses at the deadline without canceling admitted work', async () => {
    const f = fixture();
    await f.service.tick();
    const w = f.service.list().states[0]!;
    await patch(f, 'agentWorkStates', w.addressId, {
      incidentAt: f.now,
      deadlineAt: new Date(Date.parse(f.now) + 7200000).toISOString(),
    });
    const row = f.state.snapshot().table('agentWorkStates').get(w.addressId)!;
    const restart = new OwnerStateSnapshot({ epoch: randomUUID(), sequence: 0n }, { agentWorkStates: [row] });
    expect(recoveryBudget(restart.table('agentWorkStates').get(w.addressId)!, 5, Date.parse(f.now))).toBe(
      'recovery_limit',
    );
    await f.service.tick(new Date(Date.parse(f.now) + 7200001));
    expect(f.service.list().states.find((x) => x.addressId === w.addressId)!.escalation).toBe(
      'recovery_deadline',
    );
  });
  it('uses the existing execution lane, blocks a sixth attempt and pins the original prompt', async () => {
    const f = fixture(),
      a = f.agents[0]!,
      dogs = new WatchdogsService(f.db, f.keyring);
    await dogs.activity(a.id, f.token, { last_progress_at: f.now, failure: 'capacity' });
    const w = f.service.list(`agent:${a.addressId}`).states[0]!,
      dog = f.state.snapshot().table('agentWatchdogs').get(w.watchdogId!)!;
    await tickOwnedSchedules(f.db, f.keyring, new Date(Date.now() + 400000));
    const run = f.state.snapshot().table('agentScheduleRuns').by('scheduleId', dog.scheduleId)[0]!;
    expect(run).toBeDefined();
    const message = f.state.snapshot().messages.get(run.messageId!)!;
    await mutateOwnerState(f.owner, {
      kind: 'test.failure',
      payload: {},
      prepare: (ctx) => {
        stageUpdate(ctx, 'agentBusMessages', message.id, {
          status: 'dead',
          lastErrorCode: 'schedule_capacity',
        });
        stageUpdate(ctx, 'agentScheduleRuns', run.id, {
          status: 'capacity_wait',
          recoveryCount: 4,
          nextAttemptAt: f.now,
        });
        return null;
      },
    });
    await tickOwnedSchedules(f.db, f.keyring, new Date(Date.now() + 500000));
    expect(f.state.snapshot().table('agentScheduleRuns').get(run.id)!.status).toBe('blocked');
    const encrypted = f.fake.inserts.find((x) => x.table && (x.values as Record<string, unknown>).promptEnc)
      ?.values as Record<string, unknown>;
    expect(decrypt(String(encrypted.promptEnc), f.keyring)).toContain('exact native transcript');
  });
  it('turning the fleet switch off disables automatic termination immediately', async () => {
    const f = fixture();
    await f.service.tick();
    await f.service.setEnabled(false, 1);
    expect(f.service.list().effective).toBe(false);
    expect(
      f.state
        .snapshot()
        .table('agentWatchdogs')
        .all()
        .every((d) => d.status === 'disabled'),
    ).toBe(true);
  });
});

it('notifies both dependents once when two accepted handoffs complete', async () => {
  const f = fixture(),
    [{ addressId: coordinator }, { addressId: first }, { addressId: second }] = f.agents as [
      (typeof f.agents)[number],
      (typeof f.agents)[number],
      (typeof f.agents)[number],
    ];
  const { stageQueuedMessage, stageServerAddress } = await import('../src/control-plane/state/messages.js');
  const { newQueuedMessage } = await import('../src/services/agent-messaging/views.js');
  const { agentBusConversations } = await import('../src/db/schema.js');
  const ids = [randomUUID(), randomUUID()];
  await mutateOwnerState(f.owner, {
    kind: 'test.handoffs',
    payload: { ids },
    prepare: (ctx) => {
      stageServerAddress(ctx, f.now);
      for (const [index, target] of [first, second].entries()) {
        const conversation = {
          id: randomUUID(),
          addressAId: coordinator,
          addressBId: target,
          createdByAddressId: coordinator,
          nextSequence: 2,
          status: 'active',
          lastActivityAt: f.now,
          canceledAt: null,
          canceledBy: null,
          cancelReason: null,
          createdAt: f.now,
          updatedAt: f.now,
        };
        ctx.draft.upsert('agentBusConversations', conversation);
        ctx.write(async (tx) => tx.insert(agentBusConversations).values(conversation));
        stageQueuedMessage(ctx, {
          ...newQueuedMessage({
            id: ids[index]!,
            conversationId: conversation.id,
            sequence: 1,
            sender: ctx.draft.table('agentBusAddresses').get(coordinator)!,
            senderSessionId: f.agents[0]!.id,
            target: ctx.draft.table('agentBusAddresses').get(target)!,
            kind: 'request',
            content: 'test work',
            contentEnc: 'fixture',
            clientMessageId: randomUUID(),
            expiresAt: '2099-01-01T00:00:00Z',
            now: f.now,
          }),
          status: 'accepted',
          acceptedAt: f.now,
        });
      }
      return null;
    },
  });
  await f.service.tick();
  expect(f.state.snapshot().table('agentWorkDependencies').all()).toHaveLength(2);
  await mutateOwnerState(f.owner, {
    kind: 'test.results',
    payload: { ids },
    prepare: (ctx) => {
      for (const id of ids)
        stageUpdate(ctx, 'agentBusMessages', id, { status: 'completed', taskResultStatus: 'succeeded' });
      return null;
    },
  });
  await f.service.tick();
  expect(
    f.state
      .snapshot()
      .table('agentWorkDependencies')
      .all()
      .map((d) => d.status),
  ).toEqual(['notified', 'notified']);
  const count = f.state
    .snapshot()
    .messages.all()
    .filter((m) => m.kind === 'presence_notice').length;
  expect(count).toBe(2);
  await f.service.tick();
  expect(
    f.state
      .snapshot()
      .messages.all()
      .filter((m) => m.kind === 'presence_notice'),
  ).toHaveLength(count);
});

it('never rearms a completed custom task until a proven new native turn starts', async () => {
  const f = fixture(),
    a = f.agents[0]!;
  await f.service.report(a.id, f.token, { task_key: 'custom-task', state: 'working' });
  await f.service.tick();
  await f.service.report(a.id, f.token, { task_key: 'custom-task', state: 'completed' });
  await f.service.tick();
  expect(f.service.list(`agent:${a.addressId}`).states[0]!.state).toBe('completed');
  const completed = f.service.list(`agent:${a.addressId}`).states[0]!;
  await expect(f.service.report(a.id, f.token, {
    task_key: 'custom-task', state: 'working', version: completed.version,
  })).rejects.toMatchObject({ code: 'agent_work_state_task_completed' });
  expect(f.service.list(`agent:${a.addressId}`).states[0]).toMatchObject({
    state: 'completed', version: completed.version, watchdogId: completed.watchdogId,
  });
  expect(
    f.state
      .snapshot()
      .table('agentWatchdogs')
      .by('targetAddressId', a.addressId)
      .filter((d) => d.status === 'watching'),
  ).toHaveLength(0);
  await patch(f, 'agentSessions', a.id, { activeTurnId: randomUUID() });
  await f.service.tick();
  expect(f.service.list(`agent:${a.addressId}`).states[0]!.state).toBe('working');
  expect(
    f.state
      .snapshot()
      .table('agentWatchdogs')
      .by('targetAddressId', a.addressId)
      .filter((d) => d.status === 'watching'),
  ).toHaveLength(1);
});

it('escalates an unanswered explicit wait even without a formal work request', async () => {
  const f = fixture(),
    a = f.agents[0]!,
    peer = f.agents[1]!;
  await f.service.report(a.id, f.token, {
    task_key: 'freeform-wait',
    state: 'waiting_agent',
    waiting_for: `agent:${peer.addressId}`,
  });
  await f.service.tick();
  await f.service.tick(new Date(Date.parse(f.now) + 601000));
  await f.service.tick(new Date(Date.parse(f.now) + 902000));
  expect(f.service.list(`agent:${a.addressId}`).states[0]!.escalation).toBe('handoff_unanswered');
  const notices = f.state.snapshot().table('agentChatNotices').all().length;
  await f.service.tick(new Date(Date.parse(f.now) + 1000000));
  expect(f.state.snapshot().table('agentChatNotices').all()).toHaveLength(notices);
});

it('retains unfinished and paused supervisor work against history cleanup', async () => {
  const f = fixture(),
    a = f.agents[0]!;
  await f.service.report(a.id, f.token, { task_key: 'paused', state: 'waiting_user' });
  const work = f.service.list(`agent:${a.addressId}`).states[0]!;
  await f.service.pause(work.target, work.version);
  const { retentionFacts } = await import('../src/services/server-retention/ram.js');
  const facts = retentionFacts(f.state.snapshot(), '2099-01-01T00:00:00Z', f.presence);
  expect(facts.protectedAddresses.has(a.addressId)).toBe(true);
  expect(facts.protectedSessions.has(a.id)).toBe(true);
});

it('records an unconfirmed owned-process exit as its own escalation reason', async () => {
  const f = fixture(),
    a = f.agents[0]!;
  await f.service.tick();
  await new WatchdogsService(f.db, f.keyring).activity(a.id, f.token, {
    last_progress_at: f.now,
    failure: 'blocked',
    termination_unconfirmed: true,
  });
  await f.service.tick();
  expect(f.service.list(`agent:${a.addressId}`).states[0]!.escalation).toBe('termination_unconfirmed');
});
