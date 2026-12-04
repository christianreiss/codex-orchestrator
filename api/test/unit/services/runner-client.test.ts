import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRunnerClient } from '../../../src/services/runner-client.js';

const baseEnv = {
  AUTH_RUNNER_URL: '',
  AUTH_RUNNER_SHARED_SECRET: '',
  AUTH_RUNNER_TIMEOUT: 1,
} as unknown as Parameters<typeof createRunnerClient>[0]['env'];

afterEach(() => {
  vi.restoreAllMocks();
});

describe('runner-client', () => {
  it('reports unconfigured when AUTH_RUNNER_URL is empty', async () => {
    const c = createRunnerClient({ env: baseEnv });
    expect(c.isConfigured()).toBe(false);
    const res = await c.verify({ authJson: {} });
    expect(res.status).toBe('unconfigured');
    expect(res.ok).toBe(false);
  });

  it('returns reachable+ok=true when runner returns status:ok', async () => {
    const env = { ...baseEnv, AUTH_RUNNER_URL: 'https://runner/verify' };
    const fakeFetch = (async () =>
      new Response(JSON.stringify({ status: 'ok', updated_auth: { last_refresh: 'r' } }), {
        status: 200,
      })) as unknown as typeof fetch;
    const c = createRunnerClient({ env, fetchImpl: fakeFetch });
    const res = await c.verify({ authJson: { a: 1 } });
    expect(res.ok).toBe(true);
    expect(res.status).toBe('ok');
    expect(res.updated_auth).toEqual({ last_refresh: 'r' });
    expect(res.reachable).toBe(true);
  });

  it('keeps HTTP transport alive past the native probe timeout for credential readback', async () => {
    const env = { ...baseEnv, AUTH_RUNNER_URL: 'https://runner/verify', AUTH_RUNNER_TIMEOUT: 2 };
    const timeoutSpy = vi
      .spyOn(AbortSignal, 'timeout')
      .mockImplementation(() => new AbortController().signal);
    const fakeFetch = (async () =>
      new Response(JSON.stringify({ status: 'ok', auth_readback: 'unchanged' }), {
        status: 200,
      })) as unknown as typeof fetch;
    const c = createRunnerClient({ env, fetchImpl: fakeFetch });

    await c.verify({ authJson: {} });
    await c.verifyClaude({ authJson: {} });

    expect(timeoutSpy).toHaveBeenNthCalledWith(1, 8_000);
    expect(timeoutSpy).toHaveBeenNthCalledWith(2, 8_000);
  });

  it('keeps a generic runner failure non-definitive unless explicitly classified', async () => {
    const env = { ...baseEnv, AUTH_RUNNER_URL: 'https://runner/verify' };
    const fakeFetch = (async () =>
      new Response(JSON.stringify({ status: 'fail', reason: 'bad creds' }), {
        status: 200,
      })) as unknown as typeof fetch;
    const c = createRunnerClient({ env, fetchImpl: fakeFetch });
    const res = await c.verify({ authJson: {} });
    expect(res.ok).toBe(false);
    expect(res.status).toBe('fail');
    expect(res.reachable).toBe(true);
    expect(res.definitive).toBe(false);
  });

  it('preserves an explicit definitive credential rejection', async () => {
    const env = { ...baseEnv, AUTH_RUNNER_URL: 'https://runner/verify' };
    const fakeFetch = (async () =>
      new Response(
        JSON.stringify({ status: 'fail', definitive: true, reason: 'refresh token already used' }),
        { status: 200 },
      )) as unknown as typeof fetch;
    const c = createRunnerClient({ env, fetchImpl: fakeFetch });
    const res = await c.verify({ authJson: {} });
    expect(res).toMatchObject({
      ok: false,
      status: 'fail',
      reachable: true,
      definitive: true,
      reason: 'refresh token already used',
    });
  });

  it('preserves provider-unreachable from a well-formed runner response', async () => {
    const env = { ...baseEnv, AUTH_RUNNER_URL: 'https://runner/verify' };
    const fakeFetch = (async () =>
      new Response(
        JSON.stringify({
          status: 'fail',
          reachable: false,
          reason: 'timeout contacting Anthropic API',
        }),
        { status: 200 },
      )) as unknown as typeof fetch;
    const c = createRunnerClient({ env, fetchImpl: fakeFetch });
    const res = await c.verifyClaude({ authJson: {} });
    expect(res).toMatchObject({
      ok: false,
      status: 'fail',
      reachable: false,
      definitive: false,
      reason: 'timeout contacting Anthropic API',
    });
  });

  describe('Claude OAuth profile fallback (full accounts)', () => {
    const env = { ...baseEnv, AUTH_RUNNER_URL: 'https://runner/verify' };
    const auth = { claudeAiOauth: { accessToken: 'sk-ant-oat01-full-account' } };
    const runnerSays = (body: Record<string, unknown>, status = 200) =>
      (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
    const resolved = { status: 'resolved' as const, identity: { accountUuid: 'a', organizationUuid: 'o', email: null, organizationName: null } };

    it('turns an inconclusive CLI failure into ok + auth_limited when Anthropic authenticates the token', async () => {
      const lookup = vi.fn(async () => resolved);
      const c = createRunnerClient({
        env,
        fetchImpl: runnerSays({ status: 'fail', reachable: true, reason: "You've hit your weekly limit" }),
        claudeProfileLookup: lookup,
      });
      const res = await c.verifyClaude({ authJson: auth });
      expect(lookup).toHaveBeenCalledWith('sk-ant-oat01-full-account');
      expect(res).toMatchObject({
        ok: true,
        status: 'ok',
        definitive: true,
        reachable: true,
        auth_limited: true,
        verified_by: 'oauth_profile',
        runner_reason: "You've hit your weekly limit",
      });
    });

    it.each([
      ['unidentifiable', { status: 'unidentifiable' as const }],
      ['unavailable', { status: 'unavailable' as const, reason: 'timeout' }],
      ['skipped', { status: 'skipped' as const }],
    ])('keeps the runner verdict when the profile lookup is %s', async (_label, outcome) => {
      const c = createRunnerClient({
        env,
        fetchImpl: runnerSays({ status: 'fail', reason: 'provider overloaded' }),
        claudeProfileLookup: async () => outcome,
      });
      const res = await c.verifyClaude({ authJson: auth });
      expect(res).toMatchObject({ ok: false, status: 'fail', definitive: false, reason: 'provider overloaded' });
      expect(res.auth_limited).toBeUndefined();
    });

    it('keeps the runner verdict when the profile lookup throws', async () => {
      const c = createRunnerClient({
        env,
        fetchImpl: runnerSays({ status: 'fail', reason: 'provider overloaded' }),
        claudeProfileLookup: async () => {
          throw new Error('boom');
        },
      });
      const res = await c.verifyClaude({ authJson: auth });
      expect(res.ok).toBe(false);
    });

    it('never asks the profile for a definitive rejection, an ok verdict or an unreachable runner', async () => {
      const lookup = vi.fn(async () => resolved);
      for (const body of [
        { status: 'fail', definitive: true, reason: 'OAuth token has expired' },
        { status: 'ok' },
        { status: 'fail', reachable: false, reason: 'Claude CLI probe timed out' },
      ]) {
        const c = createRunnerClient({ env, fetchImpl: runnerSays(body), claudeProfileLookup: lookup });
        await c.verifyClaude({ authJson: auth });
      }
      const down = createRunnerClient({
        env,
        fetchImpl: (async () => {
          throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });
        }) as unknown as typeof fetch,
        claudeProfileLookup: lookup,
      });
      const res = await down.verifyClaude({ authJson: auth });
      expect(res.reachable).toBe(false);
      expect(res.ok).toBe(false);
      expect(lookup).not.toHaveBeenCalled();
    });

    it('does not apply to Codex verification', async () => {
      const lookup = vi.fn(async () => resolved);
      const c = createRunnerClient({
        env,
        fetchImpl: runnerSays({ status: 'fail', reason: 'model unavailable' }),
        claudeProfileLookup: lookup,
      });
      const res = await c.verify({ authJson: { tokens: { access_token: 'x' } } });
      expect(res.ok).toBe(false);
      expect(lookup).not.toHaveBeenCalled();
    });
  });

  it('maps FastAPI HTTPException {detail} envelope to reason', async () => {
    const env = { ...baseEnv, AUTH_RUNNER_URL: 'https://runner/verify' };
    const fakeFetch = (async () =>
      new Response(JSON.stringify({ detail: 'invalid shared secret' }), {
        status: 401,
      })) as unknown as typeof fetch;
    const c = createRunnerClient({ env, fetchImpl: fakeFetch });
    const res = await c.verify({ authJson: {} });
    expect(res.ok).toBe(false);
    expect(res.status).toBe('fail');
    expect(res.reason).toBe('invalid shared secret');
  });

  it('maps FastAPI 422 validation-error {detail: [...]} list to reason', async () => {
    const env = { ...baseEnv, AUTH_RUNNER_URL: 'https://runner/verify' };
    const fakeFetch = (async () =>
      new Response(
        JSON.stringify({
          detail: [{ loc: ['body', 'auth_json'], msg: 'field required', type: 'value_error.missing' }],
        }),
        { status: 422 },
      )) as unknown as typeof fetch;
    const c = createRunnerClient({ env, fetchImpl: fakeFetch });
    const res = await c.verify({ authJson: {} });
    expect(res.ok).toBe(false);
    expect(res.status).toBe('fail');
    expect(res.reason).toBe('field required');
  });

  it('handles non-JSON gracefully', async () => {
    const env = { ...baseEnv, AUTH_RUNNER_URL: 'https://runner/verify' };
    const fakeFetch = (async () => new Response('plain text', { status: 200 })) as unknown as typeof fetch;
    const c = createRunnerClient({ env, fetchImpl: fakeFetch });
    const res = await c.verify({ authJson: {} });
    expect(res.ok).toBe(false);
    expect(res.reason).toMatch(/invalid runner response/);
  });
});
