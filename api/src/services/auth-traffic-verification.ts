import { ownerRuntimeFor, mutateOwnerState } from '../control-plane/state/runtime.js';
import { stageUpdate } from '../control-plane/state/rows.js';
// Traffic-as-verification: a successful gateway exec ran a real completion
// with the canonical credential, which proves the token live at zero extra
// cost. Touching verificationCheckedAt moves the verification worker's
// dynamic probe schedule forward, so background probes only fire when the
// fleet is idle. The launch gate is untouched — it serves on the stored
// verdict alone and never reads the timestamp.
import { and, eq, isNull } from 'drizzle-orm';
import { authPayloads } from '../db/schema.js';
import type { Database } from '../db/client.js';
import type { Engine } from '../util/engine.js';
import type { CanonicalPayloadRow, RunnerValidationService } from './runner-validation.js';
import { writeRunnerTelemetry } from './runner-telemetry.js';
import { nowIso } from '../util/timestamp.js';
import { assertQuotaReserve } from './account-reserve.js';
import { acquireServerAccount, type ServerAccountDeps, type ServerAccountOptions } from './server-account-lease.js';

export interface AuthTrafficVerifier {
  /**
   * Drop-in canonical-snapshot provider for the gateway adapters. Associates
   * each returned snapshot with the verified payload row it came from.
   */
  getAuthSnapshot(): Promise<unknown | null>;
  /** Fire-and-forget, rate-limited; pass the exact snapshot used by the exec. */
  recordExecSuccess(snapshot: unknown): void;
  /**
   * Gives back the account lease behind a snapshot (pool mode). Call it once
   * the exec that used the snapshot is over, on every path; repeat calls and
   * unknown snapshots are no-ops. Never throws.
   */
  releaseSnapshot(snapshot: unknown): Promise<void>;
}

export interface AuthTrafficVerifierDeps {
  db: Database;
  runnerValidation: RunnerValidationService;
  engine: Engine;
  /**
   * Pick the account per request from the engine's pool (`server-account-lease.ts`),
   * the same rules a host launch follows. Without it every request is served
   * by the canonical head.
   */
  pool?: Omit<ServerAccountDeps, 'db' | 'validation'> & ServerAccountOptions;
  /** Head mode only: a renewal owner may provide an access-only projection of its exact account head. */
  snapshotProvider?: () => Promise<{ row: CanonicalPayloadRow; auth: Record<string, unknown> }>;
  /** Minimum gap between touches; default one minute. */
  minIntervalMs?: number;
  /**
   * Refuses the served account when new work would spend its quota reserve
   * (default `assertQuotaReserve`: 429 `quota_reserve`). Head mode only: the
   * canonical head is served with no ceiling otherwise. Pool mode applies the
   * reserve while it picks the account.
   */
  reserveGuard?: (accountId: number | null | undefined) => Promise<void>;
  now?: () => string;
  nowMs?: () => number;
  log?: { debug?: (obj: unknown, msg: string) => void };
}

export function createAuthTrafficVerifier(deps: AuthTrafficVerifierDeps): AuthTrafficVerifier {
  const { db, runnerValidation, engine } = deps;
  const minIntervalMs = deps.minIntervalMs ?? 60_000;
  const now = deps.now ?? nowIso;
  const nowMs = deps.nowMs ?? Date.now;
  const servedRows = new WeakMap<object, { id: number; accountId?: number | null; release?: () => Promise<void> }>();
  let lastTouchRowId: number | null = null;
  let lastTouchMs = -Infinity;

  return {
    async getAuthSnapshot(): Promise<unknown | null> {
      // A test double without a query builder has no account pool: it keeps the canonical head.
      const pool = typeof (db as { select?: unknown }).select === 'function' ? deps.pool : undefined;
      if (pool) {
        const lease = await acquireServerAccount({ ...pool, db, validation: runnerValidation }, engine, pool);
        if (!lease) return null;
        const snapshot = { ...lease.auth };
        servedRows.set(snapshot, { id: lease.row.id, accountId: lease.row.accountId, release: lease.release });
        return snapshot;
      }
      const provided = deps.snapshotProvider ? await deps.snapshotProvider() : null;
      const row = provided?.row ?? (await runnerValidation.resolveCanonicalPayload(engine));
      const auth = provided?.auth ?? (row ? runnerValidation.canonicalAuthFromPayload(row) : null);
      if (auth === null || row === null) return null;
      // The head account keeps a quota reserve and is at its fleet limit: refuse before any work runs.
      await (deps.reserveGuard ?? ((accountId) => assertQuotaReserve(db, engine, accountId)))(row.accountId);
      // Give every request a distinct identity, even if a provider caches its
      // decoded object. Weak keys retain no credential after the request ends.
      const snapshot = { ...auth };
      servedRows.set(snapshot, { id: row.id, accountId: row.accountId });
      return snapshot;
    },

    async releaseSnapshot(snapshot: unknown): Promise<void> {
      if (snapshot === null || typeof snapshot !== 'object') return;
      const served = servedRows.get(snapshot);
      const release = served?.release;
      if (!served || !release) return;
      served.release = undefined;
      await release().catch(() => {});
    },

    recordExecSuccess(snapshot: unknown): void {
      if (snapshot === null || typeof snapshot !== 'object') return;
      const served = servedRows.get(snapshot);
      if (served === undefined) return;
      const rowId = served.id;
      // Optimistic synchronous guard: concurrent successes inside the window
      // collapse to one touch without awaiting anything on the request path.
      const at = nowMs();
      if (rowId === lastTouchRowId && at - lastTouchMs < minIntervalMs) return;
      void (async () => {
        // Only touch the row the snapshot came from, and only while it is
        // still the verified canonical head — traffic proof must never
        // resurrect a failed or pending lineage.
        const owner = ownerRuntimeFor(db);
        if (owner) {
          const snapshot = owner.state.snapshot(),
            pointer = served.accountId
              ? snapshot.accounts.get(served.accountId)
              : snapshot.table('authCanonicalHeads').get(engine),
            row = snapshot.table('authPayloads').get(rowId);
          if (pointer?.payloadId !== rowId || row?.verificationState !== 'verified' || row.supersededAt)
            return;
          const checkedAt = nowMs();
          if (rowId === lastTouchRowId && checkedAt - lastTouchMs < minIntervalMs) return;
          lastTouchRowId = rowId;
          lastTouchMs = checkedAt;
          const ts = now();
          const touched = await mutateOwnerState(owner, {
            kind: 'auth.traffic.verified',
            persistence: 'volatile',
            payload: { engine, rowId, checkedAt: ts },
            prepare(c) {
              const pointer = served.accountId
                  ? c.snapshot.accounts.get(served.accountId)
                  : c.snapshot.table('authCanonicalHeads').get(engine),
                current = c.snapshot.table('authPayloads').get(rowId);
              if (
                pointer?.payloadId !== rowId ||
                current?.verificationState !== 'verified' ||
                current.supersededAt
              )
                return false;
              if (!current.verificationCheckedAt || current.verificationCheckedAt < ts)
                stageUpdate(c, 'authPayloads', rowId, { verificationCheckedAt: ts });
              return true;
            },
          });
          if (touched) await writeRunnerTelemetry(db, engine, 'ok', ts);
          return;
        }
        const head = await runnerValidation.resolveCanonicalPayload(engine, served.accountId ?? undefined);
        if (!head || head.id !== rowId || head.verificationState !== 'verified') return;
        // A stale completion must neither credit nor throttle the replacement.
        // Recheck after the read so concurrent first successes still coalesce.
        const checkedAt = nowMs();
        if (rowId === lastTouchRowId && checkedAt - lastTouchMs < minIntervalMs) return;
        lastTouchRowId = rowId;
        lastTouchMs = checkedAt;
        const ts = now();
        const touched = await db
          .update(authPayloads)
          .set({ verificationCheckedAt: ts })
          .where(
            and(
              eq(authPayloads.id, rowId),
              eq(authPayloads.verificationState, 'verified'),
              isNull(authPayloads.supersededAt),
            ),
          );
        // A concurrent failure or replacement may have won after the head
        // lookup. A skipped touch supplies no runner-health proof.
        if (Number(touched[0]?.affectedRows ?? 0) === 0) return;
        await writeRunnerTelemetry(db, engine, 'ok', ts);
      })().catch((err) => deps.log?.debug?.({ err, engine }, 'traffic verification touch failed'));
    },
  };
}
