import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { supervisorFixture } from './helpers/supervisor.js';
import { mutateOwnerState } from '../src/control-plane/state/runtime.js';
import { stageUpdate } from '../src/control-plane/state/rows.js';
import { stageQueuedMessage, stageServerAddress } from '../src/control-plane/state/messages.js';
import { newQueuedMessage } from '../src/services/agent-messaging/views.js';
import { agentBusConversations, agentBusMessages } from '../src/db/schema.js';
import { decrypt } from '../src/security/secret-box.js';
import { stageOwnedTaskResult } from '../src/services/agent-messaging/owned-delivery.js';

// Feedback 19e9f896: one session received "Agent … is waiting for your handoff"
// and "No task progress has been observed for ten minutes" one to three seconds
// apart every ten minutes, the second one even after it had reported its state.
const BASE = Date.parse('2026-11-27T10:00:00.000Z');
const closers: Array<() => void> = [];
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(BASE);
});
afterEach(() => {
  for (const close of closers.splice(0)) close();
  vi.useRealTimers();
});
function fixture(engine = 'codex') {
  const f = supervisorFixture(engine);
  closers.push(f.close);
  return f;
}
type Fixture = ReturnType<typeof fixture>;
const at = (seconds: number) => vi.setSystemTime(BASE + seconds * 1000);

async function workRequest(f: Fixture, waiter: number, worker: number, status: 'accepted' | 'queued' = 'accepted') {
  const id = randomUUID(),
    from = f.agents[waiter]!,
    to = f.agents[worker]!,
    now = new Date().toISOString();
  await mutateOwnerState(f.owner, {
    kind: 'test.request',
    payload: { id },
    prepare: (ctx) => {
      stageServerAddress(ctx, now);
      const conversation = {
        id: randomUUID(),
        addressAId: from.addressId,
        addressBId: to.addressId,
        createdByAddressId: from.addressId,
        nextSequence: 2,
        status: 'active',
        lastActivityAt: now,
        canceledAt: null,
        canceledBy: null,
        cancelReason: null,
        createdAt: now,
        updatedAt: now,
      };
      ctx.draft.upsert('agentBusConversations', conversation);
      ctx.write(async (tx) => tx.insert(agentBusConversations).values(conversation));
      stageQueuedMessage(ctx, {
        ...newQueuedMessage({
          id,
          conversationId: conversation.id,
          sequence: 1,
          sender: ctx.draft.table('agentBusAddresses').get(from.addressId)!,
          senderSessionId: from.id,
          target: ctx.draft.table('agentBusAddresses').get(to.addressId)!,
          kind: 'request',
          content: 'test work',
          contentEnc: 'fixture',
          clientMessageId: randomUUID(),
          expiresAt: '2099-01-01T00:00:00Z',
          now,
        }),
        status,
        acceptedAt: status === 'accepted' ? now : null,
      });
      return null;
    },
  });
  return id;
}
async function patch(
  f: Fixture,
  table: 'agentSessions' | 'agentBusAddresses' | 'agentBusMessages',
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
/** Supervisor notices addressed to one agent, withdrawn ones included. */
function notices(f: Fixture, index: number) {
  // Owner state keeps no message bodies; the stored row does.
  const body = (id: string) =>
    String(
      f.fake.inserts
        .map((i) => ({ table: i.table, row: i.values as Record<string, unknown> }))
        .find((i) => i.table === agentBusMessages && i.row.id === id)!.row.contentEnc,
    );
  return f.state
    .snapshot()
    .messages.by('targetAddressId', f.agents[index]!.addressId)
    .filter((m) => m.kind === 'presence_notice')
    .map((m) => ({ status: m.status, text: decrypt(body(m.id), f.keyring) }))
    .filter((m) => m.text.startsWith('SUPERVISOR/1:'));
}
const work = (f: Fixture, index: number) =>
  f.state.snapshot().table('agentWorkStates').get(f.agents[index]!.addressId)!;

describe('supervisor reminders reach one agent once per interval', () => {
  it.each([
    [0, 1],
    [1, 0],
  ])('combines every reason that falls due in one scan (waiter %i, worker %i)', async (waiter, worker) => {
    const f = fixture(),
      a = f.agents[waiter]!,
      b = f.agents[worker]!;
    const request = await workRequest(f, waiter, worker);
    await f.service.tick();
    await f.service.report(a.id, f.token, { task_key: 'wait', state: 'waiting_agent', message_id: request });
    await f.service.tick();
    at(601);
    await f.service.tick();
    const sent = notices(f, worker);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toContain(`agent:${a.addressId} still needs the result for ${request}`);
    expect(sent[0]!.text).toContain('No task progress has been observed for ten minutes');
    expect(sent[0]!.text).toContain('agent_work_state');
    // Every combined reason starts its own clock, so nothing repeats or is lost.
    expect(work(f, waiter).reminderAt).not.toBeNull();
    expect(work(f, worker).reminderAt).not.toBeNull();
    expect(b.addressId).toBe(work(f, waiter).waitingForAddressId);
    await f.service.tick();
    expect(notices(f, worker)).toHaveLength(1);
  });

  it.each([true, false])('stops chasing a completed request (requester online: %s)', async (online) => {
    const f = fixture();
    const requester = f.agents[0]!, worker = f.agents[1]!;
    const request = await workRequest(f, 0, 1);
    await f.service.report(requester.id, f.token, { state: 'waiting_agent', message_id: request });
    await f.service.tick();
    await f.service.report(worker.id, f.token, { state: 'completed', message_id: request });
    if (!online) await patch(f, 'agentBusAddresses', requester.addressId, { currentSessionId: null });
    at(1);
    await patch(f, 'agentBusMessages', request, {
      status: 'completed',
      taskResultStatus: 'blocked',
      completedAt: new Date().toISOString(),
    });
    for (const seconds of [1, 602, 905]) {
      at(seconds);
      await f.service.tick();
    }
    expect(notices(f, 1)).toEqual([]);
    expect(work(f, 0).escalation).toBeNull();
    expect(notices(f, 0)).toHaveLength(online ? 1 : 0);

    if (!online) await patch(f, 'agentBusAddresses', requester.addressId, { currentSessionId: requester.id });
    at(906);
    await f.service.tick();
    at(1508);
    await f.service.tick();
    expect(notices(f, 0).map((notice) => notice.text)).toEqual([
      expect.stringContaining(`Work ${request} has a durable result (blocked)`),
    ]);
    expect(work(f, 0).escalation).toBeNull();
    expect(notices(f, 1)).toEqual([]);
    expect(f.state.snapshot().table('agentChatNotices').all()).toHaveLength(0);
  });

  it('keeps an independent address wait active after the message in the other direction settles', async () => {
    const f = fixture();
    const requester = f.agents[0]!, worker = f.agents[1]!;
    const request = await workRequest(f, 0, 1);
    await f.service.report(requester.id, f.token, { state: 'waiting_agent', message_id: request });
    await f.service.tick();
    at(1);
    await patch(f, 'agentBusMessages', request, {
      status: 'completed', taskResultStatus: 'failed', completedAt: new Date().toISOString(),
    });
    await f.service.report(worker.id, f.token, {
      state: 'waiting_agent', task_key: 'next handoff', waiting_for: `agent:${requester.addressId}`,
    });
    await f.service.tick();
    expect(work(f, 1).escalation).toBeNull();
    at(602);
    await f.service.tick();
    expect(notices(f, 0).map((notice) => notice.text)).toContainEqual(
      expect.stringContaining(`Agent ${worker.addressId} is waiting for your handoff (no shared work message)`),
    );
    expect(notices(f, 1)).toEqual([]);
  });

  it.each([1, 2])('identifies work with an unknown outcome only to a participant (recipient %i)', async (recipient) => {
    const f = fixture();
    const requester = f.agents[0]!, peer = f.agents[recipient]!;
    const request = await workRequest(f, 0, 1);
    await patch(f, 'agentBusMessages', request, {
      status: 'completed', taskResultStatus: 'unknown', completedAt: new Date().toISOString(),
    });
    await f.service.report(requester.id, f.token, {
      state: 'waiting_agent', task_key: 'private task label', message_id: request,
      waiting_for: `agent:${peer.addressId}`,
    });
    await f.service.tick();
    at(601);
    await f.service.tick();
    const [notice] = notices(f, recipient);
    expect(notice!.text).toContain(`Agent ${requester.addressId} is waiting for your handoff`);
    expect(notice!.text).not.toContain('private task label');
    if (recipient === 1) expect(notice!.text).toContain(request);
    else {
      expect(notice!.text).not.toContain(request);
      expect(notice!.text).toContain('no shared work message');
    }
  });

  it.each([[0, 1], [1, 0]])('delivers the result once after a worker reminder (waiter %i, worker %i)', async (waiter, worker) => {
    const f = fixture();
    const requester = f.agents[waiter]!;
    const request = await workRequest(f, 0, 1, 'queued');
    await f.service.report(requester.id, f.token, { state: 'waiting_agent', message_id: request });
    await f.service.tick();
    at(601);
    await f.service.tick();
    expect(notices(f, worker)[0]!.text).toContain(request);
    expect(work(f, waiter).reminderAt).not.toBeNull();
    expect(f.state.snapshot().table('agentWorkDependencies').get(request)).toBeUndefined();
    // The work was accepted and finished between scans. The old reminder was for the worker.
    await patch(f, 'agentBusMessages', request, {
      status: 'completed', taskResultStatus: 'succeeded',
      acceptedAt: new Date().toISOString(), completedAt: new Date().toISOString(),
    });
    await patch(f, 'agentSessions', requester.id, { endedAt: new Date().toISOString() });
    at(905);
    await f.service.tick();
    expect(notices(f, waiter)).toEqual([]);
    expect(work(f, waiter).escalation).toBeNull();
    await patch(f, 'agentSessions', requester.id, { endedAt: null });
    at(906);
    await f.service.tick();
    at(1508);
    await f.service.tick();
    expect(notices(f, waiter).map((notice) => notice.text)).toEqual([
      expect.stringContaining(`Work ${request} has a durable result (succeeded)`),
    ]);
    expect(work(f, waiter).escalation).toBeNull();
  });

  it.each(['codex', 'claude', 'grok', 'kimi'])(
    'does not add a second %s notice when the first one starts the turn that makes the agent observable',
    async (engine) => {
      const f = fixture(engine),
        a = f.agents[0]!,
        b = f.agents[1]!;
      await f.service.report(b.id, f.token, { task_key: 'verdict', state: 'working' });
      await f.service.report(a.id, f.token, {
        task_key: 'wait',
        state: 'waiting_agent',
        waiting_for: `agent:${b.addressId}`,
      });
      await f.service.tick();
      // The worker waits on native subagents: no running turn, so its own task is not observed.
      await patch(f, 'agentSessions', b.id, { activeTurnId: null });
      at(601);
      await f.service.tick();
      expect(notices(f, 1).map((n) => n.text)).toEqual([
        expect.stringContaining(`Agent ${a.addressId} is waiting for your handoff (no shared work message)`),
      ]);
      // The delivered handoff reminder starts a turn; three seconds later the session is observable.
      await patch(f, 'agentSessions', b.id, { activeTurnId: randomUUID() });
      at(604);
      await f.service.tick();
      expect(notices(f, 1)).toHaveLength(1);
      // Still silent a full interval later, the agent is asked again, once.
      at(1210);
      await f.service.tick();
      expect(notices(f, 1)).toHaveLength(2);
    },
  );

  it('withdraws a queued reminder when the agent reports, even with an unchanged body', async () => {
    const f = fixture(),
      a = f.agents[0]!,
      b = f.agents[1]!;
    const body = { task_key: 'verdict', state: 'working', reason: 'native subagents are running' };
    await f.service.report(b.id, f.token, body);
    await f.service.report(a.id, f.token, {
      task_key: 'wait',
      state: 'waiting_agent',
      waiting_for: `agent:${b.addressId}`,
    });
    await f.service.tick();
    at(601);
    await f.service.tick();
    expect(notices(f, 1).map((n) => n.status)).toEqual(['queued']);
    at(640);
    await f.service.report(b.id, f.token, body);
    expect(notices(f, 1).map((n) => n.status)).toEqual(['canceled']);
    expect(work(f, 1)).toMatchObject({
      lastProgressAt: new Date(BASE + 640000).toISOString(),
      reminderAt: null,
    });
    // The answer counts as the handoff confirmation: no operator attention five minutes later.
    at(902);
    await f.service.tick();
    expect(work(f, 0).escalation).toBeNull();
    expect(f.state.snapshot().table('agentChatNotices').all()).toHaveLength(0);
    // Without a pending reminder an unchanged report stays a no-op.
    const version = work(f, 1).version;
    at(910);
    await f.service.report(b.id, f.token, body);
    expect(work(f, 1).version).toBe(version);
  });

  it('withdraws a queued reminder on an unchanged report after the watchdog already showed progress', async () => {
    const f = fixture(),
      b = f.agents[1]!;
    const body = { task_key: 'verdict', state: 'working', reason: 'native subagents are running' };
    await f.service.report(b.id, f.token, body);
    await f.service.tick();
    at(601);
    await f.service.tick();
    expect(notices(f, 1).map((n) => n.status)).toEqual(['queued']);
    // Native activity overtakes the reminder before the busy session has seen it.
    at(630);
    await mutateOwnerState(f.owner, {
      kind: 'test.watchdog-progress',
      payload: {},
      prepare: (ctx) => {
        stageUpdate(ctx, 'agentWatchdogs', work(f, 1).watchdogId!, {
          lastProgressAt: new Date().toISOString(),
        });
        return null;
      },
    });
    await f.service.tick();
    // Watchdog progress is read at each scan, never copied into the work row.
    expect(work(f, 1).reminderAt).toBeNull();
    expect(work(f, 1).lastProgressAt).not.toBe(new Date(BASE + 630000).toISOString());
    expect(notices(f, 1).map((n) => n.status)).toEqual(['queued']);
    at(640);
    await f.service.report(b.id, f.token, body);
    expect(notices(f, 1).map((n) => n.status)).toEqual(['canceled']);
  });

  it('leaves a reminder alone once it has been handed to the receiver', async () => {
    const f = fixture(),
      b = f.agents[1]!;
    await f.service.tick();
    at(601);
    await f.service.tick();
    const [reminder] = f.state
      .snapshot()
      .messages.by('targetAddressId', b.addressId)
      .filter((m) => m.kind === 'presence_notice');
    await mutateOwnerState(f.owner, {
      kind: 'test.leased',
      payload: {},
      prepare: (ctx) => {
        stageUpdate(ctx, 'agentBusMessages', reminder!.id, { status: 'leased' });
        return null;
      },
    });
    await f.service.report(b.id, f.token, { task_key: 'explicit', state: 'working' });
    expect(notices(f, 1).map((n) => n.status)).toEqual(['leased']);
  });

  it('does not remind a worker that reported progress inside the interval', async () => {
    const f = fixture(),
      a = f.agents[0]!,
      b = f.agents[1]!;
    await f.service.report(b.id, f.token, { task_key: 'verdict', state: 'working' });
    await f.service.report(a.id, f.token, {
      task_key: 'wait',
      state: 'waiting_agent',
      waiting_for: `agent:${b.addressId}`,
    });
    await f.service.tick();
    at(540);
    await f.service.report(b.id, f.token, { task_key: 'verdict', state: 'working', reason: 'still running' });
    at(601);
    await f.service.tick();
    expect(notices(f, 1)).toHaveLength(0);
    expect(work(f, 0).reminderAt).toBeNull();
    at(1141);
    await f.service.tick();
    expect(notices(f, 1)).toHaveLength(1);
    expect(notices(f, 1)[0]!.text).toContain('is waiting for your handoff');
  });
});

// Feedback 1d23ea6b: an agent that waited for the operator was asked for a handoff it
// could not make, and only the escalation after that reminder was held back.
describe('a wait for an agent that itself waits for the operator', () => {
  /** Agent 0 waits on agent 1 by address or by a work message nobody accepted yet. */
  async function waitOn(f: Fixture, by: 'address' | 'message') {
    await f.service.report(f.agents[0]!.id, f.token, {
      task_key: 'wait',
      state: 'waiting_agent',
      ...(by === 'address'
        ? { waiting_for: `agent:${f.agents[1]!.addressId}` }
        : { message_id: await workRequest(f, 0, 1, 'queued') }),
    });
  }
  const askOperator = (f: Fixture) =>
    f.service.report(f.agents[1]!.id, f.token, { task_key: 'verdict', state: 'waiting_user' });
  const scan = async (f: Fixture, ...seconds: number[]) => {
    for (const second of seconds) {
      at(second);
      await f.service.tick();
    }
  };
  const endSession = async (f: Fixture, index: number) => {
    await patch(f, 'agentSessions', f.agents[index]!.id, { endedAt: new Date().toISOString() });
    await patch(f, 'agentBusAddresses', f.agents[index]!.addressId, { currentSessionId: null });
  };

  it.each(['address', 'message'] as const)(
    'holds the reminder until ten quiet minutes after the operator wait ended (wait by %s)',
    async (by) => {
      const f = fixture();
      await askOperator(f);
      await waitOn(f, by);
      await scan(f, 0, 601, 902, 7300);
      expect(notices(f, 1)).toEqual([]);
      expect(work(f, 0)).toMatchObject({ reminderAt: null, escalation: null });

      at(7310);
      await f.service.report(f.agents[1]!.id, f.token, { task_key: 'verdict', state: 'working' });
      await scan(f, 7311, 7909);
      expect(notices(f, 1)).toEqual([]);
      await scan(f, 7911);
      expect(notices(f, 1).map((n) => n.text)).toEqual([expect.stringContaining('is waiting for your handoff')]);
      await scan(f, 8212);
      expect(work(f, 0).escalation).toBe('handoff_unanswered');
    },
  );

  it('still finds a cycle once the awaited agent waits for the waiter instead', async () => {
    const f = fixture();
    await askOperator(f);
    await waitOn(f, 'address');
    await scan(f, 0, 601);
    await f.service.report(f.agents[1]!.id, f.token, {
      task_key: 'verdict',
      state: 'waiting_agent',
      waiting_for: `agent:${f.agents[0]!.addressId}`,
    });
    await scan(f, 602);
    expect(work(f, 0).escalation).toBe('dependency_cycle');
  });

  it('keeps holding over a dropped connection and stops once the session has ended', async () => {
    const f = fixture();
    await askOperator(f);
    await waitOn(f, 'address');
    for (const { connectionId } of f.presence.session(f.agents[1]!.id, 1)) f.presence.disconnect(connectionId);
    await scan(f, 0, 601, 902);
    expect(work(f, 0).escalation).toBeNull();
    await endSession(f, 1);
    await scan(f, 903);
    expect(work(f, 0).escalation).toBe('receiver_unavailable');
    expect(notices(f, 1)).toEqual([]);
  });

  it('stops for an ended session also when the operator wait answered an earlier reminder', async () => {
    const f = fixture();
    await waitOn(f, 'address');
    await scan(f, 0, 601);
    expect(notices(f, 1)).toHaveLength(1);
    at(610);
    await askOperator(f);
    await scan(f, 902, 3000);
    expect(work(f, 0).escalation).toBeNull();
    await endSession(f, 1);
    await scan(f, 3001, 3002);
    expect(work(f, 0).escalation).toBe('receiver_unavailable');
    expect(notices(f, 1)).toHaveLength(1);
  });

  it('does not let the report of a replaced native session hold the wait', async () => {
    const f = fixture(),
      b = f.agents[1]!,
      native = randomUUID();
    await askOperator(f);
    await waitOn(f, 'address');
    await scan(f, 0);
    await patch(f, 'agentSessions', b.id, { upstreamSessionId: native, activeTurnId: null });
    await patch(f, 'agentBusAddresses', b.addressId, { lastUpstreamSessionId: native });
    await scan(f, 601);
    expect(notices(f, 1).map((n) => n.text)).toEqual([expect.stringContaining('is waiting for your handoff')]);
  });
});

// Feedback 43d6e48a: after a reboot the accepted work became ambiguous, agent_task_result
// refused its result for good, and the worker sent the outcome with agent_send as told.
// The reminder still demanded the result under its original work ID.
describe('work that can no longer take a result', () => {
  async function refuse(f: Fixture, request: string, code = 'reboot_resume_without_result') {
    await patch(f, 'agentBusMessages', request, {
      status: 'ambiguous',
      ambiguousAt: new Date().toISOString(),
      lastErrorCode: code,
      leaseOwner: null,
    });
  }
  /** The worker's outcome report: a plain message to the requester in the work's conversation. */
  async function reportOutcome(f: Fixture, request: string, deliveryClass = 'information') {
    const message = f.state.snapshot().messages.get(request)!,
      from = f.agents[1]!,
      to = f.agents[0]!,
      now = new Date().toISOString();
    await mutateOwnerState(f.owner, {
      kind: 'test.outcome',
      payload: { request },
      prepare: (ctx) => {
        stageQueuedMessage(ctx, {
          ...newQueuedMessage({
            id: randomUUID(),
            conversationId: message.conversationId,
            sequence: 2,
            sender: ctx.draft.table('agentBusAddresses').get(from.addressId)!,
            senderSessionId: from.id,
            target: ctx.draft.table('agentBusAddresses').get(to.addressId)!,
            kind: 'message',
            content: `Outcome of ${request}: succeeded`,
            contentEnc: 'fixture',
            clientMessageId: randomUUID(),
            expiresAt: '2099-01-01T00:00:00Z',
            now,
          }),
          deliveryClass,
        } as never);
        return null;
      },
    });
  }
  const edge = (f: Fixture, request: string) => f.state.snapshot().table('agentWorkDependencies').get(request);
  const about = (f: Fixture, request: string) => notices(f, 1).filter((n) => n.text.includes(request));

  it.each([false, true])('names agent_send instead of the refused result (explicit wait: %s)', async (explicit) => {
    const f = fixture(),
      request = await workRequest(f, 0, 1);
    if (explicit) await f.service.report(f.agents[0]!.id, f.token, { state: 'waiting_agent', message_id: request });
    await f.service.tick();
    await refuse(f, request);
    at(601);
    await f.service.tick();
    const [notice] = about(f, request);
    expect(notice!.text).toContain('can no longer take a result');
    expect(notice!.text).toContain(`agent_send in conversation ${f.state.snapshot().messages.get(request)!.conversationId}`);
    expect(notice!.text).not.toContain(`still needs the result for ${request}`);
  });

  it.each([false, true])('stops once the worker sent the outcome (explicit wait: %s)', async (explicit) => {
    const f = fixture(),
      request = await workRequest(f, 0, 1);
    if (explicit) await f.service.report(f.agents[0]!.id, f.token, { state: 'waiting_agent', message_id: request });
    await f.service.tick();
    at(30);
    await refuse(f, request);
    at(60);
    await reportOutcome(f, request);
    for (const seconds of [61, 601, 905, 1210]) {
      at(seconds);
      await f.service.tick();
    }
    expect(about(f, request)).toEqual([]);
    expect(edge(f, request)?.status).toBe('notified');
    expect(work(f, 0).escalation).toBeNull();
    expect(f.state.snapshot().table('agentChatNotices').all()).toHaveLength(0);
  });

  it('does not count a progress update or a message from before the work became ambiguous', async () => {
    const f = fixture(),
      request = await workRequest(f, 0, 1);
    await f.service.tick();
    at(10);
    await reportOutcome(f, request);
    at(30);
    await refuse(f, request);
    at(60);
    await reportOutcome(f, request, 'progress');
    at(601);
    await f.service.tick();
    expect(about(f, request)).toHaveLength(1);
    expect(edge(f, request)?.status).toBe('waiting');
  });

  // Only the relay's late receipt revives ambiguous work; a session-held result is refused for good.
  it.each(['session_holder_lost', 'reboot_handoff_expired'])('treats %s work as refused', async (code) => {
    const f = fixture(),
      request = await workRequest(f, 0, 1);
    await f.service.tick();
    await refuse(f, request, code);
    at(601);
    await f.service.tick();
    expect(about(f, request)[0]!.text).toContain('can no longer take a result');
  });

  it('rests on the result path refusing such work', async () => {
    const f = fixture(),
      request = await workRequest(f, 0, 1);
    await patch(f, 'agentBusMessages', request, { claimId: randomUUID(), leaseOwner: `session:${f.agents[1]!.id}` });
    await refuse(f, request, 'session_holder_lost');
    await expect(
      mutateOwnerState(f.owner, {
        kind: 'test.result',
        payload: { request },
        prepare: (ctx) =>
          stageOwnedTaskResult(
            ctx,
            ctx.draft.table('agentBusMessages').get(request)!,
            { status: 'succeeded', summary: 'done' },
            f.keyring,
            new Date().toISOString(),
          ) as never,
      }),
    ).rejects.toMatchObject({ code: 'agent_task_result_not_accepted' });
  });

  it('keeps asking for the result while a vanished relay process may still report it', async () => {
    const f = fixture(),
      request = await workRequest(f, 0, 1);
    await f.service.tick();
    await refuse(f, request, 'relay_instance_lost');
    at(601);
    await f.service.tick();
    expect(about(f, request)[0]!.text).toContain(`still needs the result for ${request}`);
  });
});
