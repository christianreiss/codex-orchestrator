import { describe, expect, it } from 'vitest';
import { CommunicatorRouteStats, communicatorRoutePattern } from '../../../src/services/topology/communicator-route-stats.js';

describe('communicator route stats', () => {
  it('collapses ids and drops the query', () => {
    expect(communicatorRoutePattern('/host/agent-sessions/3f2b8c1e-8a4d-4c4e-9b1a-0123456789ab/watchdog/activity?x=1'))
      .toBe('/host/agent-sessions/:id/watchdog/activity');
    expect(communicatorRoutePattern('/admin/hosts/42/vip')).toBe('/admin/hosts/:n/vip');
  });

  it('counts per route, errors and a rolling window', () => {
    let now = Date.parse('2026-12-04T06:00:00Z');
    const stats = new CommunicatorRouteStats(() => now);
    const id = '3f2b8c1e-8a4d-4c4e-9b1a-0123456789ab';
    for (let i = 0; i < 3; i++) stats.count('post', `/host/agent-sessions/${id}/watchdog/activity`, 200);
    stats.count('POST', `/host/agent-sessions/${id}/watchdog/activity`, 409);
    stats.count('POST', '/auth', 200);
    let snap = stats.snapshot();
    expect(snap.routes[0]).toMatchObject({ route: 'POST /host/agent-sessions/:id/watchdog/activity', total: 4, errors: 1, recent: 4 });
    expect(snap.routes[1]).toMatchObject({ route: 'POST /auth', total: 1, recent: 1 });
    now += 16 * 60_000;
    stats.count('POST', '/auth', 200);
    snap = stats.snapshot();
    expect(snap.routes[0]).toMatchObject({ route: 'POST /auth', total: 2, recent: 1 });
    expect(snap.routes[1]).toMatchObject({ total: 4, recent: 0 });
  });

  it('bounds the number of routes', () => {
    const stats = new CommunicatorRouteStats();
    for (let i = 0; i < 450; i++) stats.count('GET', `/r${i}`, 200);
    const routes = stats.snapshot().routes;
    expect(routes.length).toBe(401);
    expect(routes.find((r) => r.route.startsWith('OTHER'))?.total).toBe(50);
  });
});
