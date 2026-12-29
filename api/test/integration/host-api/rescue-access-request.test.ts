/** A rescue medium that starts against a closed window asks for access, like any other host a person waits at. */
import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildHostApiTestApp } from '../../helpers/build-host-api-app.js';
import { asDatabase, createDbFake } from '../../helpers/db-fake.js';
import { storedRow } from '../../helpers/owner-rows.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';
import { hosts, insecureAuthRequests, versions, type Host } from '../../../src/db/schema.js';
import { encrypt } from '../../../src/security/secret-box.js';
import { actionableRequestCount } from '../../../src/services/access-request-rule.js';
import { makeAdminEventsWriter } from '../../../src/services/admin-events-writer.js';
import { InsecureWindowAdminService } from '../../../src/services/insecure-window-admin.js';
import { wsPublisher } from '../../../src/ws/publisher.js';

const KEY = 'fixture-media-host';
const TOKEN = 'rescue1.1.' + createHmac('sha256', KEY).update('rescue1.1').digest('hex');
const MINUTE = 60_000;
const apps: Array<{ close(): Promise<unknown> }> = [];

async function medium(overrides: Partial<Host> = {}, settings: Array<Record<string, unknown>> = []) {
  const db = createDbFake();
  const keyring = testKeyring();
  const env = loadTestEnv();
  db.tables.set(hosts, [storedRow(hosts, {
    id: 1, fqdn: 'rescue-glacier', apiKey: KEY, apiKeyEnc: encrypt(KEY, keyring), status: 'active', secure: 0,
    engines: 'claude', insecureWindowMinutes: 10, ...overrides,
  }) as unknown as Record<string, unknown>]);
  db.tables.set(versions, settings);
  const app = await buildHostApiTestApp({ db: asDatabase(db), env, keyring });
  apps.push(app);
  const call = (action = 'start', token = TOKEN, engine = 'claude') => app.inject({
    method: 'POST', url: '/rescue/v1/session', headers: { authorization: 'Bearer ' + token, 'x-test-ip': '192.0.2.7' },
    payload: { engine, action, session_id: 'media-session-0001' },
  });
  const admin = new InsecureWindowAdminService({ db: asDatabase(db), env, events: makeAdminEventsWriter(asDatabase(db)) });
  return { db, call, admin, requests: () => db.tables.get(insecureAuthRequests) ?? [] };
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

  it('keeps one request and one notification while a medium keeps asking', async () => {
    const published = vi.spyOn(wsPublisher, 'publish');
    const { call, requests } = await medium();
    await Promise.all([call(), call(), call()]);
    for (let polls = 0; polls < 20; polls += 1) {
      vi.setSystemTime(Date.now() + 10_000);
      expect((await call()).json().code).toBe('rescue_approval_required');
    }
    expect(requests()).toMatchObject([{ status: 'pending' }]);
    expect(published.mock.calls.filter(([type]) => type === 'insecure.requested')).toEqual([
      ['insecure.requested', expect.objectContaining({ host_id: 1, request_id: requests()[0]!.id, live: true })],
    ]);
  });

  it.each(['timeout', 'deny'] as const)('asks again only half an hour after a %s, however often it is polled', async (answer) => {
    const { call, admin, requests } = await medium();
    await call();
    if (answer === 'deny') await admin.deny(Number(requests()[0]!.id));
    else vi.setSystemTime(Date.now() + 5 * MINUTE);
    for (let polls = 0; polls < 30; polls += 1) {
      const refused = await call();
      expect(refused.statusCode).toBe(403);
      expect(refused.json()).toMatchObject({ code: 'rescue_approval_required' });
      vi.setSystemTime(Date.now() + 59_000);
    }
    expect(requests()).toMatchObject([{ status: 'denied' }]);
    vi.setSystemTime(Date.now() + MINUTE);
    await call();
    expect(requests().map((row) => row.status)).toEqual(['denied', 'pending']);
  });

  it('is let in without a request while every untrusted host is', async () => {
    const until = new Date(Date.now() + 60 * MINUTE).toISOString();
    const { call, requests } = await medium({}, [{ name: 'insecure_fleet_window_until', version: until, updatedAt: until }]);
    expect((await call()).json().code).not.toBe('rescue_approval_required');
    expect(requests()).toEqual([]);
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
