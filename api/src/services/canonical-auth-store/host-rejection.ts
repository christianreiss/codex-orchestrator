import { patchCanonicalPayload } from '../../control-plane/streams/canonical-state.js';
import type { Database } from '../../db/client.js';
import type { Keyring } from '../../security/keyring.js';
import { ENGINE_CLAUDE, type Engine } from '../../util/engine.js';
import { nowIso } from '../../util/timestamp.js';
import { wsPublisher } from '../../ws/publisher.js';
import { appendAuditLog } from '../audit-log.js';
import { accessCredentialExpired, inspectCredential } from '../auth-generation.js';
import {
  HOST_LOGIN_REJECTION_REASON,
  hostLoginRejectionReason,
  type HostLoginRejectionReport,
  type HostLoginRejectionResult,
} from '../host-login-rejection.js';
import { ProviderAccountsService } from '../provider-accounts.js';
import type { RunnerValidationService } from '../runner-validation.js';
import { ACCESS_PROBE_MARGIN_MS, claudeAccountUuid } from './credential-rules.js';

export interface HostLoginRejectionInput extends HostLoginRejectionReport {
  engine: Engine;
  hostId: number;
  hostFqdn: string;
}

export interface HostLoginRejectionOutcome {
  result: HostLoginRejectionResult;
  /** Why the report was not applied (stale/declined), for the debug log. */
  detail?: string;
  accountId?: number;
  payloadId?: number;
}

/** What a host rejection report borrows from the store: its lock, nothing else. */
export interface HostRejectionCore {
  readonly db: Database;
  readonly keyring: Keyring;
  readonly runnerValidation: RunnerValidationService;
  withEngineStoreLock<T>(engine: string, fn: () => Promise<T>): Promise<T>;
}

export function createHostRejections(core: HostRejectionCore) {
  const { db, keyring, runnerValidation, withEngineStoreLock } = core;

  async function recordHostLoginRejection(input: HostLoginRejectionInput): Promise<HostLoginRejectionOutcome> {
    const { engine, digest } = input;
    if (engine !== ENGINE_CLAUDE) return { result: 'declined', detail: 'engine does not report login rejections' };
    const accountId = await new ProviderAccountsService(db, keyring).accountOfDigest(engine, digest);
    if (accountId === undefined) return { result: 'stale', detail: 'digest names no account payload' };
    // The store's own lock: an upload of the same account orders wholly
    // before (the head moved on, the report is stale) or after (it repairs).
    return withEngineStoreLock(`${engine}:${accountId}`, async (): Promise<HostLoginRejectionOutcome> => {
      const row = await runnerValidation.resolveCanonicalPayload(engine, accountId);
      if (!row || row.sha256 !== digest || row.engine !== engine || row.accountId !== accountId)
        return { result: 'stale', detail: 'digest is not the account head', accountId };
      if (row.verificationState === 'failed') return { result: 'already_failed', accountId, payloadId: row.id };
      if (row.verificationState !== 'verified')
        return { result: 'declined', detail: `head is ${row.verificationState}`, accountId, payloadId: row.id };
      const validated = runnerValidation.validateCanonicalPayload(row);
      const identity = validated ? inspectCredential(validated.auth, engine) : null;
      if (!validated || !identity || identity.kind !== 'claude_oauth' || identity.refresh === '')
        return { result: 'declined', detail: 'head is not a refreshable OAuth login', accountId, payloadId: row.id };
      // Claude Code refreshes only an access token that is (about to be)
      // expired. A head still live for longer cannot be the one whose refresh
      // failed, and the verification worker can probe it directly.
      if (!accessCredentialExpired(identity, Date.now() + ACCESS_PROBE_MARGIN_MS))
        return { result: 'declined', detail: 'head access token is not due for refresh', accountId, payloadId: row.id };
      const headAccountUuid = claudeAccountUuid(validated.auth);
      if (input.accountUuid && headAccountUuid && input.accountUuid !== headAccountUuid)
        return { result: 'declined', detail: 'cleared login names another Claude account', accountId, payloadId: row.id };
      const now = nowIso();
      await patchCanonicalPayload(db, row.id, {
        verificationState: 'failed',
        verificationCheckedAt: now,
        verificationReason: hostLoginRejectionReason(input.hostFqdn, now),
      });
      await appendAuditLog(db, {
        hostId: input.hostId,
        engine,
        action: 'provider_account.login_rejected',
        details: JSON.stringify({
          account_id: accountId,
          payload_id: row.id,
          host_id: input.hostId,
          reason: HOST_LOGIN_REJECTION_REASON,
          canonical_last_refresh: row.lastRefresh,
          reported_last_refresh: input.lastRefresh,
        }),
        createdAt: now,
      });
      wsPublisher.publish('auth.invalidated', { engine, account_id: accountId });
      wsPublisher.publish('accounts.updated', { account_id: accountId });
      return { result: 'applied', accountId, payloadId: row.id };
    });
  }

  return { recordHostLoginRejection };
}
