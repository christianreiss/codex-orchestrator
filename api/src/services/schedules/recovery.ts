import { createHash } from 'node:crypto';

/** Base cadence is a minimum; cap exponential growth, then add positive jitter. */
export function recoveryDelaySeconds(base: number, failedAttempts: number, random = Math.random): number {
  const capped = Math.min(base * 2 ** Math.min(failedAttempts, 20), Math.max(base, 3600));
  return Math.ceil(capped * (1 + Math.max(0, Math.min(1, random())) * 0.2));
}

/**
 * Client id of the fresh wake a run gets for recovery `attempt` (1, 2, …) after
 * a capacity failure of accepted work. A run's first wake uses the run id. The
 * bus keeps one message per sender and client id, and `client_message_id` holds
 * exactly 36 characters, so each attempt derives its own UUID-shaped id.
 */
export function retryClientMessageId(runId: string, attempt: number): string {
  const hash = createHash('sha256').update(`schedule-retry:${runId}:${attempt}`).digest('hex');
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-5${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}
