import { ServiceUnavailableError, ValidationError } from '../../http/errors.js';
import {
  compareRfc3339,
  formatRfc3339Nanos,
  isRfc3339,
  normalizeRfc3339Nanos,
  parseRfc3339Millis,
  parseRfc3339Nanos,
} from '../../util/timestamp.js';

// The ordering key of canonical generations is `last_refresh`, kept to nanoseconds.
const MIN_REFRESH_EPOCH_MS = Date.UTC(2000, 0, 1);
const MAX_FUTURE_SKEW_MS = 300 * 1000;

export function assertReasonableLastRefresh(value: string, field: string): void {
  if (!isRfc3339(value)) throw new ValidationError(`${field} must be an RFC3339 timestamp`, { param: field });
  const ts = parseRfc3339Millis(value);
  if (ts === null) throw new ValidationError(`${field} must be an RFC3339 timestamp`, { param: field });
  if (ts < MIN_REFRESH_EPOCH_MS) throw new ValidationError(`${field} is implausibly old`, { param: field });
  if (ts > Date.now() + MAX_FUTURE_SKEW_MS)
    throw new ValidationError(`${field} is in the future`, { param: field });
}

export function normalizeLastRefresh(value: string): string {
  const normalized = normalizeRfc3339Nanos(value);
  if (!normalized)
    throw new ValidationError('last_refresh must be an RFC3339 timestamp', { param: 'last_refresh' });
  return normalized;
}

export function nextCanonicalStamp(current: string, reflectRotationTime = false): string {
  const currentNanos = parseRfc3339Nanos(current);
  if (currentNanos === null) {
    throw new ServiceUnavailableError('Canonical auth timestamp is invalid', 'canonical_timestamp_exhausted');
  }
  const nowNanos = BigInt(Date.now()) * 1_000_000n;
  const nextNanos = reflectRotationTime && nowNanos > currentNanos ? nowNanos : currentNanos + 1_000_000n;
  if (nextNanos > nowNanos + BigInt(MAX_FUTURE_SKEW_MS) * 1_000_000n) {
    throw new ServiceUnavailableError(
      'Canonical auth timestamp cannot advance within the accepted future-skew bound',
      'canonical_timestamp_exhausted',
    );
  }
  return formatRfc3339Nanos(nextNanos);
}

export function compareCanonicalStamps(a: string, b: string): number {
  const compared = compareRfc3339(a, b);
  if (compared === null) {
    throw new ServiceUnavailableError('Canonical auth timestamp is invalid', 'canonical_timestamp_exhausted');
  }
  return compared;
}
