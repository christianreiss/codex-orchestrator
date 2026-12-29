/** A rescue medium that starts against a closed window asks for access, like any other host a person waits at. */
import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildHostApiTestApp } from '../../helpers/build-host-api-app.js';
import { asDatabase, createDbFake } from '../../helpers/db-fake.js';
import { addRow, storedRow } from '../../helpers/owner-rows.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';
import { hosts, insecureAuthRequests, insecureDomainAllows, versions, type Host } from '../../../src/db/schema.js';
import { pendingWithInterest } from '../../../src/control-plane/state/admission-interest.js';
import { requireOwnerRuntime } from '../../../src/control-plane/state/runtime.js';
import { insecureMaintenanceObligations } from '../../../src/ops/maintenance-obligations.js';
import { encrypt } from '../../../src/security/secret-box.js';
import { actionableRequestCount } from '../../../src/services/access-request-rule.js';
import { makeAdminEventsWriter } from '../../../src/services/admin-events-writer.js';
import { OwnerCompanionPush } from '../../../src/services/companion/push-owner.js';
import { InsecureWindowAdminService } from '../../../src/services/insecure-window-admin.js';
import { wsPublisher } from '../../../src/ws/publisher.js';
import type { RouteContext } from '../../../src/routes/index.js';

const KEY = 'fixture-media-host';
const TOKEN = 'rescue1.1.' + createHmac('sha256', KEY).update('rescue1.1').digest('hex');
const MINUTE = 60_000;
const apps: Array<{ close(): Promise<unknown> }> = [];

interface Stored { settings?: Array<Record<string, unknown>>; domainRules?: Array<Record<string, unknown>>; requests?: Array<Record<string, unknown>> }
async function medium(overrides: Partial<Host> = {}, stored: Stored = {}) {
  const db = createDbFake();
  const keyring = testKeyring();
  const env = { ...loadTestEnv(), COMPANION_FIREBASE_PROJECT_ID: 'test', COMPANION_FIREBASE_CREDENTIAL_FILE: '/not-read' };
  db.tables.set(hosts, [storedRow(hosts, {
    id: 1, fqdn: 'rescue-glacier', apiKey: KEY, apiKeyEnc: encrypt(KEY, keyring), status: 'active', secure: 0,
    engines: 'claude', insecureWindowMinutes: 10, ...overrides,
  }) as unknown as Record<string, unknown>]);
  db.tables.set(versions, stored.settings ?? []);
  db.tables.set(insecureDomainAllows, stored.domainRules ?? []);
  db.tables.set(insecureAuthRequests, stored.requests ?? []);
  const app = await buildHostApiTestApp({ db: asDatabase(db), env, keyring });
  apps.push(app);
  const call = (action = 'start', token = TOKEN, engine = 'claude') => app.inject({
    method: 'POST', url: '/rescue/v1/session', headers: { authorization: 'Bearer ' + token, 'x-test-ip': '192.0.2.7' },
    payload: { engine, action, session_id: 'media-session-0001' },
  });
  const admin = new InsecureWindowAdminService({ db: asDatabase(db), env, events: makeAdminEventsWriter(asDatabase(db)) });
  const requests = () => db.tables.get(insecureAuthRequests) ?? [];
  /** Asks every ten seconds, as the glacier console does; `each` is what the server does in between. */
  const poll = async (duration: number, each: () => unknown = () => {}) => {
    for (const end = Date.now() + duration; Date.now() < end; vi.setSystemTime(Date.now() + 10_000)) {
      const refused = await call();
      expect(refused.statusCode).toBe(403);
      expect(refused.json()).toMatchObject({ code: 'rescue_approval_required' });
      await each();
    }
  };
  return { db, call, poll, admin, requests, statuses: () => requests().map((row) => row.status) };
}
const waiting = async (admin: InsecureWindowAdminService) => actionableRequestCount(await admin.listPending(), Date.now());

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); });
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

describe('a rescue start against a closed window', () => {
  it('raises one request an operator can answer, although the launcher asked only once', async () => {
    const { call, admin, requests } = await medium();
    const refused = await call();
    expect(refused.statusCode).toBe(403);
    expect(refused.json()).toMatchObject({ code: 'rescue_approval_required' });
    expect(requests()).toMatchObject([{ hostId: 1, status: 'pending', engine: 'claude', requestIp: '192.0.2.7' }]);
    expect(await waiting(admin)).toBe(1);

    // No poll for almost the whole five minutes: somebody still stands at the medium.
    vi.setSystemTime(Date.now() + 4 * MINUTE);
    expect(await waiting(admin)).toBe(1);
    const asked = Date.now();
    const { host, windowMinutes } = await admin.approve(Number(requests()[0]!.id), null);
    expect(windowMinutes).toBe(480);
    expect(host.insecureEnabledUntil!.getTime()).toBe(asked + 480 * MINUTE);
    // Past the window now: what is missing in this fixture is a Claude account.
    expect((await call()).json().code).not.toBe('rescue_approval_required');
    expect(requests()).toHaveLength(1);
  });

  it.each([
    ['the worker retires it', true],
    ['the next start finds it timed out', false],
  ])('raises one request and one push in a long series of starts (%s)', async (_name, worker) => {
    const published = vi.spyOn(wsPublisher, 'publish');
    const { db, call, poll, admin, statuses, requests } = await medium();
    const owner = requireOwnerRuntime(db);
    const push = new OwnerCompanionPush({ db: asDatabase(db), env: loadTestEnv(), keyring: testKeyring() } as RouteContext, { configured: true, send: vi.fn() } as never);
    await addRow(db, 'adminUsers', { id: 1, active: 1, accessLevel: 'owner' } as never);
    await addRow(db, 'companionDevices', { id: 'phone', userId: 1, notifications: 1, pushProtocol: 2, revokedAt: null, expiresAt: '2999-01-01T00:00:00.000Z', pushTokenDigest: 'x', eventCursor: 0 } as never);
    const pushed = new Set<string>();
    await Promise.all([call(), call(), call()]);
    await poll(3 * 60 * MINUTE, async () => {
      if (worker) await admin.sweepStaleRequests();
      for (const work of push.obligations(owner.state.snapshot())) if (work.key.startsWith('approval:')) pushed.add(work.key);
    });
    expect(statuses()).toEqual(['denied']);
    expect([...pushed]).toEqual([`approval:phone:${requests()[0]!.id}`]);
    expect(published.mock.calls.filter(([type]) => type === 'insecure.requested')).toEqual([
      ['insecure.requested', expect.objectContaining({ host_id: 1, request_id: requests()[0]!.id, live: true })],
    ]);
  });

  it('asks again for every start of a launcher that asks once', async () => {
    const { call, statuses } = await medium();
    await call();
    vi.setSystemTime(Date.now() + 6 * MINUTE);
    expect((await call()).json().code).toBe('rescue_approval_required');
    expect(statuses()).toEqual(['denied', 'pending']);
  });

  it('takes a denial for the whole series, and asks again once the medium was started anew', async () => {
    const { poll, admin, requests, statuses } = await medium();
    await poll(MINUTE);
    await admin.deny(Number(requests()[0]!.id));
    await poll(60 * MINUTE);
    expect(statuses()).toEqual(['denied']);
    vi.setSystemTime(Date.now() + 2 * MINUTE);
    await poll(10 * MINUTE);
    expect(statuses()).toEqual(['denied', 'denied']);
  });

  it('counts a request that a new series joined as its own', async () => {
    const { call, poll, statuses } = await medium();
    await call();
    vi.setSystemTime(Date.now() + 3 * MINUTE);
    await poll(30 * MINUTE);
    expect(statuses()).toEqual(['denied']);
  });

  it('waits out the ordinary minute after a denial when the medium is started anew at once', async () => {
    const { call, poll, admin, requests, statuses } = await medium();
    await call();
    vi.setSystemTime(Date.now() + 2 * MINUTE);
    await admin.deny(Number(requests()[0]!.id));
    vi.setSystemTime(Date.now() + 10_000);
    await poll(50_000);
    expect(statuses()).toEqual(['denied']);
    await poll(20_000);
    expect(statuses()).toEqual(['denied', 'pending']);
  });

  describe('after a restart of the server', () => {
    const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
    const denied = (minutes: number) => ({
      id: 7, hostId: 1, status: 'denied', requestIp: null, engine: 'claude',
      requestedAt: ago((minutes + 5) * MINUTE), resolvedAt: ago(minutes * MINUTE), updatedAt: ago(minutes * MINUTE),
    });
    it('does not ring again for a series whose request ended less than half an hour ago', async () => {
      const { poll, statuses } = await medium({}, { requests: [denied(29)] });
      await poll(60 * MINUTE);
      expect(statuses()).toEqual(['denied']);
    });
    it('asks for a medium that starts later than that', async () => {
      const { call, statuses } = await medium({}, { requests: [denied(30)] });
      await call();
      expect(statuses()).toEqual(['denied', 'pending']);
    });
    it('keeps the request that was waiting, also when nobody asks for a while', async () => {
      const before = await medium();
      await before.call();
      vi.setSystemTime(Date.now() + 2 * MINUTE);
      const after = await medium({}, { requests: before.requests().map((row) => ({ ...row })) });
      expect(await after.admin.listPending()).toMatchObject([{ host_id: 1, status: 'pending' }]);
      await after.poll(MINUTE);
      expect(await waiting(after.admin)).toBe(1);
      await after.poll(30 * MINUTE);
      expect(after.statuses()).toEqual(['denied']);
    });
  });

  it('asks although the fleet window and a domain rule let other hosts in, and only its own window admits it', async () => {
    const at = new Date().toISOString();
    const until = new Date(Date.now() + 60 * MINUTE).toISOString();
    const { db, call, admin, requests } = await medium({}, {
      settings: [{ name: 'insecure_fleet_window_until', version: until, updatedAt: at }],
      domainRules: [{ id: 1, domain: 'rescue-glacier', windowMinutes: 480, enabledUntil: null, revokedAt: null, createdAt: at, updatedAt: at }],
    });
    const owner = requireOwnerRuntime(db);
    const window = () => owner.state.snapshot().hosts.get(1)!.insecureEnabledUntil;
    for (let polls = 0; polls < 3; polls += 1) {
      const refused = await call();
      expect(refused.statusCode).toBe(403);
      expect(refused.json()).toMatchObject({ code: 'rescue_approval_required' });
      vi.setSystemTime(Date.now() + MINUTE);
    }
    expect(window()).toBeNull();
    // Neither the list, which retires stale requests, nor the worker takes it for settled.
    expect(await waiting(admin)).toBe(1);
    const due = insecureMaintenanceObligations(owner.state.snapshot(), Date.now(), (row) => pendingWithInterest(owner, row))
      .filter((work) => work.key.startsWith('approval:') && work.dueAt <= Date.now());
    expect(due).toEqual([]);
    expect(requests()).toMatchObject([{ status: 'pending' }]);

    await admin.approve(Number(requests()[0]!.id), null);
    expect(window()!.getTime()).toBe(Date.now() + 480 * MINUTE);
    expect((await call()).json().code).not.toBe('rescue_approval_required');
  });
});

it('opens the window for eight hours when an operator names no length, unlike for any other host', async () => {
  const rescue = await medium();
  expect((await rescue.admin.enable(1, null)).insecureWindowMinutes).toBe(480);
  const chosen = await medium();
  expect((await chosen.admin.enable(1, 60)).insecureWindowMinutes).toBe(60);
  const ordinary = await medium({ fqdn: 'web01.example.com' });
  expect((await ordinary.admin.enable(1, null)).insecureWindowMinutes).toBe(10);
});

describe('what raises no request', () => {
  it.each([
    ['a token of another key', {}, 'start', 'rescue1.1.' + '0'.repeat(64), 'claude', 401],
    ['the host API key', {}, 'start', KEY, 'claude', 401],
    ['a suspended host', { status: 'suspended' }, 'start', TOKEN, 'claude', 401],
    ['an expired host', { expiresAt: '2026-01-01T00:00:00Z' }, 'start', TOKEN, 'claude', 401],
    ['a host that is no rescue medium', { fqdn: 'web01.example.com' }, 'start', TOKEN, 'claude', 401],
    ['a trusted host', { secure: 1 }, 'start', TOKEN, 'claude', 401],
    ['the heartbeat of a session whose access was closed', {}, 'heartbeat', TOKEN, 'claude', 403],
    ['an engine this host does not run', {}, 'start', TOKEN, 'codex', 403],
    ['a version check', {}, 'version', TOKEN, 'claude', 200],
    ['a release', {}, 'release', TOKEN, 'claude', 200],
  ] as Array<[string, Partial<Host>, string, string, string, number]>)('%s', async (_name, overrides, action, token, engine, status) => {
    const { db, call, requests } = await medium(overrides);
    const response = await call(action, token, engine);
    expect(response.statusCode).toBe(status);
    if (status === 403) expect(response.json().code).toBe('rescue_approval_required');
    expect(requests()).toEqual([]);
    expect(db.updates.filter((write) => write.table === hosts)).toEqual([]);
  });
});
