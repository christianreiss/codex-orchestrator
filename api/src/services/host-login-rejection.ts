import { ValidationError } from '../http/errors.js';
import { isRfc3339 } from '../util/timestamp.js';
import { ENGINE_CLAUDE, type Engine } from '../util/engine.js';

/**
 * A host's report that Claude Code could not refresh the canonical login the
 * wrapper installed (cxx 0.9.218+, `rejected_canonical` on `/auth` retrieve and
 * `/sync/bootstrap`). The server cannot see this on its own: a Claude login
 * whose access token expired is unverifiable without spending the shared
 * refresh token, so its stored verdict stays `verified` while idle.
 */
export interface HostLoginRejectionReport {
  digest: string;
  lastRefresh: string | null;
  accountUuid: string | null;
}

/** Outcome of a report, echoed as `rejected_canonical_result`. */
export type HostLoginRejectionResult = 'applied' | 'already_failed' | 'stale' | 'declined';

export const HOST_LOGIN_REJECTION_REASON = 'refresh_rejected';

/** The fixed phrase every host-reported rejection reason carries; see isHostLoginRejection. */
const REJECTION_PHRASE = 'could not refresh this login (rejected by the provider)';

export function hostLoginRejectionReason(fqdn: string, at: string): string {
  return `Claude Code on ${fqdn} ${REJECTION_PHRASE} at ${at}`.slice(0, 500);
}

/**
 * The host FQDN of a reason written by `hostLoginRejectionReason`, or null.
 * The phrase is owned here, so the console never parses the text itself.
 */
export function hostLoginRejectionHost(reason: string | null | undefined): string | null {
  if (!isHostLoginRejection(reason)) return null;
  const match = /^Claude Code on (\S+) /.exec(reason as string);
  return match?.[1] ?? null;
}

/** True for a verification reason written by a host-reported login rejection. */
export function isHostLoginRejection(reason: string | null | undefined): boolean {
  return typeof reason === 'string' && reason.includes(REJECTION_PHRASE);
}

/**
 * Validates the request field strictly: an object with a lowercase SHA-256
 * `digest`, `reason: "refresh_rejected"`, and optional RFC3339 `last_refresh`
 * and `account_uuid`. Unknown keys are ignored so a newer wrapper can add
 * detail without an older server refusing the whole sync.
 */
export function parseHostLoginRejection(value: unknown, engine: Engine): HostLoginRejectionReport {
  const param = 'rejected_canonical';
  if (engine !== ENGINE_CLAUDE)
    throw new ValidationError('rejected_canonical is reported only by Claude hosts', { param });
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new ValidationError('rejected_canonical must be an object', { param });
  const report = value as Record<string, unknown>;
  if (typeof report.digest !== 'string' || !/^[0-9a-f]{64}$/.test(report.digest))
    throw new ValidationError('rejected_canonical.digest must be a lowercase SHA-256 hex digest', { param: `${param}.digest` });
  if (report.reason !== HOST_LOGIN_REJECTION_REASON)
    throw new ValidationError(`rejected_canonical.reason must be "${HOST_LOGIN_REJECTION_REASON}"`, { param: `${param}.reason` });
  const lastRefresh = report.last_refresh;
  if (lastRefresh !== undefined && (typeof lastRefresh !== 'string' || !isRfc3339(lastRefresh)))
    throw new ValidationError('rejected_canonical.last_refresh must be an RFC3339 timestamp', { param: `${param}.last_refresh` });
  const accountUuid = report.account_uuid;
  if (accountUuid !== undefined && (typeof accountUuid !== 'string' || accountUuid.trim() === '' || accountUuid.length > 200))
    throw new ValidationError('rejected_canonical.account_uuid must be a non-empty string of at most 200 characters', {
      param: `${param}.account_uuid`,
    });
  return {
    digest: report.digest,
    lastRefresh: typeof lastRefresh === 'string' ? lastRefresh : null,
    accountUuid: typeof accountUuid === 'string' ? accountUuid.trim() : null,
  };
}
