/**
 * A turn whose text goes out while the backend writes it, the same for every
 * wire; the wire's frames are the `LiveWriter`'s business.
 */
import type { LiveUsage, RunnerLive } from '../../services/adapters/runner-stream.js';
import { SSE_EARLY_FAILURE_MS, SSE_KEEPALIVE_MS, settledWithin } from './anthropic-sse.js';

export interface LiveWriter<T> {
  ping(): void;
  /** Throws when the key or its route no longer allows this response. */
  recheck(): void;
  start(usage: LiveUsage): void;
  text(delta: string): void;
  /** Whatever the stream still lacks of the finished turn, and its end. */
  finish(result: T): void;
  fail(err: unknown): void;
}

/**
 * Run `produce` and write its text as it comes. Until its first event, or for
 * `graceMs`, nothing is committed: a turn that fails by then throws, so the
 * client gets the real HTTP status. After that a failure is the stream's error
 * event. `produce` gets a signal that ends the run when the response may no
 * longer be served: the stream has begun, so closing it would not.
 */
export async function streamLive<T>(
  produce: (live: RunnerLive, stop: AbortSignal) => Promise<T>,
  open: () => LiveWriter<T>,
  intervalMs = SSE_KEEPALIVE_MS,
  graceMs = SSE_EARLY_FAILURE_MS,
): Promise<void> {
  const stop = new AbortController();
  const early: Array<(writer: LiveWriter<T>) => void> = [];
  let writer: LiveWriter<T> | null = null;
  let begin = (): void => {};
  const begun = new Promise<void>((resolve) => { begin = resolve; });
  const pass = (event: (writer: LiveWriter<T>) => void): void => {
    if (writer) return event(writer);
    early.push(event);
    begin();
  };
  const pending = produce({ start: (usage) => pass((to) => to.start(usage)), text: (delta) => pass((to) => to.text(delta)) }, stop.signal);
  const first = await settledWithin(Promise.race([pending, begun]), graceMs);
  if (first && !first.ok) throw first.error;
  try {
    writer = open();
  } catch (err) {
    stop.abort(err);
    throw err;
  }
  const to = writer;
  if (!first) to.ping();
  for (const event of early) event(to);
  const timer = setInterval(() => {
    try {
      to.recheck();
      to.ping();
    } catch (err) {
      stop.abort(err);
    }
  }, intervalMs);
  try {
    const result = await pending;
    to.recheck();
    to.finish(result);
  } catch (err) {
    to.fail(err);
  } finally {
    clearInterval(timer);
  }
}
