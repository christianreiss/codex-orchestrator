/**
 * The runner's NDJSON answer to `POST /exec` with `stream: true`
 * (`docs/auth-runner.md`): `ping`, `start` and `text` lines while the CLI
 * writes, then one `result` with the object a plain exec answers with, or one
 * `error`.
 */

/** Input counts the provider reports when it begins to answer; null where it did not. */
export interface LiveUsage {
  input_tokens: number | null;
  cache_creation_input_tokens: number | null;
  cache_read_input_tokens: number | null;
}

/** Receives an answer while it is written. Neither call may throw. */
export interface RunnerLive {
  start(usage: LiveUsage): void;
  text(delta: string): void;
}

const count = (value: unknown): number | null => (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null);

/**
 * The runner's answer object; of a turn asked for with `live`, its text goes
 * there as it arrives. An older runner ignores `stream` and answers plain JSON, as does a refusal before the
 * run. An `error` line becomes the `detail` object the runner's HTTP errors
 * have. Throws when the answer is neither, or ends without its last line.
 */
export async function readRunnerAnswer(res: Response, live?: RunnerLive): Promise<unknown> {
  if (!live || !res.headers.get('content-type')?.includes('ndjson') || !res.body) return res.json();
  const decoder = new TextDecoder();
  let pending = '';
  let answer: unknown;
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    const lines = (pending + decoder.decode(chunk, { stream: true })).split('\n');
    pending = lines.pop()!;
    for (const line of lines) {
      if (line === '') continue;
      const event = JSON.parse(line) as Record<string, unknown>;
      if (event.type === 'result') answer = event.result;
      else if (event.type === 'error') answer = { status: 'fail', detail: event.detail };
      else if (event.type === 'text' && typeof event.text === 'string') live.text(event.text);
      else if (event.type === 'start') {
        live.start({
          input_tokens: count(event.input_tokens),
          cache_creation_input_tokens: count(event.cache_creation_input_tokens),
          cache_read_input_tokens: count(event.cache_read_input_tokens),
        });
      }
    }
  }
  if (answer === undefined) throw new Error('the runner stream ended without a result');
  return answer;
}
