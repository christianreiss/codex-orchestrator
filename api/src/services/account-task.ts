import type { Engine } from '../util/engine.js';
import { ServiceUnavailableError } from '../http/errors.js';
import type { ProviderAccountsService } from './provider-accounts.js';
import type { RunnerValidationService } from './runner-validation.js';
import type { Database } from '../db/client.js';
import { assertFleetEngineEnabledForAdmin } from './engine-switch.js';
import { acquireServerAccount } from './server-account-lease.js';

/**
 * Reserve and release internal runner work under the same pool rules as every
 * other server-side run (`server-account-lease.ts`).
 */
export async function withAccountTask<T>(
  accounts: ProviderAccountsService | undefined,
  db: Database | undefined,
  validation: RunnerValidationService,
  engine: Engine,
  fallback: () => Promise<Record<string, unknown>>,
  run: (auth: Record<string, unknown>) => Promise<T>,
): Promise<T> {
  // Internal runner work (AI assist drafts) spends the engine's subscription
  // just like a host would; a fleet-disabled engine does none of it.
  if (db) await assertFleetEngineEnabledForAdmin(db, engine);
  if (!accounts || !db) return run(await fallback());
  // Grok and Kimi need their renewal owner, which drafts never run on: those engines find no credential here.
  const lease = await acquireServerAccount({ db, accounts, validation }, engine);
  if (!lease) throw new ServiceUnavailableError('Selected provider account is unavailable', 'account_unavailable');
  try {
    return await run(lease.auth);
  } finally {
    await lease.release();
  }
}
