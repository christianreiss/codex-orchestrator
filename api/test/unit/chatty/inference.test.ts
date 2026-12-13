import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ChattyInference } from '../../../src/services/chatty/inference.js';
import { DEFAULT_SETTINGS } from '../../../src/services/chatty/contracts.js';
import { ServiceUnavailableError } from '../../../src/http/errors.js';
import { memoryOwner } from '../../helpers/memory-owner.js';

const f = vi.hoisted(() => ({
  release: vi.fn(),
  acquire: vi.fn(),
  usage: vi.fn(),
  flag: vi.fn(),
  canonical: vi.fn(),
  auth: vi.fn(),
  owner: vi.fn(),
}));
vi.mock('../../../src/services/gateway-backends.js', () => ({
  createGatewayBackends: () => ({
    get: () => ({
      models: {
        catalog: async () => [{ id: 'model', display_name: 'Model' }],
        resolve: async (value: string | undefined) => value ?? 'model',
      },
    }),
  }),
}));
vi.mock('../../../src/services/engine-switch.js', () => ({
  readFleetEngineState: async () => ({ codex: true, claude: true, grok: true, kimi: true }),
  assertFleetEngineEnabledForAdmin: async () => {},
}));
vi.mock('../../../src/services/provider-accounts.js', () => ({
  ProviderAccountsService: class {
    usage = f.usage;
    acquire = f.acquire;
    release = f.release;
    heartbeat = async () => {};
    countLeasable = async () => 1;
  },
}));
vi.mock('../../../src/services/account-reserve.js', () => ({ assertQuotaReserve: async () => {}, readAccountReserve: async () => 0 }));
vi.mock('../../../src/services/quota-policy.js', () => ({ readQuotaPolicy: async () => ({ effective: { unlimited: false } }) }));
vi.mock('../../../src/services/settings.js', () => ({
  SettingsService: class {
    getFlag = f.flag;
    getInt = async () => 90;
  },
}));
vi.mock('../../../src/services/runner-validation.js', () => ({
  createRunnerValidationService: () => ({
    resolveCanonicalPayload: f.canonical,
    canonicalAuthFromPayload: (row: unknown) => (row ? f.auth() : null),
  }),
}));
vi.mock('../../../src/services/grok-auth-owner.js', () => ({
  createGrokAuthOwner: () => ({ ensureFresh: f.owner }),
}));
vi.mock('../../../src/services/runner-client.js', () => ({ createRunnerClient: () => ({}) }));

const at = '2026-12-12T00:00:00Z';
/** One enabled account with a verified login per engine. */
const pool = (credential: object) => ({
  providerAccounts: ['codex', 'claude', 'grok'].map((engine, i) => ({
    id: i + 1, engine, label: engine, identityKey: engine, state: 'enabled', payloadId: i + 1, generation: 1,
    reservePercent: 0, createdAt: at, updatedAt: at,
  })),
  authPayloads: ['codex', 'claude', 'grok'].map((engine, i) => ({
    id: i + 1, accountId: i + 1, engine, lastRefresh: at, sha256: 'a'.repeat(64), createdAt: at, generation: 1,
    verificationState: 'verified', sourceKind: 'host', credentialKind: `${engine}_oauth`, accessExpiresAt: '2099-01-01T00:00:00Z',
    ...credential,
  })),
});

function setup(responses: Response[], credential: object = {}) {
  const { db } = memoryOwner(pool(credential));
  const request = vi.fn(async (url: string | URL | Request, _options?: RequestInit) =>
    String(url).endsWith('/capabilities')
      ? Response.json({ protocol: 1, engines: ['codex', 'claude', 'grok', 'kimi'] })
      : responses.shift()!,
  );
  const inference = new ChattyInference(
    {
      db,
      keyring: {},
      env: { AUTH_RUNNER_URL: 'http://runner:8080/verify', AUTH_RUNNER_SHARED_SECRET: 'shared-test' },
    } as never,
    request as typeof fetch,
  );
  return { inference, request };
}
const answer = () => Response.json({ protocol: 1, response: { kind: 'answer', text: 'Hallo', sources: [] } });
const signal = () => new AbortController().signal;
beforeEach(() => {
  vi.resetAllMocks();
  f.acquire.mockResolvedValue({ account: { id: 1 } });
  f.release.mockResolvedValue(undefined);
  f.usage.mockResolvedValue({});
  f.flag.mockResolvedValue(false);
  f.canonical.mockResolvedValue({ id: 1 });
  f.auth.mockReturnValue({ tokens: { access_token: 'test-only' } });
  f.owner.mockResolvedValue({ auth: { access_token: 'grok-access-only' } });
});
describe('Chatty provider protocol and selection', () => {
  it('falls back automatically, reports the actual engine and releases both leases', async () => {
    const { inference, request } = setup([new Response('', { status: 502 }), answer()]);
    const result = await inference.run('hello', { engine: null, model: null }, DEFAULT_SETTINGS, signal());
    expect(result).toMatchObject({ engine: 'claude', fallback: true });
    expect(f.release).toHaveBeenCalledTimes(2);
    const turns = request.mock.calls.filter(([url]) => String(url).endsWith('/turn'));
    expect(turns.map(([, options]) => JSON.parse(String(options?.body)).engine)).toEqual(['codex', 'claude']);
    expect(turns[0]![1]?.headers).toMatchObject({ 'x-runner-auth': 'shared-test' });
  });
  it('does not silently change a manual engine choice', async () => {
    const { inference, request } = setup([new Response('', { status: 502 }), answer()]);
    await expect(
      inference.run('hello', { engine: 'codex', model: 'model' }, DEFAULT_SETTINGS, signal()),
    ).rejects.toThrow();
    expect(request.mock.calls.filter(([url]) => String(url).endsWith('/turn'))).toHaveLength(1);
    expect(f.release).toHaveBeenCalledTimes(1);
  });
  it('repairs malformed output once within the same account lease', async () => {
    const { inference, request } = setup([
      Response.json({ protocol: 1, response: { kind: 'shell' } }),
      answer(),
    ]);
    expect(
      (await inference.run('hello', { engine: 'codex', model: null }, DEFAULT_SETTINGS, signal())).response
        .kind,
    ).toBe('answer');
    expect(f.acquire).toHaveBeenCalledTimes(1);
    expect(f.release).toHaveBeenCalledTimes(1);
    expect(request.mock.calls.filter(([url]) => String(url).endsWith('/turn'))).toHaveLength(2);
  });
  it('checks quota again on the actual leased account', async () => {
    f.flag.mockResolvedValue(true);
    f.usage
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({})
      .mockResolvedValue({ weekly_used_percent: 99 });
    // The exhausted account is excluded and the pool asked again; with none left, the quota refusal stands.
    f.acquire
      .mockResolvedValueOnce({ account: { id: 1 } })
      .mockRejectedValueOnce(new ServiceUnavailableError('No verified provider account available', 'account_unavailable'));
    const { inference, request } = setup([answer()]);
    await expect(
      inference.run('hello', { engine: 'codex', model: null }, DEFAULT_SETTINGS, signal()),
    ).rejects.toThrow('quota');
    expect(request.mock.calls.filter(([url]) => String(url).endsWith('/turn'))).toHaveLength(0);
    expect(f.release).toHaveBeenCalledTimes(1);
  });
  it('requires a usable canonical payload and never treats a gateway key as upstream access', async () => {
    const { inference } = setup([], { credentialKind: null, accessExpiresAt: null });
    expect((await inference.availability(DEFAULT_SETTINGS)).map((e) => [e.engine, e.ready, e.reason])).toEqual(
      DEFAULT_SETTINGS.engine_order.map((engine) => [
        engine, false, engine === 'kimi' ? 'verified_account_required' : 'canonical_auth_unavailable',
      ]),
    );
    expect(f.acquire).not.toHaveBeenCalled();
  });
  it('uses the Grok refresh owner and sends only its runtime projection', async () => {
    const { inference, request } = setup([answer()]);
    await inference.run('hello', { engine: 'grok', model: null }, DEFAULT_SETTINGS, signal());
    expect(f.owner).toHaveBeenCalledTimes(1);
    const body = request.mock.calls.find(([url]) => String(url).endsWith('/turn'))![1]?.body;
    expect(JSON.parse(String(body)).auth_json).toEqual({ access_token: 'grok-access-only' });
  });
  it('does not advertise a verified but expired access token as ready', async () => {
    const { inference } = setup([], { accessExpiresAt: '2020-01-01T00:00:00Z' });
    expect(
      (await inference.availability(DEFAULT_SETTINGS)).find((engine) => engine.engine === 'codex'),
    ).toMatchObject({ ready: false, reason: 'credential_expired' });
  });
});
