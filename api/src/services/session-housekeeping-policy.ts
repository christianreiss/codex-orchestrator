/**
 * The session housekeeping rule as stored in settings, read from an owner
 * snapshot. A leaf module: server retention reads it too, and
 * session-housekeeping.ts already imports server retention.
 */
import { ValidationError } from '../http/errors.js';
import type { Engine } from '../util/engine.js';
import type { OwnerStateSnapshot } from '../control-plane/state/store.js';

export function ownedHousekeepingPolicy(snapshot: OwnerStateSnapshot, engine: Engine, hostId: number) {
  const raw = snapshot.setting(housekeepingKey(engine, hostId)), fleetRaw = snapshot.setting(housekeepingKey(engine));
  const fleet = fleetRaw ? validateHousekeeping(JSON.parse(fleetRaw)) : { ...DEFAULT_HOUSEKEEPING };
  const override = raw ? validateHousekeeping(JSON.parse(raw)) : null;
  return { ...(override ?? fleet), source: override ? 'host' : 'fleet', override, fleet };
}

export interface HousekeepingPolicy { enabled: boolean; retention_days: number; max_bytes: number; min_age_days: number }
export const DEFAULT_HOUSEKEEPING: HousekeepingPolicy = { enabled: true, retention_days: 30, max_bytes: 5 * 1024 ** 3, min_age_days: 7 };
export function validateHousekeeping(value: unknown): HousekeepingPolicy {
  const p = value as HousekeepingPolicy;
  if (!p || typeof p.enabled !== 'boolean' || !Number.isInteger(p.retention_days) || p.retention_days < 1 || p.retention_days > 3650 ||
      !Number.isSafeInteger(p.max_bytes) || p.max_bytes < 1024 ** 2 || p.max_bytes > 1024 ** 4 ||
      !Number.isInteger(p.min_age_days) || p.min_age_days < 1 || p.min_age_days > p.retention_days)
    throw new ValidationError('Housekeeping needs enabled, retention_days (1–3650), max_bytes (1 MiB–1 TiB), and min_age_days (1–retention_days)');
  return { enabled: p.enabled, retention_days: p.retention_days, max_bytes: p.max_bytes, min_age_days: p.min_age_days };
}
export const housekeepingKey = (engine: Engine, hostId?: number) => `session_housekeeping_${engine}${hostId == null ? '' : `_host_${hostId}`}`;
