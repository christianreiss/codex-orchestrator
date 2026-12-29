import { Agent } from 'undici';
import { ApiError } from '../../http/errors.js';

/**
 * Fetch options of a runner exec. The runner answers when the CLI is done, and
 * a turn with a high effort takes longer than the 300 seconds `fetch` waits for
 * response headers, so `withRunnerCancellation` alone sets the deadline.
 */
export const RUNNER_FETCH = { dispatcher: new Agent({ headersTimeout: 0, bodyTimeout: 0 }) } as unknown as RequestInit;

/** Keep caller cancellation and the runner deadline active through body parsing. */
export async function withRunnerCancellation<T>(
  timeoutMs: number,
  caller: AbortSignal | undefined,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const deadline = new AbortController();
  const signal = caller ? AbortSignal.any([caller, deadline.signal]) : deadline.signal;
  const timer = setTimeout(() => deadline.abort(new ApiError('Runner request timed out.', {
    status: 504, code: 'runner_timeout', type: 'api_error',
  })), timeoutMs);
  try {
    signal.throwIfAborted();
    return await run(signal);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * What a failed runner fetch says about itself: the message, the network
 * cause code (undici puts it on `cause`, e.g. `UND_ERR_HEADERS_TIMEOUT`) and
 * how long the request ran. "fetch failed" alone cannot tell a header timeout
 * from a reset connection.
 */
export function runnerFetchFailure(err: unknown, startedAt: number): string {
  const message = err instanceof Error ? err.message : String(err);
  const cause = err instanceof Error ? (err.cause as { code?: unknown } | undefined) : undefined;
  const code = typeof cause?.code === 'string' ? ` (${cause.code})` : '';
  return `${message}${code} after ${Math.round(performance.now() - startedAt)} ms`;
}
