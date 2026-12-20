import type { Database } from '../db/client.js';
import type { Env } from '../env.js';
import type { Keyring } from '../security/keyring.js';
import { ChatGptUsageService } from './chatgpt-usage.js';
import { GrokUsageService } from './grok-usage.js';
import { KimiUsageService } from './kimi-usage.js';
import { createGrokAuthOwner } from './grok-auth-owner.js';
import { createKimiAuthOwner } from './kimi-auth-owner.js';
import { createRunnerClient } from './runner-client.js';
import { readClaudeAccountUsage, type ClaudeUsageReadResult } from './claude-usage-read.js';
import { reconcileQuotaExhaustion } from './quota-exhaustion.js';
import { AccountSwitchService } from './account-switch.js';
import { ProviderAccountsService } from './provider-accounts.js';
import { ownerRuntimeFor } from '../control-plane/state/runtime.js';
import type { ClaudeModelAccessResult } from './claude-model-access.js';
import { ENGINE_CLAUDE, type Engine } from '../util/engine.js';
import { wsPublisher } from '../ws/publisher.js';

/**
 * What an operator's Verify did to the account's quota reading (2026-12-10).
 * `read`: the provider answered and the reading is stored. `skipped`: nothing was asked
 * (`reason` says why). `failed`: the provider was asked and gave no usable reading.
 */
export interface AccountUsageRefresh {
  outcome: 'read' | 'skipped' | 'failed';
  reason: string | null;
}

/**
 * The follow-ups of a stored server-side Claude reading, the same as for a statusline report
 * (POST /claude/usage/report). Shared by the scheduled read and Verify.
 */
export async function afterClaudeUsageRead(db: Database, keyring: Keyring, accountId: number, result: ClaudeUsageReadResult): Promise<void> {
  if (result.bankedChanged) wsPublisher.publish('accounts.updated', { engine: ENGINE_CLAUDE, reason: 'banked_resets' });
  if (!result.stored) return;
  wsPublisher.publish('claude.usage.updated', { fetched_at: result.stored.fetchedAt });
  await reconcileQuotaExhaustion(db, ENGINE_CLAUDE, accountId, {
    short_resets_at: result.stored.fiveHourResetsAt,
    long_resets_at: result.stored.sevenDayResetsAt,
  });
  await new AccountSwitchService(db, keyring).evaluate(ENGINE_CLAUDE);
}

/** The audit actor of a CVP flag the server set from Anthropic's model list. */
export const MODEL_LIST_ACTOR = "server: Anthropic's model list";

/**
 * A decisive model-list reading sets the account's CVP flag (`claude-model-access.ts`), audited as
 * `provider_account.cvp_changed` with `source: 'model_list'`; a change lets the policy move Mythos
 * scopes where the Claude target rule now allows. Shared by the scheduled read and Verify.
 */
export async function afterClaudeModelAccess(db: Database, keyring: Keyring, accountId: number, result: ClaudeModelAccessResult): Promise<void> {
  const account = ownerRuntimeFor(db).state.snapshot().accounts.get(accountId);
  // No write when the flag already follows the reading: update() audits every call (`account.updated`),
  // and every token refresh brings a new head and a new reading. The console still shows the reading.
  if (result.served === undefined || !account || !!account.cvpVerified === result.served) {
    if (result.outcome !== 'not_due' && result.outcome !== 'backoff') wsPublisher.publish('accounts.updated', { engine: ENGINE_CLAUDE, account_id: accountId, reason: 'cvp_detection' });
    return;
  }
  await new ProviderAccountsService(db, keyring).update(accountId, { cvp_verified: result.served }, MODEL_LIST_ACTOR, { source: 'model_list' });
  await new AccountSwitchService(db, keyring).evaluate(ENGINE_CLAUDE);
}

/**
 * Reads one enabled account's quota now, past each engine's usual spacing. Codex, Grok and
 * Kimi use their normal pollers with `force`; Claude makes one access-token read (never a
 * refresh). Never throws: a failure is the answer's `failed`.
 */
export async function refreshAccountUsageNow(
  deps: { db: Database; env: Env; keyring: Keyring },
  engine: Engine,
  accountId: number,
): Promise<AccountUsageRefresh> {
  const { db, env, keyring } = deps;
  try {
    if (engine === 'codex') {
      const result = await new ChatGptUsageService(db, undefined, { env, keyring, accountId }).refresh();
      return result.status === 'ok' && !result.cached ? { outcome: 'read', reason: null } : { outcome: 'failed', reason: result.error ?? result.status };
    }
    if (engine === 'grok' || engine === 'kimi') {
      const runner = createRunnerClient({ env });
      const result =
        engine === 'grok'
          ? await new GrokUsageService({ db, authOwner: createGrokAuthOwner({ db, keyring, runner }) }).refreshAccount(accountId, { force: true })
          : await new KimiUsageService({ db, authOwner: createKimiAuthOwner({ db, keyring, runner }) }).refreshAccount(accountId, { force: true });
      if (!result.checked) return { outcome: 'skipped', reason: result.errorCode };
      return result.errorCode ? { outcome: 'failed', reason: result.errorCode } : { outcome: 'read', reason: null };
    }
    const result = await readClaudeAccountUsage({ db, keyring }, accountId, { force: true });
    // The reading is stored either way; a failed follow-up must not report it as failed.
    await afterClaudeUsageRead(db, keyring, accountId, result).catch((error: unknown) =>
      console.warn('verify usage read: follow-up failed', error instanceof Error ? error.message : String(error)),
    );
    switch (result.outcome) {
      case 'read':
        return { outcome: 'read', reason: null };
      case 'not_due':
      case 'backoff':
      case 'access_expired':
      case 'no_credentials':
        return { outcome: 'skipped', reason: result.outcome };
      default:
        return { outcome: 'failed', reason: result.outcome };
    }
  } catch (error) {
    return { outcome: 'failed', reason: error instanceof Error ? error.message : String(error) };
  }
}

type NewAccountUsageReader = (engine: Engine, accountId: number) => Promise<AccountUsageRefresh>;
let newAccountUsageReader: NewAccountUsageReader | null = null;

/** The API boot installs the reader; without one (tests, tools) a new account is not read. */
export function setNewAccountUsageReader(reader: NewAccountUsageReader | null): void {
  newAccountUsageReader = reader;
}

/**
 * A new account gets one quota reading right away (2026-12-10), so the console shows where it
 * stands instead of "unknown" until the first session or poll. Fire and forget: the store's
 * answer never waits for it, and a failure only leaves the account unread as before.
 */
export function readNewAccountUsage(engine: Engine, accountId: number): void {
  const reader = newAccountUsageReader;
  if (!reader) return;
  void reader(engine, accountId)
    .then((usage) => {
      if (usage.outcome === 'read') wsPublisher.publish('accounts.updated', { account_id: accountId, reason: 'new_account_usage' });
    })
    .catch(() => undefined);
}
