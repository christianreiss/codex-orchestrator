import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  RunnerOpenAiAdapter,
  makeRunnerConfig,
  runnerExecUrl,
} from '../../../src/services/adapters/runner-openai.js';

describe('runner-openai', () => {
  it('derives /exec from the shared AUTH_RUNNER_URL verify endpoint', () => {
    expect(runnerExecUrl('http://auth-runner:8080/verify')).toBe('http://auth-runner:8080/exec');
    expect(runnerExecUrl('http://auth-runner:8080/verify/')).toBe('http://auth-runner:8080/exec');
    expect(runnerExecUrl('http://auth-runner:8080/verify-kimi')).toBe('http://auth-runner:8080/exec');
  });

  it('keeps explicit /exec URLs and appends /exec to bare runner bases', () => {
    expect(runnerExecUrl('http://auth-runner:8080/exec')).toBe('http://auth-runner:8080/exec');
    expect(runnerExecUrl('http://auth-runner:8080')).toBe('http://auth-runner:8080/exec');
  });

  it('uses the derived exec URL in runner config', () => {
    const config = makeRunnerConfig({
      AUTH_RUNNER_URL: 'http://auth-runner:8080/verify',
      AUTH_RUNNER_SHARED_SECRET: 'secret',
      AUTH_RUNNER_TIMEOUT: 12,
      AUTH_RUNNER_EXEC_TIMEOUT: 120,
    } as Parameters<typeof makeRunnerConfig>[0]);

    expect(config).toMatchObject({
      execUrl: 'http://auth-runner:8080/exec',
      sharedSecret: 'secret',
      timeoutSeconds: 120,
    });
  });
});

describe('onExecSuccess traffic hook', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function adapterWith(runnerBody: unknown, status = 200) {
    const onExecSuccess = vi.fn();
    const auth = { tokens: { access_token: 'a' } };
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify(runnerBody), { status })),
    );
    const adapter = new RunnerOpenAiAdapter({
      execUrl: 'http://auth-runner:8080/exec',
      sharedSecret: 'secret',
      timeoutSeconds: 1,
      authSnapshot: async () => auth,
      onExecSuccess,
    });
    return { adapter, onExecSuccess, auth };
  }

  it('fires exactly once on a successful exec', async () => {
    const { adapter, onExecSuccess, auth } = adapterWith({ status: 'ok', output: 'pong' });
    await adapter.chatCompletions([{ role: 'user', content: 'ping' }], 'gpt-test', {});
    expect(onExecSuccess).toHaveBeenCalledTimes(1);
    expect(onExecSuccess.mock.calls[0]?.[0]).toBe(auth);
  });

  it('does not fire on a failed exec', async () => {
    const { adapter, onExecSuccess } = adapterWith({ status: 'fail', error: 'nope' });
    await expect(
      adapter.chatCompletions([{ role: 'user', content: 'ping' }], 'gpt-test', {}),
    ).rejects.toThrow();
    expect(onExecSuccess).not.toHaveBeenCalled();
  });

  it('does not fire on the empty-prompt short-circuit (no runner call happened)', async () => {
    const { adapter, onExecSuccess } = adapterWith({ status: 'ok', output: 'unreachable' });
    await adapter.chatCompletions([{ role: 'user', content: '   ' }], 'gpt-test', {});
    expect(onExecSuccess).not.toHaveBeenCalled();
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });
});

describe('generation controls codex exec cannot honor', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function adapterRecording(bodies: Array<Record<string, unknown>>) {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: { body?: string }) => {
        bodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return new Response(
          JSON.stringify({ status: 'ok', output: 'pong', input_tokens: 1, output_tokens: 2 }),
          { status: 200 },
        );
      }),
    );
    return new RunnerOpenAiAdapter({
      execUrl: 'http://auth-runner:8080/exec',
      sharedSecret: 'secret',
      timeoutSeconds: 1,
      authSnapshot: async () => ({ tokens: { access_token: 'a' } }),
    });
  }

  it.each([
    ['temperature', { temperature: 0 }],
    ['top_p', { top_p: 0.9 }],
    ['stop', { stop: 'END' }],
    ['system', { system: 'be brief' }],
  ])('refuses %s instead of forwarding it to a CLI that drops it', async (_name, params) => {
    const bodies: Array<Record<string, unknown>> = [];
    const adapter = adapterRecording(bodies);

    await expect(
      adapter.chatCompletions([{ role: 'user', content: 'hi' }], 'gpt-test', params),
    ).rejects.toMatchObject({ status: 400, code: 'unsupported_generation_control' });

    // Refused before dispatch — the runner never sees the request.
    expect(bodies).toEqual([]);
  });

  it('still forwards max_tokens, which callers and the protocol expect to send', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const adapter = adapterRecording(bodies);

    await adapter.chatCompletions([{ role: 'user', content: 'hi' }], 'gpt-test', {
      max_tokens: 256,
    });

    expect(bodies[0]).toMatchObject({ max_tokens: 256 });
  });

  it('reports a null finish_reason rather than asserting "stop"', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const adapter = adapterRecording(bodies);

    const chat = await adapter.chatCompletions([{ role: 'user', content: 'hi' }], 'gpt-test', {});
    expect(chat.choices[0]?.finish_reason).toBeNull();

    const completion = await adapter.completions('hi', 'gpt-test', {});
    expect(completion.choices[0]?.finish_reason).toBeNull();
  });
});

describe('Claude telemetry on OpenAI endpoints', () => {
  afterEach(() => vi.unstubAllGlobals());

  function adapterFor(result: Record<string, unknown>) {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(result)));
    return new RunnerOpenAiAdapter({
      engine: 'claude', execUrl: 'http://runner/exec', sharedSecret: 'fixture', timeoutSeconds: 1,
      authSnapshot: async () => ({ token: 'test' }),
    });
  }

  it('keeps a length-limited completion and includes cache reads, writes and reported reasoning', async () => {
    const adapter = adapterFor({ status: 'ok', output: 'partial', finish_reason: 'length', input_tokens: 4,
      output_tokens: 6, cache_creation_input_tokens: 3, cache_read_input_tokens: 8, reasoning_tokens: 2 });
    const messages = [{ role: 'user', content: 'hello' }];
    const completion = await adapter.completions('hello', 'claude', {});
    expect(completion.choices[0]?.finish_reason).toBe('length');
    expect(completion.usage).toMatchObject({ prompt_tokens: 15, completion_tokens: 6, total_tokens: 21 });
    const response = await adapter.responses(messages, 'claude');
    expect(response).toMatchObject({ status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' },
      output: [{ status: 'incomplete' }], usage: { input_tokens: 15, output_tokens: 6, total_tokens: 21,
        input_tokens_details: { cached_tokens: 8 }, output_tokens_details: { reasoning_tokens: 2 } } });
  });

  it('leaves partial token totals, missing detail and absent stop reasons unknown', async () => {
    const request = [{ role: 'user', content: 'hello' }];
    const partial = await adapterFor({ status: 'ok', output: 'hello', input_tokens: 4, output_tokens: 3 })
      .chatCompletions(request, 'claude', {});
    expect(partial.choices[0]?.finish_reason).toBeNull();
    expect(partial.usage).toBeNull();
    const zero = await adapterFor({ status: 'ok', output: '', input_tokens: 0, output_tokens: 0,
      cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }).responses(request, 'claude');
    expect(zero.usage).toMatchObject({ total_tokens: 0, output_tokens_details: null });
  });
});

describe('releaseAuthSnapshot lease hook', () => {
  afterEach(() => vi.unstubAllGlobals());

  function adapterFor(result: Record<string, unknown>, released: unknown[]) {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(result)));
    const auth = { token: 'test' };
    return {
      auth,
      adapter: new RunnerOpenAiAdapter({
        engine: 'codex', execUrl: 'http://runner/exec', sharedSecret: 'fixture', timeoutSeconds: 1,
        authSnapshot: async () => auth,
        releaseAuthSnapshot: (snapshot) => { released.push(snapshot); },
      }),
    };
  }

  it('gives the snapshot back once after a successful exec', async () => {
    const released: unknown[] = [];
    const { auth, adapter } = adapterFor({ status: 'ok', output: 'hi' }, released);
    await adapter.chatCompletions([{ role: 'user', content: 'hello' }], 'gpt-test', {});
    expect(released).toEqual([auth]);
  });

  it('gives the snapshot back once when the runner fails', async () => {
    const released: unknown[] = [];
    const { auth, adapter } = adapterFor({ status: 'fail', error: 'nope' }, released);
    await expect(adapter.completions('hello', 'gpt-test', {})).rejects.toMatchObject({ code: 'runner_failed' });
    expect(released).toEqual([auth]);
  });
});
