import { HOST_CHECKPOINTS_SINCE, OPEN_HOST_TRANSPORT, needsHostTransportGuard, hostCheckpointInterval, hostPruneDeadlines, hostPruneGrace } from './host-pruning.js';
import { persistAuditLog } from './audit-log.js';
import { hostActivity, observeHostActivity } from '../control-plane/state/host-activity.js';
import { projectHostDeletion } from '../control-plane/state/deletion.js';
import { suspendOwnedMessaging } from '../control-plane/state/suspension.js';
import { mutateOwnerState, ownerRuntimeFor, type OwnerRuntime } from '../control-plane/state/runtime.js';
import { requestHost } from '../control-plane/state/admission.js';
import { hashApiKey } from '../util/api-key-helpers.js';
import { eq } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import {
  hosts,
  hostAuthDigests,
  hostAuthStates,
  hostUsers,
  installTokens,
  type Host,
} from '../db/schema.js';
import { UnauthorizedError } from '../http/errors.js';
import { isoOffsetSeconds } from '../util/timestamp.js';
import { wsPublisher } from '../ws/publisher.js';
import { SettingsService } from './settings.js';

export const TEMPORARY_HOST_IDLE_SECONDS = 7200;

function contactCheckpointDue(host: Omit<Host, 'apiKey' | 'apiKeyEnc'>, now: Date): boolean {
  const age = now.getTime() - Date.parse(host.lastContactAt ?? '');
  if (age < 0) return false;
  if (!host.expiresAt && host.transportPruneGuard) {
    // The first HTTP contact after close/recovery switches back to coarse HTTP
    // checkpointing. Future-dated evidence cannot be shortened by an older request.
    if (host.transportPruneGuard === OPEN_HOST_TRANSPORT) return false;
    const bound = Date.parse(host.transportPruneGuard);
    if (Number.isFinite(bound)) return bound <= now.getTime();
  }
  if (host.expiresAt)
    return Date.parse(host.expiresAt) !== Date.parse(isoOffsetSeconds(TEMPORARY_HOST_IDLE_SECONDS, now));
  return !Number.isFinite(age) || age >= hostCheckpointInterval(host);
}

function validateContact(current: Host | undefined, authenticated: Host, now: Date): asserts current is Host {
  if (!current) throw new UnauthorizedError('Invalid API key', 'invalid_api_key');
  if (current.status && current.status !== 'active')
    throw new UnauthorizedError(`Host ${current.status}`, `host_${current.status}`);
  if (current.apiKeyHash !== authenticated.apiKeyHash || current.apiKey !== authenticated.apiKey) {
    throw new UnauthorizedError('Host key changed', 'invalid_api_key');
  }
  assertHostNotExpired(current, now);
}

export function assertHostNotExpired(host: Host, now = new Date()): void {
  if (host.expiresAt && Date.parse(host.expiresAt) <= now.getTime()) {
    throw new UnauthorizedError('Temporary host expired', 'host_expired');
  }
}

function pruneReason(
  host: Omit<Host, 'apiKey' | 'apiKeyEnc'>, days: number, now: Date,
  lastAt: number | null = null, grace = 0, since: string | null = null,
): string | null {
  for (const [reason, at] of Object.entries(hostPruneDeadlines(host, days, lastAt, grace, since)))
    if (at <= now.getTime()) return reason;
  return null;
}

/** The one rule the prune run and its preview share: why this host goes now under `days`, if it does. */
function dueForPrune(owner: OwnerRuntime, host: Omit<Host, 'apiKey' | 'apiKeyEnc'>, days: number, now: Date): string | null {
  const activity = hostActivity(owner, host.id);
  const reason = pruneReason(host, days, now, activity.lastAt, hostPruneGrace(owner),
    owner.state.snapshot().setting(HOST_CHECKPOINTS_SINCE));
  return !reason || (reason !== 'expired' && activity.connected) ? null : reason;
}

/**
 * Hosts a different inactivity window would remove at once that the saved one keeps (D-5).
 * Reads only; pruning runs on its own deadlines and whenever the host list is read.
 */
export async function previewInactivityWindow(
  db: Database,
  days: number,
  settings = new SettingsService(db),
  now = new Date(),
): Promise<{ inactivity_window_days: number; current_days: number; would_remove: number; hosts: Array<{ id: number; fqdn: string; last_contact_at: string | null }> }> {
  const current = Math.max(0, Math.min(60, await settings.getInt('inactivity_window_days', 30)));
  const owner = ownerRuntimeFor(db);
  owner.assertOwner();
  const removed = owner.state.snapshot().hosts.all()
    .filter((host) => dueForPrune(owner, host, days, now) && !dueForPrune(owner, host, current, now))
    .sort((a, b) => a.fqdn.localeCompare(b.fqdn));
  return {
    inactivity_window_days: days,
    current_days: current,
    would_remove: removed.length,
    hosts: removed.slice(0, 20).map((host) => ({ id: host.id, fqdn: host.fqdn, last_contact_at: host.lastContactAt ?? null })),
  };
}

/** Recheck inside each `host.prune` owner command so a successful concurrent contact wins. */
export async function pruneHosts(
  db: Database,
  settings = new SettingsService(db),
  now = new Date(),
): Promise<number> {
  const days = Math.max(0, Math.min(60, await settings.getInt('inactivity_window_days', 30)));
  const owner = ownerRuntimeFor(db);
  owner.assertOwner();
  let removed = 0;
  for (const candidate of owner.state.snapshot().hosts.all()) {
    if (!dueForPrune(owner, candidate, days, now)) continue;
    const result = await mutateOwnerState(owner, {
      kind: 'host.prune',
      payload: { hostId: candidate.id, at: now.toISOString() },
      prepare(ctx) {
        const host = ctx.draft.table('hosts').get(candidate.id);
        if (!host) return null;
        const currentDays = Math.max(
          0,
          Math.min(60, Number(ctx.snapshot.setting('inactivity_window_days') ?? 30)),
        );
        const activity = hostActivity(owner, host.id);
        const reason = pruneReason(host, Number.isFinite(currentDays) ? currentDays : 30, now,
          activity.lastAt, hostPruneGrace(owner), ctx.snapshot.setting(HOST_CHECKPOINTS_SINCE));
        if (!reason || (reason !== 'expired' && activity.connected)) return null;
        suspendOwnedMessaging(ctx, host.id, 'host_inactive', undefined, now.toISOString());
        for (const table of ['installTokens', 'hostAuthDigests', 'hostAuthStates', 'hostUsers'] as const) {
          for (const row of ctx.draft.table(table).by('hostId', host.id)) ctx.draft.removeRow(table, row);
        }
        ctx.write(async (tx) => tx.delete(installTokens).where(eq(installTokens.hostId, host.id)));
        ctx.write(async (tx) => tx.delete(hostAuthDigests).where(eq(hostAuthDigests.hostId, host.id)));
        ctx.write(async (tx) => tx.delete(hostAuthStates).where(eq(hostAuthStates.hostId, host.id)));
        ctx.write(async (tx) => tx.delete(hostUsers).where(eq(hostUsers.hostId, host.id)));
        ctx.write(async (tx) =>
          persistAuditLog(tx, {
            hostId: null,
            action: 'host.pruned',
            details: JSON.stringify({ host_id: host.id, fqdn: host.fqdn, reason }),
            createdAt: now.toISOString(),
          }),
        );
        projectHostDeletion(ctx.draft, host.id);
        ctx.draft.remove('hosts', host.id);
        ctx.write(async (tx) => tx.delete(hosts).where(eq(hosts.id, host.id)));
        return reason;
      },
    });
    if (typeof result === 'string') {
      removed++;
      wsPublisher.publish('host.pruned', { id: candidate.id, fqdn: candidate.fqdn, reason: result });
    }
  }
  return removed;
}

/** A valid authenticated contact; it cannot resurrect an expired/deleted host. */
export async function recordHostContact(
  db: Database,
  host: Host,
  now = new Date(),
): Promise<Host> {
  // The write queue can outlive a temporary credential. The stored extension is
  // based on ingress time, but revalidation under the fence includes elapsed time.
  const started = Date.now();
  const validateNow = () => new Date(now.getTime() + Math.max(0, Date.now() - started));
  const owner = ownerRuntimeFor(db);
  owner.assertOwner();
  // An MCP session token authenticates the host without presenting its API
  // key, so `host.apiKey` is empty: there is no key to hash. Rotation is still
  // caught below by comparing the row's apiKeyHash with the authenticated one.
  const keyless = host.apiKey === '';
  const readCurrent = () => {
    const row = owner.state.snapshot().hosts.get(host.id);
    if (!row || (!keyless && row.credentialLookupHash !== hashApiKey(host.apiKey)))
      throw new UnauthorizedError('Host key changed', 'invalid_api_key');
    const current = requestHost(row, host.apiKey);
    validateContact(current, host, validateNow());
    return current;
  };
  const current = readCurrent();
  const lastAt = observeHostActivity(owner, host.id, now.getTime());
  const observed = (row: Host) => ({ ...row, lastContactAt: new Date(Math.max(lastAt, Date.parse(row.lastContactAt ?? '') || 0)).toISOString() });
  if (!contactCheckpointDue(current, now)) return observed(current);
  await mutateOwnerState(owner, {
    kind: 'host.contact.checkpoint',
    principal: `host:${host.id}`,
    payload: { hostId: host.id, at: now.toISOString() },
    prepare(ctx) {
      const row = ctx.draft.table('hosts').get(host.id);
      if (!row || (!keyless && row.credentialLookupHash !== hashApiKey(host.apiKey)))
        throw new UnauthorizedError('Host key changed', 'invalid_api_key');
      const current = requestHost(row, host.apiKey);
      validateContact(current, host, validateNow());
      if (!contactCheckpointDue(current, now)) return null;
      const patch = {
        updatedAt: now.toISOString(),
        lastContactAt: now.toISOString(),
        ...(!current.expiresAt && current.transportPruneGuard ? { transportPruneGuard: null } : {}),
        ...(current.expiresAt ? { expiresAt: isoOffsetSeconds(TEMPORARY_HOST_IDLE_SECONDS, now) } : {}),
      };
      ctx.draft.upsert('hosts', { ...row, ...patch });
      ctx.write(async (tx) => tx.update(hosts).set(patch).where(eq(hosts.id, host.id)));
      return null;
    },
  });
  return observed(readCurrent());
}

/** Persist the first open / last close only. Re-evaluate the combined transport state under the writer fence. */
export async function reconcileHostTransport(owner: OwnerRuntime, hostId: number): Promise<void> {
  const change = (host: Omit<Host, 'apiKey' | 'apiKeyEnc'> | undefined) => {
    if (!host) return null;
    const activity = hostActivity(owner, hostId);
    const open = activity.connected && needsHostTransportGuard(host);
    if (open === (host.transportPruneGuard === OPEN_HOST_TRANSPORT)) return null;
    const last = Math.max(Date.parse(host.lastContactAt ?? '') || 0, activity.observedAt ?? 0);
    // An administrative status/expiry change can invalidate a connected transport.
    // The remaining recovery bound is operational, never an authenticated contact.
    const realEdge = needsHostTransportGuard(host) && (open || (!activity.connected && activity.observedAt !== null));
    return {
      transportPruneGuard: open ? OPEN_HOST_TRANSPORT : host.expiresAt ? null :
        new Date(realEdge && last ? last : Date.now()).toISOString(),
      ...(realEdge && last ? { lastContactAt: new Date(last).toISOString() } : {}),
    };
  };
  // Always join the same write queue as a previous close, including when the published
  // snapshot still shows 'open'. A replacement connection must not ACK before that close.
  await mutateOwnerState(owner, {
    kind: 'host.transport.checkpoint', principal: `host:${hostId}`, payload: { hostId },
    prepare(ctx) {
      const row = ctx.snapshot.hosts.get(hostId);
      const patch = change(row);
      if (!row || !patch) return null;
      ctx.draft.upsert('hosts', { ...row, ...patch });
      ctx.write(async (tx) => tx.update(hosts).set(patch).where(eq(hosts.id, hostId)));
      return null;
    },
  });
}

