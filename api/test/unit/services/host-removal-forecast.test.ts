/**
 * The host page says when a host is removed automatically (D-7). The forecast must be the pruner's
 * own rules, not a second copy: these cases pin the rule choice, the connected exemption and the
 * deadlines that never fire.
 */
import { describe, expect, it } from 'vitest';
import {
  HOST_REMOVAL_REASON,
  hostPruneRules,
  hostRemovalForecast,
  pruneWindowDays,
} from '../../../src/services/host-pruning.js';

const t = Date.parse('2026-12-03T02:15:12Z');
const iso = (x: number) => new Date(x).toISOString();
const hour = 3_600_000;
const day = 24 * hour;

function host(row: Record<string, unknown> = {}) {
  return {
    id: 7, fqdn: 'web01.example.org', status: 'active', engines: 'codex', secure: 1, vip: 0,
    apiCalls: 3, createdAt: iso(t - 90 * day), lastContactAt: iso(t - 20 * day), expiresAt: null,
    internalRole: null, transportPruneGuard: null, registrationAt: null,
    ...row,
  } as never;
}
const offline = { connected: false, lastAt: null };
const online = { connected: true, lastAt: t };

describe('hostRemovalForecast', () => {
  it('names the inactivity window for an installed, offline host', () => {
    const next = hostRemovalForecast(host(), 30, offline, 0, null);
    expect(next).toEqual({ rule: 'inactive', at: t - 20 * day + 30 * day + 1 });
    expect(HOST_REMOVAL_REASON[next!.rule]).toBe('inactive');
  });

  it('names no removal when inactivity pruning is off', () => {
    expect(hostRemovalForecast(host(), 0, offline, 0, null)).toBeNull();
  });

  it('names the temporary expiry, which also removes a connected host', () => {
    const expiresAt = iso(t + 2 * hour);
    expect(hostRemovalForecast(host({ expiresAt }), 30, online, 0, null)).toEqual({ rule: 'expired', at: t + 2 * hour });
    expect(hostRemovalForecast(host({ expiresAt }), 30, offline, 0, null)?.rule).toBe('expired');
  });

  it('names nothing for a connected, installed, non-temporary host', () => {
    expect(hostRemovalForecast(host(), 30, online, 0, null)).toBeNull();
  });

  it('names the 30 minutes of a host that was never installed, even when it is also temporary', () => {
    const created = t - 5 * 60_000;
    const fresh = { apiCalls: 0, createdAt: iso(created), lastContactAt: null };
    expect(hostRemovalForecast(host(fresh), 30, offline, 0, null)).toEqual({ rule: 'never_provisioned', at: created + 30 * 60_000 + 1 });
    const temporary = hostRemovalForecast(host({ ...fresh, expiresAt: iso(created + 2 * hour) }), 30, offline, 0, null);
    expect(temporary?.rule).toBe('never_provisioned');
    expect(HOST_REMOVAL_REASON[temporary!.rule]).toBe('not_installed');
  });

  it('names nothing while the owner waits for hosts to reconnect (infinite grace)', () => {
    expect(hostRemovalForecast(host(), 30, offline, Infinity, null)).toBeNull();
  });

  it('names nothing for an internal host', () => {
    expect(hostRemovalForecast(host({ internalRole: 'rescue', expiresAt: iso(t) }), 30, offline, 0, null)).toBeNull();
  });
});

describe('hostPruneRules', () => {
  it('keeps the pruner order: expiry first, then inactivity, then never installed', () => {
    const rules = hostPruneRules(host({ apiCalls: 0, expiresAt: iso(t), lastContactAt: null }), 30, offline, 0, null);
    expect(rules.map((r) => r.rule)).toEqual(['expired', 'inactive', 'never_provisioned']);
    expect(hostPruneRules(host({ apiCalls: 0, expiresAt: iso(t) }), 30, online, 0, null).map((r) => r.rule)).toEqual(['expired']);
  });
});

describe('pruneWindowDays', () => {
  it('reads the setting as the pruner does', () => {
    expect(pruneWindowDays(undefined)).toBe(30);
    expect(pruneWindowDays('7')).toBe(7);
    expect(pruneWindowDays(90)).toBe(60);
    expect(pruneWindowDays(-1)).toBe(0);
    expect(pruneWindowDays('nope')).toBe(30);
  });
});
