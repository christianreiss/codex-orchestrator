import { ownerRuntimeFor } from '../control-plane/state/runtime.js';
import { z } from 'zod';
import type { Database } from '../db/client.js';
import type { Engine } from '../util/engine.js';

export const quotaPolicySchema = z.object({
  unlimited: z.boolean(),
  short_warn_percent: z.number().int().min(1).max(100).nullable(),
  long_warn_percent: z.number().int().min(1).max(100).nullable(),
  short_auto_resume: z.boolean(),
  long_auto_resume: z.boolean(),
}).strict();
export type QuotaPolicy = z.infer<typeof quotaPolicySchema>;
export const DEFAULT_QUOTA_POLICY: QuotaPolicy = {
  unlimited: false, short_warn_percent: 85, long_warn_percent: 85,
  short_auto_resume: true, long_auto_resume: false,
};
export const quotaPolicyKey = (engine: Engine, accountId?: number) =>
  accountId === undefined ? `quota_policy_${engine}` : `quota_policy_account_${accountId}`;
/** A stored policy: null when none is stored, limited without auto-resume when it does not parse. */
function parseStoredQuotaPolicy(raw: string | null | undefined): QuotaPolicy | null {
  if (!raw) return null;
  try { return quotaPolicySchema.parse(JSON.parse(raw)); }
  catch { return { ...DEFAULT_QUOTA_POLICY, short_auto_resume: false, long_auto_resume: false }; }
}

/**
 * Whether an account's quota is unlimited, by `readQuotaPolicy`'s rules, from
 * settings already at hand (an owner snapshot or draft): the launch pick and
 * the emulated budget read it this way.
 */
export function quotaUnlimited(setting: (key: string) => string | null | undefined, engine: Engine, accountId: number): boolean {
  return (parseStoredQuotaPolicy(setting(quotaPolicyKey(engine, accountId))) ?? parseStoredQuotaPolicy(setting(quotaPolicyKey(engine))) ?? DEFAULT_QUOTA_POLICY).unlimited;
}

export async function readQuotaPolicy(db: Pick<Database, 'select'>, engine: Engine, accountId?: number) {
  const read = async (key: string) => {
    const owner = ownerRuntimeFor(db);
    owner.assertOwner();
    return parseStoredQuotaPolicy(owner.state.snapshot().setting(key));
  };
  const defaults = await read(quotaPolicyKey(engine)) ?? DEFAULT_QUOTA_POLICY;
  const override = accountId === undefined ? null : await read(quotaPolicyKey(engine, accountId));
  return { defaults, override, effective: override ?? defaults };
}
