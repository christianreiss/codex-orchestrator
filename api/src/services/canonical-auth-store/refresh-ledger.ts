import { eq } from 'drizzle-orm';
import { canonicalTransaction, insertCanonicalPayload, type CanonicalDb } from '../../control-plane/streams/canonical-state.js';
import type { Database } from '../../db/client.js';
import { authPayloads } from '../../db/schema.js';
import { ConflictError } from '../../http/errors.js';
import type { Keyring } from '../../security/keyring.js';
import { encrypt } from '../../security/secret-box.js';
import { ENGINE_GROK, ENGINE_KIMI, type Engine } from '../../util/engine.js';
import { nowIso } from '../../util/timestamp.js';
import { persistAuditLog } from '../audit-log.js';
import { credentialMetadata, inspectCredential } from '../auth-generation.js';
import { highestGeneration } from '../credential-history.js';
import { normalizeGrokAuth } from '../grok-auth.js';
import { normalizeKimiAuth } from '../kimi-auth.js';
import type { CanonicalPayloadRow, NormalizedAuthEntry, RunnerValidationService } from '../runner-validation.js';

/**
 * The store side of the Grok/Kimi refresh owner (refresh-owner.ts): a renewed
 * login is stored as a pending candidate on the head it renews, before the
 * runner checks it, and promoted only while that head is still current.
 */
export interface RefreshLedgerCore {
  readonly db: Database;
  readonly keyring: Keyring;
  readonly runnerValidation: RunnerValidationService;
  readonly ownerAccountId: number | undefined;
  lockAccount(engine: Engine, accountId?: number): Promise<void>;
  readHeads(engine: Engine, accountId?: number): Promise<Array<{ payloadId: number; generation: number }>>;
  persistLegacyEntries(txDb: CanonicalDb, payloadId: number, entries: NormalizedAuthEntry[], canonical: Record<string, unknown>, engine: Engine, now: string): Promise<void>;
  promotePendingQuarantine(payloadId: number, engine: Engine, expectedHead: CanonicalPayloadRow | null, now: string, accountId?: number): Promise<boolean>;
}

export function createRefreshLedger(core: RefreshLedgerCore) {
  const { db, keyring, runnerValidation, ownerAccountId, lockAccount, readHeads, persistLegacyEntries, promotePendingQuarantine } = core;

  async function recordGrokRefreshCandidate(auth: Record<string, unknown>, base: CanonicalPayloadRow): Promise<CanonicalPayloadRow> {
    if (!base.accountId || ownerAccountId !== base.accountId) throw new ConflictError('Grok refresh requires its account owner', 'grok_owner_required');
    const canonical = normalizeGrokAuth(auth, true);
    const encoded = JSON.stringify(canonical);
    const entries = runnerValidation.normalizeAuthEntries(canonical, ENGINE_GROK);
    const identity = inspectCredential(canonical, ENGINE_GROK)!;
    const now = nowIso();
    let payloadId = 0;
    await canonicalTransaction(db, 'auth.grok.candidate', async tx => {
      await lockAccount(ENGINE_GROK, base.accountId!);
      const heads = await readHeads(ENGINE_GROK, base.accountId!);
      if (heads[0]?.payloadId !== base.id || heads[0]?.generation !== base.generation) throw new ConflictError('Grok generation changed during refresh', 'grok_generation_conflict');
      const generation = (await highestGeneration(tx, ENGINE_GROK, base.generation ?? 0, base.accountId!)) + 1;
      payloadId = await insertCanonicalPayload(tx, { accountId: base.accountId, engine: ENGINE_GROK, lastRefresh: String(canonical.last_refresh), sha256: runnerValidation.calculateDigest(encoded), body: encrypt(encoded, keyring), sourceHostId: null, createdAt: now, generation, parentPayloadId: base.id, sourceKind: 'grok_refresh', verificationState: 'pending', ...credentialMetadata(identity, keyring.active()) }, keyring);
      await persistLegacyEntries(tx, payloadId, entries, canonical, ENGINE_GROK, now);
      await persistAuditLog(tx, { action: 'grok.auth.refresh.candidate', engine: ENGINE_GROK, details: JSON.stringify({ account_id: base.accountId, payload_id: payloadId, base_generation: base.generation, generation }), createdAt: now });
    });
    return (await db.select().from(authPayloads).where(eq(authPayloads.id, payloadId)))[0]!;
  }

  async function promoteGrokRefreshCandidate(payloadId: number, base: CanonicalPayloadRow): Promise<boolean> {
    if (!base.accountId || ownerAccountId !== base.accountId) throw new ConflictError('Grok refresh requires its account owner', 'grok_owner_required');
    return promotePendingQuarantine(payloadId, ENGINE_GROK, base, nowIso(), base.accountId);
  }

  async function recordKimiRefreshCandidate(auth: Record<string, unknown>, base: CanonicalPayloadRow): Promise<CanonicalPayloadRow> {
    if (!base.accountId || ownerAccountId !== base.accountId) throw new ConflictError('Kimi refresh requires its account owner', 'kimi_owner_required');
    const canonical = normalizeKimiAuth(auth, true);
    const encoded = JSON.stringify(canonical);
    const entries = runnerValidation.normalizeAuthEntries(canonical, ENGINE_KIMI);
    const identity = inspectCredential(canonical, ENGINE_KIMI)!;
    const now = nowIso();
    let payloadId = 0;
    await canonicalTransaction(db, 'auth.kimi.candidate', async tx => {
      await lockAccount(ENGINE_KIMI, base.accountId!);
      const heads = await readHeads(ENGINE_KIMI, base.accountId!);
      if (heads[0]?.payloadId !== base.id || heads[0]?.generation !== base.generation) throw new ConflictError('Kimi generation changed during refresh', 'kimi_generation_conflict');
      const generation = (await highestGeneration(tx, ENGINE_KIMI, base.generation ?? 0, base.accountId!)) + 1;
      payloadId = await insertCanonicalPayload(tx, { accountId: base.accountId, engine: ENGINE_KIMI, lastRefresh: String(canonical.last_refresh), sha256: runnerValidation.calculateDigest(encoded), body: encrypt(encoded, keyring), sourceHostId: null, createdAt: now, generation, parentPayloadId: base.id, sourceKind: 'kimi_refresh', verificationState: 'pending', ...credentialMetadata(identity, keyring.active()) }, keyring);
      await persistLegacyEntries(tx, payloadId, entries, canonical, ENGINE_KIMI, now);
      await persistAuditLog(tx, { action: 'kimi.auth.refresh.candidate', engine: ENGINE_KIMI, details: JSON.stringify({ account_id: base.accountId, payload_id: payloadId, base_generation: base.generation, generation }), createdAt: now });
    });
    return (await db.select().from(authPayloads).where(eq(authPayloads.id, payloadId)))[0]!;
  }

  async function promoteKimiRefreshCandidate(payloadId: number, base: CanonicalPayloadRow): Promise<boolean> {
    if (!base.accountId || ownerAccountId !== base.accountId) throw new ConflictError('Kimi refresh requires its account owner', 'kimi_owner_required');
    return promotePendingQuarantine(payloadId, ENGINE_KIMI, base, nowIso(), base.accountId);
  }

  return { recordGrokRefreshCandidate, promoteGrokRefreshCandidate, recordKimiRefreshCandidate, promoteKimiRefreshCandidate };
}
