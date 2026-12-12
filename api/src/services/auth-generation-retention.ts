import { ownerRuntimeFor, mutateOwnerState } from '../control-plane/state/runtime.js';
import { authRetentionObligations } from '../ops/maintenance-obligations.js';
import { and, asc, eq, gt, inArray, lt, or } from 'drizzle-orm';
import {
  authCanonicalHeads,
  providerAccounts,
  authEntries,
  authPayloads,
  grokAuthRefreshState,
  hostAuthStates,
  kimiAuthRefreshState,
  versions,
} from '../db/schema.js';
import type { Database } from '../db/client.js';
import type { Keyring } from '../security/keyring.js';
import { decryptOrNull } from '../security/secret-box.js';
import { ENGINES, type Engine } from '../util/engine.js';
import { nowIso } from '../util/timestamp.js';
import { credentialMetadata, inspectCredential } from './auth-generation.js';
import { AUTH_HISTORY_RETENTION_DAYS, authRetentionContext, authRowDueAt, RENEWED_LOGIN_ENGINES, RENEWED_LOGIN_RETENTION_DAYS } from './auth-retention-rule.js';
import { createRunnerValidationService } from './runner-validation.js';

const BACKFILL_MARKER = 'auth_generation_ledger_v1';
export { AUTH_HISTORY_RETENTION_DAYS };
/** Rows deleted per prune call; a full batch means more history is waiting. */
export const AUTH_PRUNE_BATCH_LIMIT = 500;

export async function ensureAuthGenerationBackfill(db: Database, keyring: Keyring): Promise<void> {
  const marker = await db.select().from(versions).where(eq(versions.name, BACKFILL_MARKER));
  if (marker[0]?.version === 'complete') return;

  const validation = createRunnerValidationService({ db, keyring });
  const selected = new Map<Engine, number>();
  for (const engine of ENGINES) {
    const current = await validation.resolveCanonicalPayload(engine);
    if (current) selected.set(engine, current.id);
  }

  const rows = await db.select().from(authPayloads);
  for (const engine of ENGINES) {
    const engineRows = rows.filter((row) => row.engine === engine).sort((a, b) => a.id - b.id);
    const currentId = selected.get(engine);
    for (let i = 0; i < engineRows.length; i += 1) {
      const row = engineRows[i]!;
      if (row.accountId != null) continue;
      const generation = i + 1;
      const plaintext = decryptOrNull(row.body, keyring);
      let extracted: ReturnType<typeof credentialMetadata> | null = null;
      if (plaintext) {
        try {
          const auth = JSON.parse(plaintext) as Record<string, unknown>;
          const identity = inspectCredential(auth, engine);
          if (identity) extracted = credentialMetadata(identity, keyring.active());
        } catch {
          // Structurally corrupt history remains encrypted history, but cannot
          // participate in credential replay matching.
        }
      }
      const supersededAt = row.id === currentId ? null : (engineRows[i + 1]?.createdAt ?? nowIso());
      await db
        .update(authPayloads)
        .set({
          generation,
          ...(extracted ?? {}),
          supersededAt,
          purgeAfter: supersededAt ? retentionDeadline(supersededAt) : null,
        })
        .where(eq(authPayloads.id, row.id));
    }
    if (currentId) {
      const current = engineRows.find((row) => row.id === currentId);
      const generation =
        current?.accountId != null
          ? (current.generation ?? 0)
          : current
            ? engineRows.indexOf(current) + 1
            : engineRows.length;
      await db
        .insert(authCanonicalHeads)
        .values({ engine, payloadId: currentId, generation, updatedAt: nowIso() })
        .onDuplicateKeyUpdate({ set: { payloadId: currentId, generation, updatedAt: nowIso() } });
    }
  }

  await db
    .insert(versions)
    .values({ name: BACKFILL_MARKER, version: 'complete', updatedAt: nowIso() })
    .onDuplicateKeyUpdate({ set: { version: 'complete', updatedAt: nowIso() } });
}

export async function pruneSupersededAuth(
  db: Database,
  now = nowIso(),
  limit = AUTH_PRUNE_BATCH_LIMIT,
): Promise<number> {
  const owner = ownerRuntimeFor(db);
  if (owner) {
    const due = (snapshot: Parameters<typeof authRetentionObligations>[0]) =>
      authRetentionObligations(snapshot).filter(row => row.dueAt <= Date.parse(now)).slice(0, limit).map(row => Number(row.key));
    if (!due(owner.state.snapshot()).length) return 0;
    let removed = 0;
    await mutateOwnerState(owner, { kind: 'retention.auth-generations', payload: { now, limit }, prepare(context) {
      const ids = due(context.snapshot);
      if (!ids.length) return 0;
      const keys = new Set(ids);
      for (const row of context.draft.table('hostAuthStates').all()) if (keys.has(row.payloadId)) context.draft.removeRow('hostAuthStates', row);
      for (const id of ids) context.draft.remove('authPayloads', id);
      context.write(async tx => {
        await tx.delete(hostAuthStates).where(inArray(hostAuthStates.payloadId, ids));
        await tx.delete(authEntries).where(inArray(authEntries.payloadId, ids));
        await tx.delete(authPayloads).where(inArray(authPayloads.id, ids));
      });
      removed = ids.length; return removed;
    } });
    return removed;
  }
  const context = authRetentionContext({
    heads: await db.select().from(authCanonicalHeads),
    accounts: await db.select().from(providerAccounts),
    refreshes: [
      ...(await db.select({ basePayloadId: grokAuthRefreshState.basePayloadId, pendingPayloadId: grokAuthRefreshState.pendingPayloadId }).from(grokAuthRefreshState)),
      ...(await db.select({ basePayloadId: kimiAuthRefreshState.basePayloadId, pendingPayloadId: kimiAuthRefreshState.pendingPayloadId }).from(kimiAuthRefreshState)),
    ],
  });
  const renewedBefore = new Date(Date.parse(now) - RENEWED_LOGIN_RETENTION_DAYS * 86_400_000).toISOString();
  const ids: number[] = [];
  // Metadata pages only, until one batch is full; the rule decides per row.
  for (let after = 0; ids.length < limit; ) {
    const page = await db
      .select({
        id: authPayloads.id, accountId: authPayloads.accountId, engine: authPayloads.engine, generation: authPayloads.generation, sourceKind: authPayloads.sourceKind,
        createdAt: authPayloads.createdAt, accessExpiresAt: authPayloads.accessExpiresAt, supersededAt: authPayloads.supersededAt, purgeAfter: authPayloads.purgeAfter,
      })
      .from(authPayloads)
      .where(
        and(
          gt(authPayloads.id, after),
          or(
            and(lt(authPayloads.purgeAfter, now), lt(authPayloads.supersededAt, now)),
            and(inArray(authPayloads.engine, [...RENEWED_LOGIN_ENGINES]), lt(authPayloads.createdAt, renewedBefore)),
          ),
        ),
      )
      .orderBy(asc(authPayloads.id))
      .limit(limit);
    for (const row of page) {
      const dueAt = authRowDueAt(row, context);
      if (dueAt !== null && dueAt <= Date.parse(now) && ids.length < limit) ids.push(row.id);
    }
    if (page.length < limit) break;
    after = page.at(-1)!.id;
  }
  if (ids.length === 0) return 0;

  await db.transaction(async (tx) => {
    await tx.delete(hostAuthStates).where(inArray(hostAuthStates.payloadId, ids));
    await tx.delete(authEntries).where(inArray(authEntries.payloadId, ids));
    await tx.delete(authPayloads).where(inArray(authPayloads.id, ids));
  });
  return ids.length;
}

export function retentionDeadline(supersededAt: string): string {
  const instant = Date.parse(supersededAt);
  if (!Number.isFinite(instant)) throw new Error('invalid auth superseded_at');
  return new Date(instant + AUTH_HISTORY_RETENTION_DAYS * 86_400_000).toISOString();
}
