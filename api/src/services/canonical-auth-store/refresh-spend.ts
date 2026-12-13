import { patchCanonicalPayload } from '../../control-plane/streams/canonical-state.js';
import type { Database } from '../../db/client.js';
import { ConflictError } from '../../http/errors.js';
import { ENGINE_CLAUDE, ENGINE_CODEX, type Engine } from '../../util/engine.js';
import { nowIso } from '../../util/timestamp.js';
import { wsPublisher } from '../../ws/publisher.js';
import type { CanonicalPayloadRow, RunnerValidationService } from '../runner-validation.js';

/** The store side of account-refresh-spend.ts: Claude/Codex heads the server renewed or saw refused. */
export interface RefreshSpendCore {
  readonly db: Database;
  readonly runnerValidation: RunnerValidationService;
  withEngineStoreLock<T>(engine: string, fn: () => Promise<T>): Promise<T>;
  promotePendingQuarantine(payloadId: number, engine: Engine, expectedHead: CanonicalPayloadRow | null, now: string, accountId?: number): Promise<boolean>;
}

export function createRefreshSpend(core: RefreshSpendCore) {
  const { db, runnerValidation, withEngineStoreLock, promotePendingQuarantine } = core;

  async function promoteRefreshSpendCandidate(payloadId: number, base: CanonicalPayloadRow): Promise<boolean> {
    const engine = base.engine as Engine;
    if (!base.accountId || (engine !== ENGINE_CLAUDE && engine !== ENGINE_CODEX))
      throw new ConflictError('Refresh spend promotes only account-scoped Claude/Codex heads', 'refresh_spend_invalid');
    return withEngineStoreLock(`${engine}:${base.accountId}`, () =>
      promotePendingQuarantine(payloadId, engine, base, nowIso(), base.accountId!));
  }

  async function failRefreshSpendHead(input: { engine: Engine; accountId: number; digest: string; reason: string }): Promise<boolean> {
    const { engine, accountId, digest } = input;
    return withEngineStoreLock(`${engine}:${accountId}`, async () => {
      const row = await runnerValidation.resolveCanonicalPayload(engine, accountId);
      if (!row || row.sha256 !== digest || row.accountId !== accountId || row.verificationState !== 'verified') return false;
      await patchCanonicalPayload(db, row.id, {
        verificationState: 'failed',
        verificationCheckedAt: nowIso(),
        verificationReason: input.reason.slice(0, 500),
      });
      wsPublisher.publish('auth.invalidated', { engine, account_id: accountId });
      wsPublisher.publish('accounts.updated', { account_id: accountId });
      return true;
    });
  }

  return { promoteRefreshSpendCandidate, failRefreshSpendHead };
}
