/**
 * Provider key telemetry: `last_used_at` and the `last_error_*` columns.
 *
 * Reasons come from a fixed vocabulary plus an HTTP status, never from a
 * provider response body: the admin chooses `base_url`, so echoing what that
 * URL answered would turn the key list into an SSRF read oracle. `safeReason`
 * still redacts key-like tokens and caps at 255 characters as a backstop.
 *
 * Writes are coalesced for 30 seconds per owner (the `gateway-key-usage.ts`
 * pattern) and flushed under `withOwnerBackgroundScope`, so a gateway request's
 * principal never authorises them and a flush never cuts a client's stream.
 *
 * The same buffer carries the monthly credit spend of keys that have a credit
 * (`recordProviderKeySpend`): USD micros, unreadable answers, the last
 * fallback-priced model and the provider's own "credit used up" refusal, per
 * key and cycle. A flush adds them to the stored cycle (or starts the new
 * cycle); spend buffered before a manual correction is dropped. The first
 * refusal of a cycle also keeps this server's estimate at that moment
 * (`credit_refused_spent_micros`) and is audited as
 * `provider_key.credit_refused`: the provider's refusal is the only reading of
 * the real balance, so the estimate beside it measures the estimate's error.
 * No request body, token text or provider answer is ever recorded.
 */
import { eq, sql } from 'drizzle-orm';
import {
  mutateOwnerState,
  ownerRuntimeFor,
  withOwnerBackgroundScope,
  type OwnerRuntime,
} from '../../control-plane/state/runtime.js';
import { stageUpdate } from '../../control-plane/state/rows.js';
import { adminAudit } from '../../control-plane/state/admin.js';
import type { Database } from '../../db/client.js';
import { providerApiKeys, type ProviderApiKey } from '../../db/schema.js';
import { billingPeriod } from '../provider-credit/period.js';
import { creditView, type PendingSpend } from '../provider-credit/state.js';

export type UpstreamReason =
  | 'ok'
  | 'unauthorized'
  | 'forbidden'
  | 'rate_limited'
  | 'credit_exhausted'
  | 'restricted'
  | 'upstream_error'
  | 'unexpected_status'
  | 'unreachable'
  | 'timeout'
  | 'blocked_address'
  | 'invalid_response';

export const UPSTREAM_REASONS: readonly UpstreamReason[] = [
  'ok',
  'unauthorized',
  'forbidden',
  'rate_limited',
  'credit_exhausted',
  'restricted',
  'upstream_error',
  'unexpected_status',
  'unreachable',
  'timeout',
  'blocked_address',
  'invalid_response',
];

export const MAX_REASON_LENGTH = 255;

export function reasonForStatus(status: number): UpstreamReason {
  if (status >= 200 && status < 300) return 'ok';
  if (status === 401) return 'unauthorized';
  if (status === 403) return 'forbidden';
  if (status === 429) return 'rate_limited';
  if (status >= 500) return 'upstream_error';
  return 'unexpected_status';
}

/** Key-shaped tokens: provider prefixes and long opaque runs. */
const KEY_LIKE = /\b(?:sk|xai|pk|rk|sess|key)[-_][A-Za-z0-9_-]{6,}|[A-Za-z0-9+/_-]{32,}={0,2}/gi;

export function safeReason(text: string): string {
  const redacted = text.replace(KEY_LIKE, '[redacted]');
  return redacted.length > MAX_REASON_LENGTH ? redacted.slice(0, MAX_REASON_LENGTH) : redacted;
}

/** `reason` or `reason (HTTP 401)`, always from the fixed vocabulary. */
export function describeReason(reason: UpstreamReason, status?: number | null): string {
  return safeReason(status ? `${reason} (HTTP ${status})` : reason);
}

interface PendingTelemetry {
  usedAt?: string;
  errorAt?: string;
  errorStatus?: number | null;
  errorReason?: string;
  spend?: PendingSpend;
}

const buffers = new WeakMap<OwnerRuntime, Map<number, PendingTelemetry>>();
const DEADLINE = 'provider-key-telemetry';
const FLUSH_MS = 30_000;

function pending(owner: OwnerRuntime, id: number): PendingTelemetry | null {
  if (!owner.state.snapshot().table('providerApiKeys').has(id)) return null;
  let buffer = buffers.get(owner);
  if (!buffer) {
    buffer = new Map();
    buffers.set(owner, buffer);
  }
  if (buffer.size === 0) owner.deadlines.schedule(DEADLINE, Date.now() + FLUSH_MS, () => flushProviderKeyTelemetry(owner));
  let entry = buffer.get(id);
  if (!entry) {
    entry = {};
    buffer.set(id, entry);
  }
  return entry;
}

/** A committed answer was served with this key. */
export function recordProviderKeyUse(db: Database, id: number, at = new Date().toISOString()): void {
  const owner = ownerRuntimeFor(db);
  if (!owner) {
    void legacyUpdate(db, id, { lastUsedAt: at });
    return;
  }
  const entry = pending(owner, id);
  if (entry && (!entry.usedAt || at > entry.usedAt)) entry.usedAt = at;
}

/** A key-specific failure (connect error, 401/403/429, timeout). */
export function recordProviderKeyError(
  db: Database,
  id: number,
  reason: UpstreamReason,
  status: number | null,
  at = new Date().toISOString(),
): void {
  const owner = ownerRuntimeFor(db);
  const text = describeReason(reason, status);
  if (!owner) {
    void legacyUpdate(db, id, { lastErrorAt: at, lastErrorStatus: status, lastErrorReason: text });
    return;
  }
  const entry = pending(owner, id);
  if (entry && (!entry.errorAt || at >= entry.errorAt)) {
    entry.errorAt = at;
    entry.errorStatus = status;
    entry.errorReason = text;
  }
}

/** One metered answer (or the provider's credit refusal) of a key that has a monthly credit. */
export interface SpendObservation {
  micros: number;
  /** The answer's usage could not be read. */
  unmetered?: boolean;
  /** A model priced with the fallback rate. */
  unpricedModel?: string | null;
  /** The provider refused for a used-up credit. */
  exhausted?: boolean;
  at?: Date;
}

/**
 * Add spend to a key's current credit cycle. Ignored for a key without a
 * credit. Cheap: one in-memory update; the write happens at the next flush.
 */
export function recordProviderKeySpend(db: Database, id: number, observed: SpendObservation): void {
  const at = observed.at ?? new Date();
  const owner = ownerRuntimeFor(db);
  if (!owner) {
    void legacySpend(db, id, observed, at);
    return;
  }
  const row = owner.state.snapshot().table('providerApiKeys').get(id);
  if (!row || row.creditCents === null || row.creditCents === undefined) return;
  const periodStart = billingPeriod(at, row.creditResetDay ?? 1).start;
  const adjustedAt = row.creditAdjustedAt ?? null;
  const entry = pending(owner, id);
  if (!entry) return;
  // A new cycle or a manual correction starts over; the old cycle's remainder no longer matters.
  if (!entry.spend || entry.spend.periodStart !== periodStart || entry.spend.adjustedAt !== adjustedAt) {
    entry.spend = { periodStart, adjustedAt, micros: 0, unmetered: 0, unpricedModel: null, exhaustedAt: null };
  }
  entry.spend.micros += Math.max(0, Math.ceil(observed.micros));
  if (observed.unmetered) entry.spend.unmetered += 1;
  if (observed.unpricedModel) entry.spend.unpricedModel = observed.unpricedModel.slice(0, 128);
  if (observed.exhausted && entry.spend.exhaustedAt === null) {
    entry.spend.exhaustedAt = at.toISOString();
    entry.spend.refusedAtMicros = entry.spend.micros;
  }
}

/** Owner-less databases (fixture tests): one atomic SQL update per observation. */
async function legacySpend(db: Database, id: number, observed: SpendObservation, at: Date): Promise<void> {
  try {
    const [row] = await db.select().from(providerApiKeys).where(eq(providerApiKeys.id, id));
    if (!row || row.creditCents === null) return;
    const periodStart = billingPeriod(at, row.creditResetDay ?? 1).start;
    const micros = Math.max(0, Math.ceil(observed.micros));
    const same = sql`${providerApiKeys.creditPeriodStart} = ${periodStart}`;
    await db
      .update(providerApiKeys)
      .set({
        creditSpentMicros: sql`CASE WHEN ${same} THEN ${providerApiKeys.creditSpentMicros} + ${micros} ELSE ${micros} END`,
        creditUnmetered: sql`CASE WHEN ${same} THEN ${providerApiKeys.creditUnmetered} + ${observed.unmetered ? 1 : 0} ELSE ${observed.unmetered ? 1 : 0} END`,
        ...(observed.unpricedModel ? { creditUnpricedModel: observed.unpricedModel.slice(0, 128) } : {}),
        ...(observed.exhausted
          ? {
              // MySQL assigns left to right: the snapshot must read the refusal state before it is set.
              creditRefusedSpentMicros: sql`CASE WHEN ${same} AND ${providerApiKeys.creditExhaustedAt} IS NOT NULL THEN ${providerApiKeys.creditRefusedSpentMicros} WHEN ${same} THEN ${providerApiKeys.creditSpentMicros} ELSE 0 END`,
              creditExhaustedAt: sql`CASE WHEN ${same} AND ${providerApiKeys.creditExhaustedAt} IS NOT NULL THEN ${providerApiKeys.creditExhaustedAt} ELSE ${at.toISOString()} END`,
            }
          : {}),
        creditPeriodStart: periodStart,
      })
      .where(eq(providerApiKeys.id, id));
  } catch {
    /* best-effort metering */
  }
}

async function legacyUpdate(db: Database, id: number, patch: Partial<typeof providerApiKeys.$inferInsert>): Promise<void> {
  try {
    await db.update(providerApiKeys).set(patch).where(eq(providerApiKeys.id, id));
  } catch {
    /* best-effort telemetry */
  }
}

export function pendingProviderKeyTelemetry(owner: OwnerRuntime, id: number): Readonly<PendingTelemetry> | undefined {
  return buffers.get(owner)?.get(id);
}

export async function flushProviderKeyTelemetry(owner: OwnerRuntime): Promise<void> {
  const buffer = buffers.get(owner);
  if (!buffer?.size) return;
  const batch = new Map(buffer);
  buffer.clear();
  owner.deadlines.cancel(DEADLINE);
  try {
    await withOwnerBackgroundScope(() =>
      mutateOwnerState(owner, {
        kind: 'provider_key.telemetry',
        principal: 'system:provider-key-telemetry',
        payload: {
          keys: [...batch].map(([id, row]) => ({
            id,
            used_at: row.usedAt ?? null,
            error_at: row.errorAt ?? null,
            error_status: row.errorStatus ?? null,
            error_reason: row.errorReason ?? null,
            ...(row.spend
              ? { spend: { period_start: row.spend.periodStart, micros: row.spend.micros, unmetered: row.spend.unmetered, exhausted: row.spend.exhaustedAt !== null } }
              : {}),
          })),
        },
        prepare(ctx) {
          for (const [id, row] of batch) {
            const current = ctx.snapshot.table('providerApiKeys').get(id);
            if (!current) continue;
            const patch: Partial<typeof providerApiKeys.$inferInsert> = {};
            if (row.usedAt && (!current.lastUsedAt || row.usedAt > current.lastUsedAt)) patch.lastUsedAt = row.usedAt;
            if (row.errorAt && (!current.lastErrorAt || row.errorAt >= current.lastErrorAt)) {
              patch.lastErrorAt = row.errorAt;
              patch.lastErrorStatus = row.errorStatus ?? null;
              patch.lastErrorReason = row.errorReason ?? null;
            }
            const spend = spendPatch(current, row.spend);
            Object.assign(patch, spend);
            if (Object.keys(patch).length) stageUpdate(ctx, 'providerApiKeys', id, patch);
            if (spend.creditExhaustedAt) auditRefusal(ctx, { ...current, ...patch });
          }
          return null;
        },
      }),
    );
  } catch (error) {
    // Keep observations when the command failed; newer ones win.
    for (const [id, row] of batch) {
      const newer = buffer.get(id) ?? {};
      buffer.set(id, {
        usedAt: newer.usedAt && (!row.usedAt || newer.usedAt > row.usedAt) ? newer.usedAt : row.usedAt,
        ...(newer.errorAt && (!row.errorAt || newer.errorAt >= row.errorAt)
          ? { errorAt: newer.errorAt, errorStatus: newer.errorStatus, errorReason: newer.errorReason }
          : { errorAt: row.errorAt, errorStatus: row.errorStatus, errorReason: row.errorReason }),
        ...((newer.spend ?? row.spend) ? { spend: mergeSpend(row.spend, newer.spend) } : {}),
      });
    }
    owner.deadlines.schedule(DEADLINE, Date.now() + FLUSH_MS, () => flushProviderKeyTelemetry(owner));
    throw error;
  }
}

/** The first provider refusal of a cycle, with the estimate it measures (`provider_key.credit_refused`). */
function auditRefusal(ctx: Parameters<typeof adminAudit>[0], row: Omit<ProviderApiKey, 'keyEnc'>): void {
  const view = creditView(row, null, new Date(row.creditExhaustedAt!));
  if (!view) return;
  adminAudit(ctx, 'provider_key.credit_refused', {
    key_id: row.id,
    provider: row.provider,
    period_start: view.periodStart,
    refused_at: row.creditExhaustedAt,
    credit_cents: view.amountCents,
    estimated_spent_micros: row.creditRefusedSpentMicros ?? null,
    fully_metered: view.fullyMetered,
    metered_from: view.meteredFrom,
    renewed_at: row.creditRenewedAt ?? null,
  });
}

/** The row patch that adds buffered spend to the stored cycle, or starts the new one. */
function spendPatch(current: Omit<ProviderApiKey, 'keyEnc'>, spend: PendingSpend | undefined): Partial<ProviderApiKey> {
  if (!spend || current.creditCents === null || current.creditCents === undefined) return {};
  // A manual correction after this spend began replaces it.
  if ((current.creditAdjustedAt ?? null) !== spend.adjustedAt) return {};
  const stored = current.creditPeriodStart;
  if (stored === spend.periodStart) {
    return {
      creditSpentMicros: current.creditSpentMicros + spend.micros,
      creditUnmetered: current.creditUnmetered + spend.unmetered,
      ...(spend.unpricedModel ? { creditUnpricedModel: spend.unpricedModel } : {}),
      ...(spend.exhaustedAt && !current.creditExhaustedAt
        ? { creditExhaustedAt: spend.exhaustedAt, creditRefusedSpentMicros: current.creditSpentMicros + (spend.refusedAtMicros ?? spend.micros) }
        : {}),
    };
  }
  // An older cycle's leftovers are moot once the stored cycle moved on.
  if (stored && stored > spend.periodStart) return {};
  return {
    creditPeriodStart: spend.periodStart,
    creditSpentMicros: spend.micros,
    creditUnmetered: spend.unmetered,
    creditUnpricedModel: spend.unpricedModel,
    creditExhaustedAt: spend.exhaustedAt,
    creditRefusedSpentMicros: spend.exhaustedAt ? (spend.refusedAtMicros ?? spend.micros) : null,
  };
}

/** A failed flush's spend back into the buffer: same cycle and correction add up, otherwise the newer wins. */
function mergeSpend(failed: PendingSpend | undefined, newer: PendingSpend | undefined): PendingSpend {
  if (!failed) return newer!;
  if (!newer) return failed;
  if (failed.periodStart !== newer.periodStart || failed.adjustedAt !== newer.adjustedAt) return newer;
  return {
    ...newer,
    micros: failed.micros + newer.micros,
    unmetered: failed.unmetered + newer.unmetered,
    unpricedModel: newer.unpricedModel ?? failed.unpricedModel,
    exhaustedAt: failed.exhaustedAt ?? newer.exhaustedAt,
    refusedAtMicros: failed.exhaustedAt ? (failed.refusedAtMicros ?? null) : newer.exhaustedAt ? failed.micros + (newer.refusedAtMicros ?? newer.micros) : null,
  };
}
