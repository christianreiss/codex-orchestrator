import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  OwnerStateSnapshot,
  OwnerStateStore,
  semanticTableToken,
} from '../../../src/control-plane/state/store.js';
import type { StateRow, StateSeed } from '../../../src/control-plane/state/catalog.js';
import type { OwnerRuntime } from '../../../src/control-plane/state/runtime.js';
import { DeadlineQueue } from '../../../src/control-plane/deadlines.js';
import { createOwnerWorker } from '../../../src/ops/owner-worker.js';
import { dependencyRevision } from '../../../src/ops/schedule-obligations.js';

const t0 = '2026-12-04T06:00:00.000Z',
  t1 = '2026-12-04T06:00:30.000Z';
function fixture() {
  const id = randomUUID(),
    host = 7;
  const state = new OwnerStateStore(
    new OwnerStateSnapshot({ epoch: randomUUID(), sequence: 0n }, {
      agentSessions: [{ id, hostId: host, status: 'active', endedAt: null, heartbeatAt: t0, updatedAt: t0, bindingGeneration: 1 }],
      hosts: [{ id: host, fqdn: 'a.example', lastContactAt: t0, apiCalls: 1, updatedAt: t0 }],
    } as unknown as StateSeed),
  );
  const write = <K extends 'agentSessions' | 'hosts'>(name: K, key: string | number, patch: Partial<StateRow<K>>) => {
    const draft = state.begin();
    draft.upsert(name, { ...(state.snapshot().table(name).get(key as never) as StateRow<K>), ...patch });
    state.publish(draft.seal({ ...state.revision(), sequence: state.revision().sequence + 1n }));
  };
  const remove = (name: 'agentSessions', key: string) => {
    const draft = state.begin();
    draft.remove(name, key);
    state.publish(draft.seal({ ...state.revision(), sequence: state.revision().sequence + 1n }));
  };
  return { id, host, state, write, remove };
}

afterEach(() => vi.useRealTimers());
describe('semantic table token', () => {
  it('keeps its identity across observation-only writes and changes on a decision field', () => {
    const f = fixture();
    const sessions = () => semanticTableToken(f.state.snapshot(), 'agentSessions');
    const hosts = () => semanticTableToken(f.state.snapshot(), 'hosts');
    const [s0, h0] = [sessions(), hosts()];
    const view0 = f.state.snapshot().table('agentSessions');
    f.write('agentSessions', f.id, { heartbeatAt: t1, updatedAt: t1 });
    f.write('hosts', f.host, { lastContactAt: t1, apiCalls: 2 });
    // The view still changes for readers that show the timestamp.
    expect(f.state.snapshot().table('agentSessions')).not.toBe(view0);
    expect(sessions()).toBe(s0);
    expect(hosts()).toBe(h0);
    f.write('agentSessions', f.id, { status: 'ended', endedAt: t1 });
    expect(sessions()).not.toBe(s0);
    expect(hosts()).toBe(h0);
  });

  it('treats null transitions, no-op writes and removals as changes', () => {
    const f = fixture();
    let token = semanticTableToken(f.state.snapshot(), 'agentSessions');
    f.write('agentSessions', f.id, { heartbeatAt: null as unknown as string });
    expect(semanticTableToken(f.state.snapshot(), 'agentSessions')).not.toBe(token);
    token = semanticTableToken(f.state.snapshot(), 'agentSessions');
    f.write('agentSessions', f.id, {});
    expect(semanticTableToken(f.state.snapshot(), 'agentSessions')).not.toBe(token);
    token = semanticTableToken(f.state.snapshot(), 'agentSessions');
    f.remove('agentSessions', f.id);
    expect(semanticTableToken(f.state.snapshot(), 'agentSessions')).not.toBe(token);
  });

  it('keeps dependency revisions and owner-worker selections stable under heartbeats', async () => {
    const f = fixture();
    const revision = () => dependencyRevision(f.state.snapshot(), ['agentSessions', 'hosts']);
    const before = revision();
    const select = vi.fn(() => []);
    const runtime = { state: f.state, deadlines: new DeadlineQueue(vi.fn()), assertOwner: vi.fn() } as unknown as OwnerRuntime;
    const worker = createOwnerWorker(runtime, { name: 'probe', tables: ['agentSessions', 'hosts'], select, run: vi.fn(), error: vi.fn() });
    expect(select).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 10; i++) {
      const at = new Date(Date.parse(t1) + i * 1000).toISOString();
      f.write('agentSessions', f.id, { heartbeatAt: at, updatedAt: at });
      f.write('hosts', f.host, { lastContactAt: at, apiCalls: 10 + i });
    }
    expect(revision()).toBe(before);
    expect(select).toHaveBeenCalledTimes(1);
    f.write('agentSessions', f.id, { status: 'ended', endedAt: t1 });
    expect(revision()).not.toBe(before);
    expect(select).toHaveBeenCalledTimes(2);
    await worker.close();
  });
  it('ignores a same-state activity report and sees a state change', () => {
    const f = fixture();
    const activity = (sequence: number, state: string, at: string) => ({
      generation: 'g', binding_generation: 1, native_session_id: 'n', sequence, state, wait_reason: null,
      source: 'claude-hooks', evidence_age_ms: sequence, received_at: at, expires_at: at, changed_at: t0,
    });
    f.write('agentSessions', f.id, { activity: activity(1, 'working', t0) } as never);
    const token = semanticTableToken(f.state.snapshot(), 'agentSessions');
    f.write('agentSessions', f.id, { activity: activity(2, 'working', t1) } as never);
    expect(semanticTableToken(f.state.snapshot(), 'agentSessions')).toBe(token);
    f.write('agentSessions', f.id, { activity: activity(3, 'idle', t1) } as never);
    expect(semanticTableToken(f.state.snapshot(), 'agentSessions')).not.toBe(token);
  });

  it('still fires a deadline derived from a heartbeat at its moved time', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse(t0));
    const f = fixture();
    const errors = vi.fn();
    const runtime = { state: f.state, deadlines: new DeadlineQueue(errors), assertOwner: vi.fn() } as unknown as OwnerRuntime;
    const dueAt = () => Date.parse(f.state.snapshot().sessions.get(f.id)!.heartbeatAt!) + 60_000;
    const run = vi.fn(async () => ({ observed: true as const }));
    const worker = createOwnerWorker(runtime, {
      name: 'stale', tables: ['agentSessions'], error: errors, run,
      select: (snapshot) => [{ key: 'stale', dueAt: Date.parse(snapshot.sessions.get(f.id)!.heartbeatAt!) + 60_000, revision: dependencyRevision(snapshot, ['agentSessions']) }],
    });
    // The heartbeat moves 30 s later; the worker keeps its old timer.
    await vi.advanceTimersByTimeAsync(30_000);
    f.write('agentSessions', f.id, { heartbeatAt: new Date().toISOString() });
    // The old deadline passes: the worker rescans and re-arms, nothing runs.
    await vi.advanceTimersByTimeAsync(31_000);
    expect(run).not.toHaveBeenCalled();
    // The moved deadline fires.
    await vi.advanceTimersByTimeAsync(dueAt() - Date.now());
    expect(run).toHaveBeenCalledTimes(1);
    expect(errors).not.toHaveBeenCalled();
    await worker.close();
  });
});

