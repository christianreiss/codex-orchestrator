import type { FastifyInstance } from 'fastify';
import type { Database } from '../db/client.js';
import type { Keyring } from '../security/keyring.js';
import { ProviderBillingService, providerBillingObligations } from '../services/provider-billing/index.js';
import { startOwnerWorker } from './owner-worker.js';

/**
 * Hourly Admin API spend readings of each provider billing org with a key.
 * Deadline-driven: a stored reading names its next due time, and a new key or
 * cycle day clears it so the org is read at once. Not gated by an engine master
 * switch: billing belongs to the provider, and an admin key serves no inference.
 */
export function startProviderBillingWorker(app: FastifyInstance, db: Database, keyring: Keyring): void {
  const billing = new ProviderBillingService({ db, keyring });
  startOwnerWorker(app, db, {
    name: 'provider-billing',
    tables: ['providerBillingOrgs'],
    select: providerBillingObligations,
    run: async (obligation) => {
      await billing.refresh(Number(obligation.key), { background: true });
      return { observed: true };
    },
    error: (error) => app.log.warn({ err: error }, 'provider billing reading failed'),
  });
}
