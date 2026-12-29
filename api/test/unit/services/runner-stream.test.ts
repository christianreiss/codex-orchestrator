import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRunnerClaudeAdapter } from '../../../src/services/adapters/runner-claude.js';
import { RunnerOpenAiAdapter } from '../../../src/services/adapters/runner-openai.js';
import type { Env } from '../../../src/env.js';

/** The runner's NDJSON answers, through both adapters. */
const RESULT = { status: 'ok', output: 'Hellö', finish_reason: 'stop', native_stop_reason: 'end_turn', input_tokens: 7, output_tokens: 3,
  cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
const START = { type: 'start', input_tokens: 7, cache_creation_input_tokens: null, cache_read_input_tokens: 0 };
const TEXTS = [{ type: 'text', text: 'Hel' }, { type: 'ping' }, { type: 'text', text: 'lö' }];

/** The lines cut every five bytes, so neither a line nor a character arrives whole. */
function ndjson(lines: unknown[]): Response {
  const bytes = new TextEncoder().encode(lines.map((line) => `${JSON.stringify(line)}\n`).join(''));
  return new Response(new ReadableStream({
    start(controller) {
      for (let at = 0; at < bytes.length; at += 5) controller.enqueue(bytes.slice(at, at + 5));
      controller.close();
    },
  }), { headers: { 'content-type': 'application/x-ndjson' } });
}

afterEach(() => { vi.unstubAllGlobals(); });

describe.each(['messages', 'chat'] as const)('a streamed exec through the %s adapter', (wire) => {
  async function ask(answer: () => Response | Promise<Response>, options: { engine?: 'claude' | 'codex'; live?: boolean; signal?: AbortSignal } = {}) {
    const seen: unknown[] = [];
    const live = { start: (usage: unknown) => { seen.push(usage); }, text: (delta: string) => { seen.push(delta); } };
    const hooks = { success: vi.fn(), release: vi.fn(async () => {}) };
    let body: Record<string, unknown> = {};
    const fetcher = (async (_url: string, init: RequestInit) => {
      body = JSON.parse(String(init.body));
      return answer();
    }) as unknown as typeof fetch;
    vi.stubGlobal('fetch', fetcher);
    const engine = options.engine ?? 'claude';
    const turnOptions = options.live === false ? {} : { live };
    const turn = [{ role: 'user' as const, content: 'hi' }];
    const run = wire === 'messages'
      ? createRunnerClaudeAdapter({
        env: { AUTH_RUNNER_URL: 'https://runner.example', AUTH_RUNNER_SHARED_SECRET: 's' } as unknown as Env, engine, fetcher,
        getAuthSnapshot: async () => ({}), onExecSuccess: hooks.success, releaseAuthSnapshot: hooks.release,
      })!.messages(turn, 'm', {}, options.signal, turnOptions).then((message) => message.content.map((block) => (block as { text: string }).text).join(''))
      : new RunnerOpenAiAdapter({
        engine, execUrl: 'https://runner.example/exec', sharedSecret: 's', timeoutSeconds: 5,
        authSnapshot: async () => ({}), onExecSuccess: hooks.success, releaseAuthSnapshot: hooks.release,
      }).chatCompletions(turn, 'm', {}, options.signal, turnOptions).then((result) => result.choices[0]!.message.content);
    const outcome = await run.then((text) => ({ text }), (error: unknown) => ({ error: error as { code?: string; status?: number; message: string } }));
    return { ...outcome, seen, body, hooks } as { text?: string; error?: { code?: string; status?: number; message: string }; seen: unknown[]; body: Record<string, unknown>; hooks: typeof hooks };
  }

  it('hands the text on in order and returns the result', async () => {
    const { text, seen, body, hooks } = await ask(() => ndjson([START, ...TEXTS, { type: 'result', result: RESULT }]));
    expect(body.stream).toBe(true);
    expect(seen).toEqual([{ input_tokens: 7, cache_creation_input_tokens: null, cache_read_input_tokens: 0 }, 'Hel', 'lö']);
    expect(text).toBe('Hellö');
    expect(hooks.success).toHaveBeenCalledTimes(1);
    expect(hooks.release).toHaveBeenCalledTimes(1);
  });

  it('asks for a stream only on Claude and only for a live turn', async () => {
    const plain = () => Response.json(RESULT);
    expect((await ask(plain, { live: false })).body).not.toHaveProperty('stream');
    expect((await ask(plain, { engine: 'codex' })).body).not.toHaveProperty('stream');
  });

  it('takes the plain answer of an older runner', async () => {
    const { text, seen } = await ask(() => Response.json(RESULT));
    expect(text).toBe('Hellö');
    expect(seen).toEqual([]);
  });

  it.each([
    ['an error line', [START, ...TEXTS, { type: 'error', status: 504, detail: 'exec timeout' }], 'runner_failed', 'exec timeout'],
    ['a failed run', [START, { type: 'result', result: { status: 'fail', error: 'broke while' } }], 'runner_failed', 'broke while'],
    ['a stream without its last line', [START, ...TEXTS], 'runner_bad_response', 'Invalid runner response'],
  ])('fails on %s and gives the account back', async (_case, lines, code, detail) => {
    const { error, hooks } = await ask(() => ndjson(lines));
    expect(error).toMatchObject({ status: 502, code });
    expect(error!.message).toContain(detail);
    expect(hooks.success).not.toHaveBeenCalled();
    expect(hooks.release).toHaveBeenCalledTimes(1);
  });

  it('ends with the reason of the caller when it leaves in the middle', async () => {
    const caller = new AbortController();
    const reason = new Error('left');
    const { error, hooks } = await ask(() => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(`${JSON.stringify(TEXTS[0])}\n`));
        setTimeout(() => { caller.abort(reason); controller.error(reason); }, 10);
      },
    }), { headers: { 'content-type': 'application/x-ndjson' } }), { signal: caller.signal });
    expect(error).toBe(reason);
    expect(hooks.success).not.toHaveBeenCalled();
    expect(hooks.release).toHaveBeenCalledTimes(1);
  });
});
