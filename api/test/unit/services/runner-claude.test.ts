import { anthropicWireUsage, responseFromMessage } from "../../../src/services/anthropic-compat.js";
import { describe, it, expect } from 'vitest';
import { promptParts } from '../../../src/services/adapters/runner-prompt.js';
import {
  buildPromptPayload,
  createRunnerClaudeAdapter,
} from '../../../src/services/adapters/runner-claude.js';

const baseEnv = {
  AUTH_RUNNER_URL: '',
  AUTH_RUNNER_SHARED_SECRET: 'secret',
  AUTH_RUNNER_TIMEOUT: 1,
} as unknown as Parameters<typeof createRunnerClaudeAdapter>[0]['env'];

describe('buildPromptPayload', () => {
  it('flattens a simple user/assistant transcript', () => {
    const out = buildPromptPayload([
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'world' },
    ]);
    expect(out.prompt).toBe('user: hello\nassistant: world');
    expect(out.images).toEqual([]);
  });

  it('extracts image blocks and replaces with placeholders', () => {
    const out = buildPromptPayload([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'look at this' },
          { type: 'image', source: { type: 'url', url: 'https://example.com/x.png' } },
        ],
      },
    ]);
    expect(out.prompt).toBe('user: look at this\n[Image 1 attached]');
    expect(out.images).toEqual([{ url: 'https://example.com/x.png' }]);
  });

  it('handles base64 image sources by building a data URL', () => {
    const out = buildPromptPayload([
      {
        role: 'user',
        content: [
          {
            type: 'image',
            source: { type: 'base64', media_type: 'image/png', data: 'ZGVhZGJlZWY=' },
          },
        ],
      },
    ]);
    expect(out.images).toEqual([{ url: 'data:image/png;base64,ZGVhZGJlZWY=' }]);
  });

  it('skips empty content messages', () => {
    const out = buildPromptPayload([
      { role: 'user', content: '   ' },
      { role: 'user', content: 'real' },
    ]);
    expect(out.prompt).toBe('user: real');
  });
});

describe('promptParts', () => {
  const turns = [
    { role: 'user' as const, content: 'one' },
    { role: 'assistant' as const, content: 'two\n\nlines' },
    { role: 'user' as const, content: '   ' },
    { role: 'user' as const, content: 'three' },
  ];

  it('cuts the transcript at its turns, and a turn renders the same whatever follows it', () => {
    const { prompt, lines } = buildPromptPayload(turns);
    const parts = promptParts('claude', lines).prompt_parts!;
    expect(parts.join('')).toBe(prompt);
    expect(parts).toEqual(['user: one', '\nassistant: two\n\nlines', '\nuser: three']);
    const longer = promptParts('claude', buildPromptPayload([...turns, { role: 'assistant', content: 'four' }]).lines);
    expect(longer.prompt_parts!.slice(0, 3)).toEqual(parts);
  });

  it('leaves single turns, endless conversations and the other engines alone', () => {
    expect(promptParts('claude', ['user: one'])).toEqual({});
    expect(promptParts('claude', Array.from({ length: 2_001 }, () => 'user: x'))).toEqual({});
    for (const engine of ['codex', 'grok', 'kimi'] as const) expect(promptParts(engine, ['user: one', 'user: two'])).toEqual({});
  });

  it.each([['claude', true], ['codex', false]] as const)('reaches the runner on a %s backend: %s', async (engine, sent) => {
    let body: Record<string, unknown> = {};
    const adapter = createRunnerClaudeAdapter({
      env: { ...baseEnv, AUTH_RUNNER_URL: 'https://runner.example' }, engine, getAuthSnapshot: async () => ({}),
      fetcher: (async (_url: string, init: RequestInit) => {
        body = JSON.parse(String(init.body));
        return new Response(JSON.stringify({ status: 'ok', output: 'ok' }));
      }) as unknown as typeof fetch,
    })!;
    await adapter.messages(turns, 'model', {});
    expect('prompt_parts' in body).toBe(sent);
    if (sent) expect((body.prompt_parts as string[]).join('')).toBe(body.prompt);
  });
});

describe('createRunnerClaudeAdapter', () => {
  // The runner only registers POST /exec, so every AUTH_RUNNER_URL form has to
  // land there — not just the `/verify` endpoint the deployment docs use.
  it.each([
    'https://runner.example',
    'https://runner.example/verify',
    'https://runner.example/verify/',
    'https://runner.example/exec',
  ])('posts to the runner exec route for AUTH_RUNNER_URL %s', async (url) => {
    const targets: string[] = [];
    const fakeFetch = (async (target: string) => {
      targets.push(target);
      return new Response(JSON.stringify({ status: 'ok', output: 'pong' }), { status: 200 });
    }) as unknown as typeof fetch;
    const adapter = createRunnerClaudeAdapter({
      env: { ...baseEnv, AUTH_RUNNER_URL: url },
      getAuthSnapshot: async () => ({ token: 't' }),
      fetcher: fakeFetch,
    });
    if (!adapter) throw new Error('adapter should be configured');

    const res = await adapter.messages([{ role: 'user', content: 'ping' }], 'claude-sonnet-4', {});

    expect(targets).toEqual(['https://runner.example/exec']);
    expect(res.content).toEqual([{ type: 'text', text: 'pong' }]);
  });
});

describe('onExecSuccess traffic hook', () => {
  const okFetch = (async () =>
    new Response(JSON.stringify({ status: 'ok', output: 'pong' }), {
      status: 200,
    })) as unknown as typeof fetch;
  const failFetch = (async () =>
    new Response(JSON.stringify({ status: 'fail', error: 'nope' }), {
      status: 200,
    })) as unknown as typeof fetch;

  it('fires exactly once on a successful exec', async () => {
    let fired = 0;
    const auth = { token: 't' };
    let verifiedSnapshot: unknown;
    const adapter = createRunnerClaudeAdapter({
      env: { ...baseEnv, AUTH_RUNNER_URL: 'https://runner.example' },
      getAuthSnapshot: async () => auth,
      onExecSuccess: (snapshot) => {
        fired += 1;
        verifiedSnapshot = snapshot;
      },
      fetcher: okFetch,
    });
    if (!adapter) throw new Error('adapter should be configured');
    await adapter.messages([{ role: 'user', content: 'ping' }], 'claude-test', {});
    expect(fired).toBe(1);
    expect(verifiedSnapshot).toBe(auth);
  });

  it('asks for the credential snapshot with the resolved model of the call', async () => {
    const requests: unknown[] = [];
    const adapter = createRunnerClaudeAdapter({
      env: { ...baseEnv, AUTH_RUNNER_URL: 'https://runner.example' },
      getAuthSnapshot: async (request) => {
        requests.push(request);
        return { token: 't' };
      },
      fetcher: okFetch,
    });
    if (!adapter) throw new Error('adapter should be configured');
    await adapter.messages([{ role: 'user', content: 'ping' }], 'claude-mythos-5-2', {});
    expect(requests).toEqual([{ model: 'claude-mythos-5-2' }]);
  });

  it('does not fire on a failed exec', async () => {
    let fired = 0;
    const adapter = createRunnerClaudeAdapter({
      env: { ...baseEnv, AUTH_RUNNER_URL: 'https://runner.example' },
      getAuthSnapshot: async () => ({ token: 't' }),
      onExecSuccess: () => {
        fired += 1;
      },
      fetcher: failFetch,
    });
    if (!adapter) throw new Error('adapter should be configured');
    await expect(
      adapter.messages([{ role: 'user', content: 'ping' }], 'claude-test', {}),
    ).rejects.toThrow();
    expect(fired).toBe(0);
  });
});

describe('generation controls the Claude CLI cannot honor', () => {
  function adapterWith(record: { body?: Record<string, unknown> }) {
    const fetcher = (async (_url: string, init?: { body?: string }) => {
      record.body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return new Response(
        JSON.stringify({ status: 'ok', output: 'pong', input_tokens: 3, output_tokens: 4 }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;
    const adapter = createRunnerClaudeAdapter({
      env: { ...baseEnv, AUTH_RUNNER_URL: 'https://runner.example' },
      getAuthSnapshot: async () => ({ token: 't' }),
      fetcher,
    });
    if (!adapter) throw new Error('adapter should be configured');
    return adapter;
  }

  it.each([
    ['temperature', { temperature: 0 }],
    ['top_p', { top_p: 0.9 }],
    ['top_k', { top_k: 40 }],
    ['stop_sequences', { stop_sequences: ['END'] }],
  ])('refuses %s instead of forwarding it to a CLI that drops it', async (_name, params) => {
    const record: { body?: Record<string, unknown> } = {};
    const adapter = adapterWith(record);

    await expect(
      adapter.messages([{ role: 'user', content: 'hi' }], 'claude-test', params),
    ).rejects.toMatchObject({ status: 400, code: 'unsupported_generation_control' });

    // The refusal happens before dispatch: the runner is never called.
    expect(record.body).toBeUndefined();
  });

  it('still forwards max_tokens and system, which this transport can carry', async () => {
    const record: { body?: Record<string, unknown> } = {};
    const adapter = adapterWith(record);

    await adapter.messages([{ role: 'user', content: 'hi' }], 'claude-test', {
      max_tokens: 512,
      system: 'be brief',
    });

    expect(record.body).toMatchObject({ max_tokens: 512, system: 'be brief' });
  });

  it('reports a null stop_reason rather than asserting end_turn', async () => {
    // The runner's /exec reports no stop reason, so `end_turn` was a claim that
    // the model finished its turn — asserted even for output cut short by a
    // timeout, and for the `max_tokens` this transport cannot enforce.
    const record: { body?: Record<string, unknown> } = {};
    const adapter = adapterWith(record);

    const res = await adapter.messages([{ role: 'user', content: 'hi' }], 'claude-test', {});

    expect(res.stop_reason).toBeNull();
  });
});

describe('Kimi backend on Anthropic wire', () => {
  it('sends system instructions above the former argument limit whole', async () => {
    let sent: Record<string, unknown> = {};
    const adapter = createRunnerClaudeAdapter({
      env: { ...baseEnv, AUTH_RUNNER_URL: 'http://runner/verify-kimi' }, engine: 'kimi',
      getAuthSnapshot: async () => ({ kimi_code: { access_token: 'access', refresh_token: '' } }),
      fetcher: (async (_url: string, init: RequestInit) => {
        sent = JSON.parse(String(init.body));
        return new Response(JSON.stringify({ status: 'ok', output: 'answer' }));
      }) as typeof fetch,
    })!;
    await adapter.messages([{ role: 'user', content: 'hi' }], 'k3', { max_tokens: 64, system: '😀'.repeat(25000) });
    expect(sent.system).toBe('😀'.repeat(25000));
  });

  it('sends inference text to /exec without client controls and reports usage/stop unknown', async () => {
    const sent: Array<{ url: string; body: Record<string, unknown> }> = [];
    const adapter = createRunnerClaudeAdapter({
      env: { ...baseEnv, AUTH_RUNNER_URL: 'http://runner/verify-kimi' }, engine: 'kimi',
      getAuthSnapshot: async () => ({ kimi_code: { access_token: 'access', refresh_token: '' } }),
      fetcher: (async (url: string, init: RequestInit) => {
        sent.push({ url, body: JSON.parse(String(init.body)) });
        return new Response(JSON.stringify({ status: 'ok', output: 'answer', usage_known: true, input_tokens: 70, output_tokens: 5, finish_reason: 'stop' }));
      }) as typeof fetch,
    })!;
    const result = await adapter.messages([{ role: 'user', content: 'hi' }], 'k3', { max_tokens: 64, system: 'Be brief' });
    expect(sent).toEqual([{ url: 'http://runner/exec', body: expect.objectContaining({ engine: 'kimi', prompt: 'user: hi', system: 'Be brief', model: 'k3' }) }]);
    expect(sent[0]!.body.max_tokens).toBeUndefined();
    expect(result).toMatchObject({ stop_reason: null, usage: { usage_known: false, input_tokens: null, output_tokens: null } });
    expect(anthropicWireUsage(result.usage)).toMatchObject({ input_tokens: 0, output_tokens: 0 });
  });
});

describe('Claude native telemetry on Anthropic endpoints', () => {
  const request = [{ role: 'user' as const, content: 'test' }];
  const adapterFor = (result: Record<string, unknown>) => createRunnerClaudeAdapter({
    env: { ...baseEnv, AUTH_RUNNER_URL: 'http://runner/verify-claude' }, engine: 'claude',
    getAuthSnapshot: async () => ({ token: 'fixture' }),
    fetcher: async () => Response.json(result),
  })!;

  it('preserves native reasons and partial counts, with zero only for required wire integers', async () => {
    const result = await adapterFor({ status: 'ok', output: 'partial', native_stop_reason: 'pause_turn',
      input_tokens: 4, output_tokens: 0 }).messages(request, 'claude', {});
    expect(result.stop_reason).toBe('pause_turn');
    expect(anthropicWireUsage(result.usage)).toEqual({ input_tokens: 4, output_tokens: 0,
      cache_creation_input_tokens: 0, cache_read_input_tokens: 0 });
    expect(responseFromMessage(result).usage).toBeNull();
  });

  it('keeps an SDK refusal flagged as failure on the external error path', async () => {
    await expect(adapterFor({ status: 'fail', error: 'declined', native_stop_reason: 'refusal' })
      .messages(request, 'claude', {})).rejects.toMatchObject({ status: 502, code: 'runner_failed' });
  });
});

describe('releaseAuthSnapshot lease hook', () => {
  const env = { ...baseEnv, AUTH_RUNNER_URL: 'https://runner.example' };
  const run = (fetcher: typeof fetch, signal?: AbortSignal) => {
    const auth = { token: 't' };
    const released: unknown[] = [];
    const adapter = createRunnerClaudeAdapter({
      env,
      getAuthSnapshot: async () => auth,
      releaseAuthSnapshot: (snapshot) => {
        released.push(snapshot);
      },
      fetcher,
    });
    if (!adapter) throw new Error('adapter should be configured');
    return { auth, released, result: adapter.messages([{ role: 'user', content: 'ping' }], 'claude-test', {}, signal) };
  };

  it('gives the snapshot back once after a successful exec', async () => {
    const { auth, released, result } = run((async () => Response.json({ status: 'ok', output: 'pong' })) as unknown as typeof fetch);
    await result;
    expect(released).toEqual([auth]);
  });

  it('gives the snapshot back once when the runner fails', async () => {
    const { auth, released, result } = run((async () => Response.json({ status: 'fail', error: 'nope' })) as unknown as typeof fetch);
    await expect(result).rejects.toMatchObject({ code: 'runner_failed' });
    expect(released).toEqual([auth]);
  });

  it('gives the snapshot back once when the caller aborts mid-exec', async () => {
    const controller = new AbortController();
    const hanging = ((_url: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        setTimeout(() => controller.abort(new Error('client gone')), 0);
      })) as unknown as typeof fetch;
    const { auth, released, result } = run(hanging, controller.signal);
    await expect(result).rejects.toThrow('client gone');
    expect(released).toEqual([auth]);
  });

  it('does not let a failing release mask the answer', async () => {
    const adapter = createRunnerClaudeAdapter({
      env,
      getAuthSnapshot: async () => ({ token: 't' }),
      releaseAuthSnapshot: async () => {
        throw new Error('release failed');
      },
      fetcher: (async () => Response.json({ status: 'ok', output: 'pong' })) as unknown as typeof fetch,
    });
    if (!adapter) throw new Error('adapter should be configured');
    await expect(adapter.messages([{ role: 'user', content: 'ping' }], 'claude-test', {})).resolves.toMatchObject({
      content: [{ type: 'text', text: 'pong' }],
    });
  });
});
