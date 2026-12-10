import {
  createCanonicalAuthStoreService,
  type CanonicalAuthStoreDeps,
  type CanonicalAuthStoreService,
} from './canonical-auth-store.js';
import { wsPublisher } from '../ws/publisher.js';
import { ProviderAccountsService } from './provider-accounts.js';
import { readNewAccountUsage } from './account-usage-refresh.js';

/** All production upload surfaces share account discovery and retirement rules. */
export function createPooledAuthStoreService(deps: CanonicalAuthStoreDeps): CanonicalAuthStoreService {
  const base = createCanonicalAuthStoreService(deps);
  const accounts = new ProviderAccountsService(deps.db, deps.keyring);
  return {
    ...base,
    async storeCandidate(input) {
      const { account, created } = await accounts.resolveCandidateDetailed(
        input.auth,
        input.engine,
        input.accountId,
        input.sourceHostId,
        input.accountHint === true,
        input.enrollAccount === true,
        input.autoEnroll !== false,
      );
      const result = await base.storeCandidate({
        ...input,
        accountId: account.id,
        logDetails: { ...(input.logDetails ?? {}), ...(created ? { account_created: true } : {}) },
      });
      wsPublisher.publish('accounts.updated', { account_id: account.id });
      // A new account is read once at once; a refused login has nothing to read with.
      if (created && result.verification_state !== 'failed') readNewAccountUsage(input.engine, account.id);
      return { ...result, account_id: result.account_id ?? account.id, account_created: created, account_label: account.label };
    },
  };
}
