import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildRouteApp } from '../../helpers/build-route-app.js';
import { createDbFake } from '../../helpers/db-fake.js';
import { logs, providerAccounts } from '../../../src/db/schema.js';
import { DEFAULT_QUOTA_POLICY } from '../../../src/services/quota-policy.js';
import { ForbiddenError } from '../../../src/http/errors.js';
import { registerCompanionAccountActions } from '../../../src/routes/companion/account-actions.js';
import * as actions from '../../../src/services/account-actions.js';

// The shared actions are covered by the console route tests; here they are spied so the route layer is what is tested.
vi.mock('../../../src/services/account-actions.js', async (original) => {
  const actual = await original<typeof import('../../../src/services/account-actions.js')>();
  return {
    ...actual,
    updateAccount: vi.fn(async () => ({ status: 'ok', state: 'paused', state_changed: true, reserve_percent: 0, reserve_changed: false })),
    startDrain: vi.fn(async (_d, id: number) => ({ account_id: id, drain: { target_percent: 80 } })),
    stopAccountDrain: vi.fn(async (_d, id: number) => ({ account_id: id, drain: null })),
    verifyAccount: vi.fn(async (_c, _v, id: number) => ({ account_id: id, verification_state: 'verified' })),
    createAccountVerifier: vi.fn(() => ({})),
  };
});
vi.mock('../../../src/services/account-switch.js', () => ({ AccountSwitchService: class {} }));
vi.mock('../../../src/services/account-live-proof.js', () => ({ accountProverFor: () => async () => ({}) }));

let app: FastifyInstance;
let db: ReturnType<typeof createDbFake>;
let capabilities: string[];
const principal = { user: { email: 'chris@example.test', name: 'Chris' }, device: { id: 7 } };
const ACTOR = 'chris@example.test via app device #7';

beforeEach(async () => {
  capabilities = ['auth.read_metadata', 'auth.manage'];
  vi.clearAllMocks();
  app = await buildRouteApp();
  db = createDbFake();
  db.tables.set(providerAccounts, [{ id: 1, engine: 'claude', state: 'enabled', label: 'Account' }]);
  await registerCompanionAccountActions(app, { db: db as never, env: {} as never, keyring: {} as never }, {
    auth: async (_req, capability) => {
      if (!capabilities.includes(capability)) throw new ForbiddenError('Capability required', 'capability_required');
      return principal;
    },
  });
});
afterEach(async () => { await app.close(); });

describe('companion account actions', () => {
  it('runs every action with the device actor', async () => {
    const patch = await app.inject({ method: 'PATCH', url: '/companion/v1/accounts/1', payload: { state: 'paused', reserve_percent: 20 } });
    expect(patch.statusCode, patch.body).toBe(200);
    expect(actions.updateAccount).toHaveBeenCalledWith(expect.anything(), 1, { state: 'paused', reserve_percent: 20 }, ACTOR);

    const drain = await app.inject({ method: 'POST', url: '/companion/v1/accounts/1/drain', payload: { target_percent: 80, overdrive: true } });
    expect(drain.json()).toMatchObject({ account_id: 1 });
    expect(actions.startDrain).toHaveBeenCalledWith(expect.anything(), 1, { target_percent: 80, overdrive: true }, ACTOR);

    expect((await app.inject({ method: 'DELETE', url: '/companion/v1/accounts/1/drain' })).json()).toMatchObject({ account_id: 1, drain: null });
    expect(actions.stopAccountDrain).toHaveBeenCalledWith(expect.anything(), 1, ACTOR);

    expect((await app.inject({ method: 'POST', url: '/companion/v1/accounts/1/verify' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/companion/v1/accounts/1/verify', payload: {} })).statusCode).toBe(200);
    expect(actions.verifyAccount).toHaveBeenCalledWith(expect.anything(), expect.anything(), 1, ACTOR);
  });

  it('reads and writes the account quota policy without emulation and audits the actor', async () => {
    const policy = { ...DEFAULT_QUOTA_POLICY, short_warn_percent: 70 };
    const put = await app.inject({ method: 'PUT', url: '/companion/v1/accounts/1/quota-policy', payload: { policy } });
    expect(put.statusCode, put.body).toBe(200);
    expect(put.json()).toMatchObject({ override: policy, effective: policy });
    expect(put.json()).not.toHaveProperty('emulation');
    const audit = (db.tables.get(logs) ?? []) as Array<{ action: string; details: string }>;
    expect(audit.find((r) => r.action === 'quota.policy.updated')?.details).toContain(ACTOR);
    expect((await app.inject({ method: 'GET', url: '/companion/v1/accounts/1/quota-policy' })).json()).toMatchObject({ override: policy });
    expect((await app.inject({ method: 'PUT', url: '/companion/v1/accounts/1/quota-policy', payload: { policy: null } })).json()).toMatchObject({ override: null });
    expect((await app.inject({ method: 'PUT', url: '/companion/v1/accounts/1/quota-policy', payload: { policy, emulation: { enabled: false } } })).statusCode).toBe(422);
    expect((await app.inject({ method: 'GET', url: '/companion/v1/accounts/999/quota-policy' })).statusCode).toBe(404);
  });

  it('refuses without auth.manage', async () => {
    capabilities = ['auth.read_metadata'];
    for (const [method, url, payload] of [
      ['PATCH', '/companion/v1/accounts/1', { state: 'paused' }],
      ['POST', '/companion/v1/accounts/1/drain', {}],
      ['DELETE', '/companion/v1/accounts/1/drain', undefined],
      ['POST', '/companion/v1/accounts/1/verify', {}],
      ['GET', '/companion/v1/accounts/1/quota-policy', undefined],
      ['PUT', '/companion/v1/accounts/1/quota-policy', { policy: null }],
    ] as const) {
      const response = await app.inject({ method, url, payload });
      expect(response.statusCode, `${method} ${url}`).toBe(403);
    }
    expect(actions.updateAccount).not.toHaveBeenCalled();
  });

  it('keeps label, removal and unknown fields console-only', async () => {
    for (const payload of [{ label: 'x' }, { state: 'removing' }, { state: 'paused', extra: 1 }, { reserve_percent: 51 }, { reserve_percent: 1.5 }]) {
      const response = await app.inject({ method: 'PATCH', url: '/companion/v1/accounts/1', payload });
      expect(response.statusCode, JSON.stringify(payload)).toBe(422);
    }
    expect((await app.inject({ method: 'POST', url: '/companion/v1/accounts/1/drain', payload: { pull: true } })).statusCode).toBe(422);
    expect((await app.inject({ method: 'POST', url: '/companion/v1/accounts/1/verify', payload: { x: 1 } })).statusCode).toBe(422);
    expect((await app.inject({ method: 'PATCH', url: '/companion/v1/accounts/abc', payload: { state: 'paused' } })).statusCode).toBe(422);
    expect(actions.updateAccount).not.toHaveBeenCalled();
  });
});
