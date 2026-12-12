/**
 * The fleet's quota limits (`/admin/quota-mode`): the one reader for hosts,
 * the pool and server-side runs, so none of them has defaults of its own.
 * Unset values mean a hard stop at 95 %.
 */
import { SettingsService } from './settings.js';

export interface QuotaLimits {
  /** 50-100. */
  limitPercent: number;
  /** Refuse new work at the limit instead of only warning. */
  hardFail: boolean;
}

export async function readQuotaLimits(db: ConstructorParameters<typeof SettingsService>[0]): Promise<QuotaLimits> {
  const settings = new SettingsService(db);
  const limit = await settings.getInt('quota_limit_percent', 95);
  return { limitPercent: Math.max(50, Math.min(100, limit)), hardFail: await settings.getFlag('quota_hard_fail', true) };
}

/** The limit of one account: its quota reserve lowers the fleet's, never below 50. */
export function accountQuotaLimit(limitPercent: number, reserve: number): number {
  return reserve ? Math.max(50, limitPercent - reserve) : limitPercent;
}
