import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRunnerClient } from '../../../src/services/runner-client.js';

const env = {
  AUTH_RUNNER_URL: 'http://auth-runner:8080/verify',
  AUTH_RUNNER_SHARED_SECRET: 'runner-secret',
  AUTH_RUNNER_TIMEOUT: 8,
} as unknown as Parameters<typeof createRunnerClient>[0]['env'];

afterEach(() => vi.restoreAllMocks());

const reply = (status: number, body: unknown) =>
  (async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status })) as unknown as typeof fetch;
const failing = (error: unknown) => (async () => { throw error; }) as unknown as typeof fetch;

describe('runner-client refresh', () => {
  it('posts the payload once to the derived refresh route with the shared secret', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ status: 'ok', outcome: 'refreshed', consumed: true, reason: 'refresh token exchanged', updated_auth: { claudeAiOauth: { accessToken: 'new' } }, latency_ms: 12 }), { status: 200 });
    }) as unknown as typeof fetch;
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const client = createRunnerClient({ env, fetchImpl });
    const result = await client.refreshClaude!({ authJson: { claudeAiOauth: { refreshToken: 'rt' } } });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('http://auth-runner:8080/refresh-claude');
    expect((calls[0]!.init.headers as Record<string, string>)['x-runner-auth']).toBe('runner-secret');
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ auth_json: { claudeAiOauth: { refreshToken: 'rt' } }, timeout_seconds: 15 });
    // The API waits past the runner's own 15 s budget so a sent refresh's answer is never cut off.
    expect(timeout).toHaveBeenCalledWith(21_000);
    expect(result).toEqual({ outcome: 'refreshed', consumed: true, reason: 'refresh token exchanged', updated_auth: { claudeAiOauth: { accessToken: 'new' } }, latency_ms: 12 });

    await createRunnerClient({ env, fetchImpl }).refreshCodex!({ authJson: {} });
    expect(calls[1]!.url).toBe('http://auth-runner:8080/refresh-codex');
  });

  it('carries the runner classification through, including an unknown consumption', async () => {
    const client = createRunnerClient({ env, fetchImpl: reply(200, { status: 'fail', outcome: 'unavailable', consumed: null, reason: 'timed out', error_code: 'x' }) });
    expect(await client.refreshCodex!({ authJson: {} })).toMatchObject({ outcome: 'unavailable', consumed: null, error_code: 'x' });
    const rejected = createRunnerClient({ env, fetchImpl: reply(200, { status: 'fail', outcome: 'invalid_grant', consumed: true, reason: 'rejected' }) });
    expect(await rejected.refreshClaude!({ authJson: {} })).toMatchObject({ outcome: 'invalid_grant', consumed: true });
  });

  it('says whether the refresh token may have left the API', async () => {
    const cases: Array<[string, typeof fetch, boolean | null]> = [
      ['connection refused', failing(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } })), false],
      ['dns failure', failing(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } })), false],
      ['timeout', failing(new DOMException('The operation was aborted due to timeout', 'TimeoutError')), null],
      ['reset', failing(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } })), null],
      ['runner auth refused', reply(401, { detail: 'unauthorized' }), false],
      ['runner validation', reply(400, { detail: 'no refresh token in auth_json' }), false],
      ['runner crash', reply(500, { detail: 'boom' }), null],
      ['proxy page', reply(502, '<html>bad gateway</html>'), null],
      ['no verdict', reply(200, { status: 'ok' }), null],
    ];
    for (const [label, fetchImpl, consumed] of cases) {
      const result = await createRunnerClient({ env, fetchImpl }).refreshClaude!({ authJson: {} });
      expect(result.outcome, label).toBe('unavailable');
      expect(result.consumed, label).toBe(consumed);
    }
  });

  it('sends nothing when the runner is not configured', async () => {
    const fetchImpl = vi.fn();
    const client = createRunnerClient({ env: { ...env, AUTH_RUNNER_URL: '' }, fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(await client.refreshClaude!({ authJson: {} })).toMatchObject({ outcome: 'unavailable', consumed: false });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
