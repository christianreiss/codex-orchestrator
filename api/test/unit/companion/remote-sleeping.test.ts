import { afterEach, describe, expect, it, vi } from 'vitest';

const daemonSessions = vi.hoisted(() => ({ rows: [] as Array<Record<string, unknown>> }));
vi.mock('../../../src/control-plane/state/runtime.js', async (original) => ({
  ...(await original<typeof import('../../../src/control-plane/state/runtime.js')>()),
  ownerRuntimeFor: () => ({
    assertOwner() {},
    state: { snapshot: () => ({ table: (name: string) => ({ all: () => (name === 'hostDaemonSessions' ? daemonSessions.rows : []) }) }) },
  }),
}));

const { CompanionRemote, daemonResumable, withSleepingLiveness } = await import('../../../src/services/companion/remote.js');

const ctx = { db: {}, env: {}, keyring: {} } as never;
const host = (startable: boolean) => ({ host_id: 7, startable, engines: ['claude'] });
const remote = { id: 'd1', hostId: 7, sessionId: 'p1', addressId: 'a1', engine: 'claude', status: 'idle' };
const bound = { id: 'p1', liveness: 'offline', upstream_session_id: 'u1', needs_operator: { kind: 'question', since: '2026-11-30T10:00:00Z' } };
const other = { id: 'p2', liveness: 'live' };

describe('admin snapshot sleeping overlay', () => {
  afterEach(() => vi.restoreAllMocks());

  it('marks a Portal session bound to a resumable daemon session sleeping, and leaves the rest', async () => {
    daemonSessions.rows = [remote];
    vi.spyOn(CompanionRemote.prototype, 'hosts').mockResolvedValue([host(true)] as never);
    const rows = await withSleepingLiveness(ctx, [bound, other]);
    expect(rows.map((r) => [r.id, r.liveness])).toEqual([['p1', 'sleeping'], ['p2', 'live']]);
  });

  it('keeps the own liveness on a host that cannot start work, without an upstream id or while running', async () => {
    vi.spyOn(CompanionRemote.prototype, 'hosts').mockResolvedValue([host(false)] as never);
    daemonSessions.rows = [remote];
    expect((await withSleepingLiveness(ctx, [bound]))[0]!.liveness).toBe('offline');
    vi.spyOn(CompanionRemote.prototype, 'hosts').mockResolvedValue([host(true)] as never);
    expect((await withSleepingLiveness(ctx, [{ ...bound, upstream_session_id: null }]))[0]!.liveness).toBe('offline');
    daemonSessions.rows = [{ ...remote, status: 'running' }];
    expect((await withSleepingLiveness(ctx, [bound]))[0]!.liveness).toBe('offline');
    expect(daemonResumable(remote as never, bound, { startable: true, engines: ['codex'] })).toBe(false);
  });

  it('never hides the snapshot when the daemon read fails', async () => {
    daemonSessions.rows = [remote];
    vi.spyOn(CompanionRemote.prototype, 'hosts').mockRejectedValue(new Error('daemon view down'));
    expect(await withSleepingLiveness(ctx, [bound])).toEqual([bound]);
  });
});
