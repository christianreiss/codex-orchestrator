import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CLAUDE_MODELS_URL,
  claudeModelAccessDueAt,
  claudeModelAccessKey,
  claudeModelAccessStateOf,
  decisiveModelAccess,
  fetchClaudeModels,
  parseClaudeModelAccessState,
  readClaudeModelAccess,
  setClaudeModelsFetch,
  type ClaudeModelAccessState,
} from '../../../src/services/claude-model-access.js';
import { claudeModelAccessObligations } from '../../../src/ops/provider-obligations.js';
import { ProviderAccountsService } from '../../../src/services/provider-accounts.js';
import { AccountSwitchService } from '../../../src/services/account-switch.js';
import { afterClaudeModelAccess, MODEL_LIST_ACTOR } from '../../../src/services/account-usage-refresh.js';
import { logs } from '../../../src/db/schema.js';
import type { CanonicalPayloadRow } from '../../../src/services/runner-validation.js';
import { memoryOwner, type MemoryOwner } from '../../helpers/memory-owner.js';
import { testKeyring } from '../../helpers/test-keyring.js';

const NOW = Date.parse('2026-12-20T12:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString();
const state = (patch: Partial<ClaudeModelAccessState> = {}): ClaudeModelAccessState => ({
  checked_at: iso(NOW - 60_000),
  outcome: 'served',
  reason: null,
  payload_id: 11,
  mythos_models: ['claude-mythos-5-2'],
  failures: 0,
  next_at: iso(NOW - 60_000),
  ...patch,
});
const models = (...ids: string[]) => new Response(JSON.stringify({ data: ids.map((id) => ({ type: 'model', id })), has_more: false }), { status: 200 });

const owners: MemoryOwner[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  setClaudeModelsFetch(null);
  for (const owner of owners.splice(0)) owner.close();
});

describe('Claude model list: when it is read', () => {
  it('reads once per canonical head and never without one', () => {
    expect(claudeModelAccessDueAt({ payloadId: null, state: null })).toBeNull();
    expect(claudeModelAccessDueAt({ payloadId: 11, state: null })).toBe(0);
    for (const outcome of ['served', 'not_served', 'access_expired', 'no_credentials', 'rejected'] as const) {
      expect(claudeModelAccessDueAt({ payloadId: 11, state: state({ outcome }) }), outcome).toBeNull();
      // A new login or a refreshed token is a new head: read again at once.
      expect(claudeModelAccessDueAt({ payloadId: 12, state: state({ outcome }) }), outcome).toBe(0);
    }
  });

  it('retries an inconclusive read after its backoff, on the same head only', () => {
    expect(claudeModelAccessDueAt({ payloadId: 11, state: state({ outcome: 'unavailable', next_at: iso(NOW + 300_000) }) })).toBe(NOW + 300_000);
    expect(claudeModelAccessDueAt({ payloadId: 11, state: state({ outcome: 'unavailable', next_at: 'nonsense' }) })).toBe(0);
  });

  it('reads an unreadable record as no record', () => {
    expect(parseClaudeModelAccessState('{')).toBeNull();
    expect(parseClaudeModelAccessState(null)).toBeNull();
    expect(parseClaudeModelAccessState(JSON.stringify({ ...state(), mythos_models: 'x' }))?.mythos_models).toEqual([]);
  });

  it('is decisive only with served/not_served for the current head', () => {
    expect(decisiveModelAccess({ payloadId: 11 }, state())).toEqual({ served: true, checked_at: iso(NOW - 60_000), mythos_models: ['claude-mythos-5-2'] });
    expect(decisiveModelAccess({ payloadId: 11 }, state({ outcome: 'not_served', mythos_models: [] }))).toMatchObject({ served: false });
    expect(decisiveModelAccess({ payloadId: 12 }, state())).toBeNull();
    expect(decisiveModelAccess({ payloadId: 11 }, state({ outcome: 'access_expired' }))).toBeNull();
    expect(decisiveModelAccess({ payloadId: 11 }, null)).toBeNull();
  });
});

describe('Claude model list: the request', () => {
  it('sends the OAuth access token with the OAuth beta and Claude Code user agent, and returns the ids', async () => {
    const fetchMock = vi.fn(async (..._args: unknown[]) => models('claude-fable-5-2', 'claude-mythos-5-2'));
    setClaudeModelsFetch(fetchMock as unknown as typeof fetch);
    expect(await fetchClaudeModels('sk-ant-oat01-test', '2.1.353')).toEqual({ status: 'ok', ids: ['claude-fable-5-2', 'claude-mythos-5-2'] });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(CLAUDE_MODELS_URL);
    expect(init.method).toBe('GET');
    expect(init.headers).toMatchObject({
      Authorization: 'Bearer sk-ant-oat01-test',
      'anthropic-beta': 'oauth-2025-04-20',
      'anthropic-version': '2023-06-01',
      'User-Agent': expect.stringContaining('claude-cli/2.1.353'),
    });
  });

  it('classifies refusals, rate limits and odd answers without guessing', async () => {
    const answer = async (response: Response) => {
      setClaudeModelsFetch((async () => response) as unknown as typeof fetch);
      return fetchClaudeModels('sk-ant-oat01-test', '2.1.353');
    };
    expect(await answer(new Response('{}', { status: 401 }))).toEqual({ status: 'rejected', reason: 'http_401' });
    expect(await answer(new Response('{}', { status: 403 }))).toEqual({ status: 'rejected', reason: 'http_403' });
    expect(await answer(new Response('{}', { status: 429, headers: { 'retry-after': '120' } }))).toEqual({ status: 'unavailable', reason: 'http_429', retryAfterMs: 120_000 });
    expect(await answer(new Response('{}', { status: 503 }))).toEqual({ status: 'unavailable', reason: 'http_503' });
    expect(await answer(new Response('{"data":{}}', { status: 200 }))).toEqual({ status: 'unavailable', reason: 'models_shape' });
    // Every organization is served some model: an empty list is no answer, never "not verified".
    expect(await answer(models())).toEqual({ status: 'unavailable', reason: 'models_empty' });
    setClaudeModelsFetch((async () => { throw new TypeError('fetch failed'); }) as unknown as typeof fetch);
    expect(await fetchClaudeModels('sk-ant-oat01-test', '2.1.353')).toEqual({ status: 'unavailable', reason: 'network' });
  });

  it('sends nothing in tests without an injected transport', async () => {
    expect(await fetchClaudeModels('sk-ant-oat01-test', '2.1.353')).toEqual({ status: 'unavailable', reason: 'transport_disabled' });
  });
});

describe('Claude model list: the read and the CVP flag', () => {
  const ts = '2026-12-20T00:00:00.000Z';
  function setup(opts: { auth?: Record<string, unknown> | null; versions?: Record<string, unknown>[]; cvp?: boolean } = {}) {
    const owner = memoryOwner({
      providerAccounts: [
        { id: 1, engine: 'claude', label: 'Sec', identityKey: 'identity-1', state: 'enabled', payloadId: 11, generation: 1, lastSelectedAt: null, mergedIntoAccountId: null, cvpVerified: opts.cvp ? 1 : 0, createdAt: ts, updatedAt: ts },
      ],
      authPayloads: [{ id: 11, accountId: 1, engine: 'claude', verificationState: 'verified', verificationReason: null, verificationCheckedAt: ts, accessExpiresAt: null, credentialKind: null, createdAt: ts }],
      versions: opts.versions ?? [],
    });
    owners.push(owner);
    const auth = opts.auth === undefined ? { claudeAiOauth: { accessToken: 'sk-ant-oat01-test', refreshToken: 'sk-ant-ort01-test', expiresAt: NOW + 3_600_000 } } : opts.auth;
    const row = { id: 11, accountId: 1, engine: 'claude', body: '{}', sha256: 'a'.repeat(64), lastRefresh: ts, createdAt: ts, verificationState: 'verified', verificationCheckedAt: null } as CanonicalPayloadRow;
    const validation = {
      resolveCanonicalPayload: vi.fn(async () => (auth ? row : null)),
      canonicalAuthFromPayload: vi.fn(() => auth),
    };
    const deps = { db: owner.db, validation: validation as never, now: () => NOW };
    const recorded = () => claudeModelAccessStateOf(owner.state.snapshot(), 1);
    return { owner, deps, validation, recorded };
  }

  it('records served with the Mythos ids, and not_served without', async () => {
    const t = setup();
    setClaudeModelsFetch((async () => models('claude-fable-5-2', 'claude-mythos-5-2', 'claude-mythos-5-1')) as unknown as typeof fetch);
    expect(await readClaudeModelAccess(t.deps, 1)).toEqual({ outcome: 'served', served: true });
    expect(t.recorded()).toMatchObject({ outcome: 'served', payload_id: 11, mythos_models: ['claude-mythos-5-2', 'claude-mythos-5-1'], failures: 0 });
    // Decisive for this head: once the flag follows, no second read, not even for the obligation.
    const t2 = setup({ cvp: true, versions: [{ name: claudeModelAccessKey(1), version: JSON.stringify(t.recorded()), updatedAt: ts }] });
    expect(await readClaudeModelAccess(t2.deps, 1)).toEqual({ outcome: 'not_due' });
    expect(claudeModelAccessObligations(t2.owner.state.snapshot())).toEqual([]);

    const u = setup();
    setClaudeModelsFetch((async () => models('claude-fable-5-2', 'claude-opus-5-5')) as unknown as typeof fetch);
    expect(await readClaudeModelAccess(u.deps, 1)).toEqual({ outcome: 'not_served', served: false });
    expect(u.recorded()).toMatchObject({ outcome: 'not_served', mythos_models: [] });
  });

  it('never refreshes: an expired access token or no OAuth login sends nothing', async () => {
    const fetchMock = vi.fn(async () => models('claude-mythos-5-2'));
    setClaudeModelsFetch(fetchMock as unknown as typeof fetch);
    const expired = setup({ auth: { claudeAiOauth: { accessToken: 'sk-ant-oat01-test', refreshToken: 'sk-ant-ort01-test', expiresAt: NOW + 30_000 } } });
    expect(await readClaudeModelAccess(expired.deps, 1)).toEqual({ outcome: 'access_expired' });
    const apiKey = setup({ auth: { ANTHROPIC_API_KEY: 'sk-ant-api03-test' } });
    expect(await readClaudeModelAccess(apiKey.deps, 1)).toEqual({ outcome: 'no_credentials' });
    const none = setup({ auth: null });
    expect(await readClaudeModelAccess(none.deps, 1)).toEqual({ outcome: 'no_credentials' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(expired.recorded()).toMatchObject({ outcome: 'access_expired', payload_id: 11 });
  });

  it('backs off an inconclusive read, and a forced read honours the running wait', async () => {
    const t = setup();
    setClaudeModelsFetch((async () => new Response('{}', { status: 503 })) as unknown as typeof fetch);
    expect(await readClaudeModelAccess(t.deps, 1)).toEqual({ outcome: 'unavailable' });
    expect(t.recorded()).toMatchObject({ outcome: 'unavailable', failures: 1, next_at: iso(NOW + 5 * 60_000) });
    expect(await readClaudeModelAccess(t.deps, 1, { force: true })).toEqual({ outcome: 'backoff' });
    expect(claudeModelAccessObligations(t.owner.state.snapshot())).toEqual([{ key: '1', revision: `11:${iso(NOW)}:0`, dueAt: NOW + 5 * 60_000 }]);
  });

  it('lists a due obligation for an enabled Claude account without a reading', () => {
    const t = setup();
    expect(claudeModelAccessObligations(t.owner.state.snapshot())).toEqual([{ key: '1', revision: '11:none:0', dueAt: 0 }]);
  });

  it('makes a decisive reading the source of the flag: a contrary operator value is 409, the detection itself writes', async () => {
    const t = setup({ versions: [{ name: claudeModelAccessKey(1), version: JSON.stringify(state()), updatedAt: ts }] });
    const service = new ProviderAccountsService(t.owner.db, testKeyring());
    await expect(service.update(1, { cvp_verified: false }, 'admin:1')).rejects.toMatchObject({ status: 409, code: 'cvp_detected' });
    // Agreeing with the reading is accepted (an operator re-saving the same value).
    expect(await service.update(1, { cvp_verified: true }, 'admin:1')).toMatchObject({ cvp_verified: true, cvp_changed: true });
    // Without a decisive reading for the current head the switch decides.
    const other = setup({ versions: [{ name: claudeModelAccessKey(1), version: JSON.stringify(state({ payload_id: 10 })), updatedAt: ts }] });
    expect(await new ProviderAccountsService(other.owner.db, testKeyring()).update(1, { cvp_verified: true }, 'admin:1')).toMatchObject({ cvp_changed: true });
    // The detection may write against the operator's value.
    const detected = setup({ cvp: true, versions: [{ name: claudeModelAccessKey(1), version: JSON.stringify(state({ outcome: 'not_served', mythos_models: [] })), updatedAt: ts }] });
    expect(await new ProviderAccountsService(detected.owner.db, testKeyring()).update(1, { cvp_verified: false }, 'server', { source: 'model_list' })).toMatchObject({ cvp_verified: false, cvp_changed: true });
  });
});

describe('Claude model list: the flag follows the reading', () => {
  const ts = '2026-12-20T00:00:00.000Z';
  function setup(cvp: boolean, recorded: ClaudeModelAccessState | null = null) {
    const owner = memoryOwner({
      providerAccounts: [
        { id: 1, engine: 'claude', label: 'Sec', identityKey: 'identity-1', state: 'enabled', payloadId: 11, generation: 1, lastSelectedAt: null, mergedIntoAccountId: null, cvpVerified: cvp ? 1 : 0, createdAt: ts, updatedAt: ts },
      ],
      versions: recorded ? [{ name: claudeModelAccessKey(1), version: JSON.stringify(recorded), updatedAt: ts }] : [],
    });
    owners.push(owner);
    const evaluate = vi.spyOn(AccountSwitchService.prototype, 'evaluate').mockResolvedValue(undefined as never);
    const audits = () =>
      (owner.fake.tables.get(logs) ?? [])
        .filter((row) => (row as { action: string }).action === 'provider_account.cvp_changed')
        .map((row) => JSON.parse((row as { details: string }).details) as Record<string, unknown>);
    const flag = () => owner.state.snapshot().accounts.get(1)?.cvpVerified;
    return { owner, evaluate, audits, flag };
  }

  it('sets the flag on served, audited with the model list as source, then runs the policy', async () => {
    const t = setup(false);
    await afterClaudeModelAccess(t.owner.db, testKeyring(), 1, { outcome: 'served', served: true });
    expect(t.flag()).toBe(1);
    expect(t.audits()).toEqual([expect.objectContaining({ from: false, to: true, actor: MODEL_LIST_ACTOR, source: 'model_list' })]);
    expect(t.evaluate).toHaveBeenCalledWith('claude');
  });

  it("clears an operator's flag on not_served", async () => {
    const t = setup(true);
    await afterClaudeModelAccess(t.owner.db, testKeyring(), 1, { outcome: 'not_served', served: false });
    expect(t.flag()).toBe(0);
    expect(t.audits()).toEqual([expect.objectContaining({ from: true, to: false, source: 'model_list' })]);
  });

  it('writes nothing and runs no policy pass when the flag already follows, or without an answer', async () => {
    const t = setup(true);
    await afterClaudeModelAccess(t.owner.db, testKeyring(), 1, { outcome: 'served', served: true });
    await afterClaudeModelAccess(t.owner.db, testKeyring(), 1, { outcome: 'unavailable' });
    expect(t.audits()).toEqual([]);
    expect((t.owner.fake.tables.get(logs) ?? []).length).toBe(0);
    expect(t.evaluate).not.toHaveBeenCalled();
  });

  it('keeps a reading the flag does not follow due, and applies it without asking Anthropic', async () => {
    const fetchMock = vi.fn(async () => new Response('{}', { status: 500 }));
    setClaudeModelsFetch(fetchMock as unknown as typeof fetch);
    const t = setup(false, state());
    expect(claudeModelAccessObligations(t.owner.state.snapshot())).toEqual([{ key: '1', revision: `11:${iso(NOW - 60_000)}:0`, dueAt: 0 }]);
    const result = await readClaudeModelAccess({ db: t.owner.db, now: () => NOW }, 1);
    expect(result).toEqual({ outcome: 'served', served: true });
    expect(fetchMock).not.toHaveBeenCalled();
    await afterClaudeModelAccess(t.owner.db, testKeyring(), 1, result);
    expect(t.flag()).toBe(1);
    expect(claudeModelAccessObligations(t.owner.state.snapshot())).toEqual([]);
  });
});
