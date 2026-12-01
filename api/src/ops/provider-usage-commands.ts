import type { Database } from '../db/client.js';
import type { Env } from '../env.js';
import type { Keyring } from '../security/keyring.js';
import { GrokUsageService } from '../services/grok-usage.js';
import { KimiUsageService } from '../services/kimi-usage.js';
import { ChatGptUsageService } from '../services/chatgpt-usage.js';
import { createGrokAuthOwner } from '../services/grok-auth-owner.js';
import { createKimiAuthOwner } from '../services/kimi-auth-owner.js';
import { createRunnerClient } from '../services/runner-client.js';
import { readClaudeAccountUsage } from '../services/claude-usage-read.js';
import { reconcileQuotaExhaustion } from '../services/quota-exhaustion.js';
import { AccountSwitchService } from '../services/account-switch.js';
import { ENGINE_CLAUDE } from '../util/engine.js';
import { wsPublisher } from '../ws/publisher.js';
import type { OwnerWorkObligation, OwnerWorkResult } from './owner-worker.js';
/** Concrete provider operations invoked only by an indexed actual refresh deadline. */
export function createProviderUsageCommands(db: Database, env: Env, keyring: Keyring) {
  const grok = new GrokUsageService({
    db,
    authOwner: createGrokAuthOwner({ db, keyring, runner: createRunnerClient({ env }) }),
  });
  const kimi = new KimiUsageService({
    db,
    authOwner: createKimiAuthOwner({ db, keyring, runner: createRunnerClient({ env }) }),
  });
  return async (
    operation: 'grok-usage' | 'kimi-usage' | 'chatgpt-usage' | 'claude-usage',
    obligation: OwnerWorkObligation,
  ): Promise<OwnerWorkResult> => {
    if (operation === 'claude-usage') {
      const accountId = Number(obligation.key);
      const result = await readClaudeAccountUsage({ db, keyring }, accountId);
      if (result.bankedChanged) wsPublisher.publish('accounts.updated', { engine: ENGINE_CLAUDE, reason: 'banked_resets' });
      if (result.stored) {
        // Same follow-ups as a stored statusline report (POST /claude/usage/report).
        wsPublisher.publish('claude.usage.updated', { fetched_at: result.stored.fetchedAt });
        // Awaited so a failure reaches the worker's error log; the stored reading and the
        // read record already changed the obligation, so the retry does not ask Anthropic again.
        await reconcileQuotaExhaustion(db, ENGINE_CLAUDE, accountId, {
          short_resets_at: result.stored.fiveHourResetsAt,
          long_resets_at: result.stored.sevenDayResetsAt,
        });
        await new AccountSwitchService(db, keyring).evaluate(ENGINE_CLAUDE);
      }
      return { observed: true };
    }
    if (operation === 'grok-usage') await grok.refreshAccount(Number(obligation.key));
    else if (operation === 'kimi-usage') await kimi.refreshAccount(Number(obligation.key));
    else
      await new ChatGptUsageService(db, undefined, {
        env,
        keyring,
        ...(obligation.key === 'canonical' ? {} : { accountId: Number(obligation.key) }),
      }).fetchLatest();
    return { observed: true };
  };
}
