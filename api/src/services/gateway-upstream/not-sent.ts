/**
 * An upstream forward that ended before any provider acted on the request.
 *
 * The error keeps the status, code and envelope the request would have
 * answered with anyway (a route without a fallback renders it exactly as
 * before); `reason` only tells the gateway dispatch that a fallback source may
 * answer instead. It is a leaf module so the route resolution and the forward
 * can both read it without importing each other.
 *
 * Reasons, and why each one proves the provider did nothing:
 *  - `provider_engine_disabled` — the provider's fleet engine master switch is off; no call is made.
 *  - `upstream_unavailable` — this server has no upstream forward wired.
 *  - `upstream_unconfigured` — no candidate provider key exists.
 *  - `upstream_cooling` — every candidate is cooling down (fallback routes only: without a
 *    fallback the cooling keys are still tried).
 *  - `upstream_unreachable` — no candidate could open a connection.
 *  - `credit_used_up` — a `credit_drain` route and no provider key has monthly credit left, by
 *    this server's estimate or because the provider refused the last ones for it.
 *  - `upstream_refused` — the last candidate answered 401, 403 or 429 (fallback routes only:
 *    without a fallback that answer is passed through unchanged).
 *
 * Never not-sent: a header timeout (504), a connection lost after the request
 * may have been sent (502), and every committed provider status.
 */
import { ApiError } from '../../http/errors.js';

export type UpstreamNotSentReason =
  | 'provider_engine_disabled'
  | 'upstream_unavailable'
  | 'upstream_unconfigured'
  | 'upstream_cooling'
  | 'credit_used_up'
  | 'upstream_unreachable'
  | 'upstream_refused';

export class UpstreamNotSentError extends ApiError {
  /** Not part of the rendered body: the envelope reads `toJSON()` only. */
  readonly reason: UpstreamNotSentReason;

  constructor(
    reason: UpstreamNotSentReason,
    message: string,
    options: ConstructorParameters<typeof ApiError>[1] = {},
  ) {
    super(message, options);
    this.reason = reason;
  }
}

/** The not-sent reason of an error thrown by the forward, or null when the provider may have acted. */
export function fallbackReason(err: unknown): UpstreamNotSentReason | null {
  return err instanceof UpstreamNotSentError ? err.reason : null;
}
