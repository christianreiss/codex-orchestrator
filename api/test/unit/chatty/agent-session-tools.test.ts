import { beforeEach, describe, expect, it, vi } from 'vitest';

const SECRET = 'SENTINEL-MESSAGE-BODY';
const state = vi.hoisted(() => ({ sessions: [] as Record<string, unknown>[], stops: [] as Record<string, unknown>[], enabled: true }));
vi.mock('../../../src/services/agent-portal.js', () => ({
  createAgentPortalService: () => ({
    isEnabled: async () => state.enabled,
    listAgentsSnapshot: async () => ({ generated_at: '2026-11-30T09:00:00.000Z', sessions: state.sessions }),
  }),
}));
vi.mock('../../../src/services/quota-stops.js', () => ({
  listQuotaStops: async () => ({ stops: state.stops, open_count: state.stops.length, actionable_count: state.stops.length, recovering_count: 0, server_time: '' }),
}));
vi.mock('../../../src/services/native-stop.js', () => ({
  NativeStopService: class {
    async get() {
      return { instance_id: 'i', binding_generation: 1, status: 'ready', request_id: null, available: true, updated_at: '' };
    }
  },
}));
vi.mock('../../../src/services/chatty/elements.js', async (original) => ({
  ...(await original<typeof import('../../../src/services/chatty/elements.js')>()),
  actorAccess: async () => () => true,
}));

const { agentSessionTools, quotaStopSummary, sessionSummary, stopRequestId } = await import(
  '../../../src/services/chatty/agent-session-tools.js'
);
const tool = (name: string) => agentSessionTools().find((t) => t.name === name)!;
const ctx = { db: {}, env: {}, keyring: {}, actor: { userId: 1, sessionId: 1 } } as never;

const waiting = {
  id: '6f1c2a51-8d3e-4b7a-9c20-5e4f3a2b1c0d',
  engine: 'claude',
  host: 'web01.example.org',
  host_id: 8,
  username: 'chris',
  cwd: '/srv/app',
  launch_name: 'Carolina',
  task_title: 'Deploy the release',
  presence: 'listening',
  liveness: 'live',
  needs_operator: { kind: 'question', since: '2026-11-30T08:40:00.000Z', summary: SECRET, choices: [SECRET], answer_mode: 'choice', prompt_id: 'p', prompt_version: 1 },
  activity: { state: 'waiting', wait_reason: 'input', source: 'portal-question', changed_at: '2026-11-30T08:40:00.000Z', extra: SECRET },
  relay_ready: true,
  started_at: '2026-11-30T08:00:00.000Z',
  heartbeat_at: '2026-11-30T08:59:50.000Z',
  last_event_at: '2026-11-30T08:40:00.000Z',
  notices: [{ id: 1, summary: SECRET, severity: 'blocker', since: '2026-11-30T08:41:00.000Z' }],
  attention: { id: 1, summary: SECRET, severity: 'blocker', since: '2026-11-30T08:41:00.000Z' },
  pending_prompt: { id: 'p', question: SECRET, options: [SECRET], choices: [SECRET], attachments: [SECRET], created_at: '2026-11-30T08:40:00.000Z' },
  close: null,
  reboot: null,
  ended_at: null,
};
const stopped = {
  ...waiting,
  id: '7a2b3c4d-1e2f-4a5b-8c6d-9e0f1a2b3c4d',
  launch_name: 'Elgin',
  presence: 'idle',
  activity: {},
  pending_prompt: null,
  needs_operator: null,
  notices: [],
  attention: null,
};
const stop = {
  id: '11111111-2222-4333-8444-555555555555',
  state: 'open',
  engine: 'claude',
  host: { id: 8, fqdn: 'web01.example.org' },
  agent: { address: 'agent:x', launch_name: 'Elgin' },
  session_id: stopped.id,
  account: { id: 3, label: 'Work' },
  window: 'long',
  reset_at: '2026-12-04T11:00:00.000Z',
  proof: SECRET,
  stopped_at: '2026-11-30T07:00:00.000Z',
  last_error: SECRET,
  resume: { mode: 'manual', reason: SECRET, command: SECRET },
};

describe('Chatty agent session read tools', () => {
  beforeEach(() => {
    state.sessions = [waiting, stopped];
    state.stops = [stop];
    state.enabled = true;
  });

  it('never returns a question, notice, prompt or quota proof body', async () => {
    const list = await tool('agent_sessions_list').run(ctx, {});
    const read = await tool('agent_session_read').run(ctx, { id: 'carolina' });
    const stops = await tool('quota_stops_list').run(ctx, {});
    for (const output of [list, read, stops, sessionSummary(waiting), quotaStopSummary(stop)])
      expect(JSON.stringify(output)).not.toContain(SECRET);
  });

  it('answers "why is Carolina stuck" from the session: it waits for an answer', async () => {
    const read = (await tool('agent_session_read').run(ctx, { id: 'Carolina' })) as ReturnType<typeof sessionSummary> & {
      remote_stop: unknown;
    };
    expect(read).toMatchObject({
      name: 'Carolina',
      waiting_for_answer: true,
      needs: { kind: 'question', since: '2026-11-30T08:40:00.000Z' },
      attention: { severity: 'blocker', since: '2026-11-30T08:41:00.000Z' },
      open_notices: 1,
      remote_stop: { available: true, status: 'ready' },
    });
    expect(read.hints[0]).toBe('It is waiting for an answer to its question (asked 2026-11-30T08:40:00.000Z).');
  });

  it('flags what the agent needs by the shared needs_operator rule, never from pending_prompt', () => {
    const blocked = { ...stopped, needs_operator: { kind: 'blocker', since: '2026-11-30T08:41:00.000Z', summary: SECRET, severity: 'blocker' }, liveness: 'sleeping' };
    expect(sessionSummary(blocked)).toMatchObject({ waiting_for_answer: true, needs: { kind: 'blocker' } });
    expect(sessionSummary(blocked).hints[0]).toBe('It is blocked and needs you (since 2026-11-30T08:41:00.000Z).');
    // A prompt without the server's decision is not a need; an offline agent's question is not answerable now.
    expect(sessionSummary({ ...stopped, pending_prompt: waiting.pending_prompt })).toMatchObject({ waiting_for_answer: false, needs: null });
    const offline = sessionSummary({ ...waiting, liveness: 'offline' });
    expect(offline).toMatchObject({ waiting_for_answer: false, needs: { kind: 'question' } });
    expect(offline.hints[0]).toBe('It left its question (asked 2026-11-30T08:40:00.000Z) but is not reachable now.');
    expect(JSON.stringify(sessionSummary(blocked))).not.toContain(SECRET);
  });

  it('answers "why is Elgin stuck" from its quota stop', async () => {
    const read = (await tool('agent_session_read').run(ctx, { id: stopped.id })) as ReturnType<typeof sessionSummary>;
    expect(read.quota_stops).toEqual([
      expect.objectContaining({ state: 'open', window: 'long', reset_at: '2026-12-04T11:00:00.000Z', account: 'Work', resume: 'manual' }),
    ]);
    expect(read.hints).toContain('It stopped at a provider usage limit (long window); the limit resets at 2026-12-04T11:00:00.000Z.');
  });

  it('filters, hides ended sessions by default and says when agent sessions are off', async () => {
    state.sessions = [waiting, { ...stopped, ended_at: '2026-11-30T08:30:00.000Z' }];
    expect((await tool('agent_sessions_list').run(ctx, {})) as { total: number }).toMatchObject({ total: 1 });
    expect((await tool('agent_sessions_list').run(ctx, { include_ended: true })) as { total: number }).toMatchObject({ total: 2 });
    expect((await tool('agent_sessions_list').run(ctx, { query: 'nothing' })) as { total: number }).toMatchObject({ total: 0 });
    state.enabled = false;
    expect(await tool('agent_sessions_list').run(ctx, {})).toEqual({ enabled: false, sessions: [] });
    await expect(tool('agent_session_read').run(ctx, { id: 'Carolina' })).rejects.toThrow('disabled');
  });

  it('classifies the stop as the one write, with a stable request ID per process binding', () => {
    const writes = agentSessionTools().filter((t) => t.write).map((t) => t.name);
    expect(writes).toEqual(['agent_session_stop']);
    const target = { id: waiting.id, instance_id: '0b6f1e7a-2c4d-4e8f-9a1b-3c5d7e9f1a2b', binding_generation: 3 };
    expect(stopRequestId(1, target)).toBe(stopRequestId(1, target));
    expect(stopRequestId(1, target)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(stopRequestId(1, { ...target, binding_generation: 4 })).not.toBe(stopRequestId(1, target));
    expect(stopRequestId(2, target)).not.toBe(stopRequestId(1, target));
  });
});
