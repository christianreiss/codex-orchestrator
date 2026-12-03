import { HOST_CHECKPOINTS_SINCE, OPEN_HOST_TRANSPORT, needsHostTransportGuard, hostCheckpointInterval, hostPruneDeadlines, hostPruneGrace } from './host-pruning.js';
import { persistAuditLog } from './audit-log.js';
import { hostActivity, observeHostActivity } from '../control-plane/state/host-activity.js';
import { projectHostDeletion } from '../control-plane/state/deletion.js';
import { suspendOwnedMessaging } from '../control-plane/state/suspension.js';
import { mutateOwnerState, ownerRuntimeFor, type OwnerRuntime } from '../control-plane/state/runtime.js';
import { requestHost } from '../control-plane/state/admission.js';
import { hashApiKey } from '../util/api-key-helpers.js';
import { and, eq, gt, inArray } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import {
  hosts,
  hostAuthDigests,
  hostAuthStates,
  hostUsers,
  installTokens,
  logs,
  type Host,
} from '../db/schema.js';
import { UnauthorizedError } from '../http/errors.js';
import { isoOffsetSeconds } from '../util/timestamp.js';
import { wsPublisher } from '../ws/publisher.js';
import { SettingsService } from './settings.js';
import { suspendAgentMessagingRuntimeLocked } from './agent-messaging.js';
import { CONTACT_CHECKPOINT_MS } from './host-contact.js';

export const TEMPORARY_HOST_IDLE_SECONDS = 7200;

function contactCheckpointDue(host: Omit<Host, 'apiKey' | 'apiKeyEnc'>, now: Date, owned = false): boolean {
  const age = now.getTime() - Date.parse(host.lastContactAt ?? '');
  if (age < 0) return false;
  if (owned && !host.expiresAt && host.transportPruneGuard) {
    // The first HTTP contact after close/recovery switches back to coarse HTTP
    // checkpointing. Future-dated evidence cannot be shortened by an older request.
    if (host.transportPruneGuard === OPEN_HOST_TRANSPORT) return false;
    const bound = Date.parse(host.transportPruneGuard);
    if (Number.isFinite(bound)) return bound <= now.getTime();
  }
  if (host.expiresAt)
    return Date.parse(host.expiresAt) !== Date.parse(isoOffsetSeconds(TEMPORARY_HOST_IDLE_SECONDS, now));
  return !Number.isFinite(age) || age >= (owned ? hostCheckpointInterval(host) : CONTACT_CHECKPOINT_MS);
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

/** Recheck under the host lock so a successful concurrent contact wins. */
export async function pruneHosts(
  db: Database,
  settings = new SettingsService(db),
  now = new Date(),
): Promise<number> {
  const days = Math.max(0, Math.min(60, await settings.getInt('inactivity_window_days', 30)));
  const owner = ownerRuntimeFor(db);
  if (owner) {
    owner.assertOwner();
    let removed = 0;
    for (const candidate of owner.state.snapshot().hosts.all()) {
      const activity = hostActivity(owner, candidate.id);
      const candidateReason = pruneReason(candidate, days, now, activity.lastAt, hostPruneGrace(owner),
        owner.state.snapshot().setting(HOST_CHECKPOINTS_SINCE));
      if (!candidateReason || (candidateReason !== 'expired' && activity.connected)) continue;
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
  const rows = await db.select().from(hosts);
  let removed = 0;
  for (const candidate of rows) {
    if (!pruneReason(candidate, days, now)) continue;
    const reason = await db.transaction(async (tx) => {
      const [host] = await tx.select().from(hosts).where(eq(hosts.id, candidate.id)).limit(1).for('update');
      if (!host) return null;
      const reason = pruneReason(host, days, now);
      if (!reason) return null;
      // An explicit key rotation starts a new provisioning attempt. Other admin
      // edits cannot reset inactivity, and an absolute host expiry still wins.
      if (reason !== 'expired') {
        const [registration] = await tx
          .select({ id: logs.id })
          .from(logs)
          .where(
            and(
              eq(logs.hostId, host.id),
              inArray(logs.action, ['host.created', 'host.rotated']),
              gt(logs.createdAt, isoOffsetSeconds(-1800, now)),
            ),
          )
          .limit(1);
        if (registration) return null;
      }
      await suspendAgentMessagingRuntimeLocked(tx, host.id, 'host_inactive');
      await tx.delete(installTokens).where(eq(installTokens.hostId, host.id));
      await tx.delete(hostAuthDigests).where(eq(hostAuthDigests.hostId, host.id));
      await tx.delete(hostAuthStates).where(eq(hostAuthStates.hostId, host.id));
      await tx.delete(hostUsers).where(eq(hostUsers.hostId, host.id));
      await persistAuditLog(tx, {
        hostId: null,
        action: 'host.pruned',
        details: JSON.stringify({ host_id: host.id, fqdn: host.fqdn, reason }),
        createdAt: isoOffsetSeconds(0, now),
      });
      await tx.delete(hosts).where(eq(hosts.id, host.id));
      return reason;
    });
    if (!reason) continue;
    wsPublisher.publish('host.pruned', { id: candidate.id, fqdn: candidate.fqdn, reason });
    removed += 1;
  }
  return removed;
}

/** A valid authenticated contact; it cannot resurrect an expired/deleted host. */
export async function recordHostContact(
  db: Database,
  host: Host,
  now = new Date(),
  freshlyAuthenticated = false,
): Promise<Host> {
  // The write queue can outlive a temporary credential. The stored extension is
  // based on ingress time, but revalidation under the fence includes elapsed time.
  const started = Date.now();
  const validateNow = () => new Date(now.getTime() + Math.max(0, Date.now() - started));
  const owner = ownerRuntimeFor(db);
  if (owner) {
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
    if (!contactCheckpointDue(current, now, true)) return observed(current);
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
        if (!contactCheckpointDue(current, now, true)) return null;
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
  // Legacy fixture path validates its database directly.
  // Only a checkpoint that actually writes needs the contact/prune row lock.
  if (!host.expiresAt) {
    // Authentication already read this row during the same request. Reuse it
    // only for optional bookkeeping; every write still revalidates under lock.
    const current = freshlyAuthenticated
      ? host
      : (await db.select().from(hosts).where(eq(hosts.id, host.id)).limit(1))[0];
    validateContact(current, host, validateNow());
    if (!contactCheckpointDue(current, now)) return { ...current };
  }
  return db.transaction(async (tx) => {
    const [current] = await tx.select().from(hosts).where(eq(hosts.id, host.id)).limit(1).for('update');
    validateContact(current, host, validateNow());
    if (!contactCheckpointDue(current, now)) return { ...current };
    const patch = {
      updatedAt: isoOffsetSeconds(0, now),
      lastContactAt: isoOffsetSeconds(0, now),
      ...(current.expiresAt ? { expiresAt: isoOffsetSeconds(TEMPORARY_HOST_IDLE_SECONDS, now) } : {}),
    };
    await tx.update(hosts).set(patch).where(eq(hosts.id, host.id));
    return { ...current, ...patch };
  });
}

/** Persist the first open / last close only. Re-evaluate the combined transport state under the writer fence. */
export async function reconcileHostTransport(owner: OwnerRuntime, hostId: number): Promise<void> {
  const change = (host: Omit<Host, 'apiKey' | 'apiKeyEnc'> | undefined) => {
    if (!host) return null;
    const activity = hostActivity(owner, hostId);
    const open = activity.transportConnected && needsHostTransportGuard(host);
    if (open === (host.transportPruneGuard === OPEN_HOST_TRANSPORT)) return null;
    const last = Math.max(Date.parse(host.lastContactAt ?? '') || 0, activity.observedAt ?? 0);
    // An administrative status/expiry change can invalidate a connected transport.
    // The remaining recovery bound is operational, never an authenticated contact.
    const realEdge = needsHostTransportGuard(host) && (open || (!activity.transportConnected && activity.observedAt !== null));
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

/** Legacy drain liveness is time-limited and has no durable open/close transition. */
export async function checkpointConnectedHost(db: Database, hostId: number, now = new Date()): Promise<void> {
  const owner = ownerRuntimeFor(db);
  if (!owner) return;
  await mutateOwnerState(owner, {
    kind: 'host.contact.checkpoint', principal: `host:${hostId}`, payload: { hostId, at: now.toISOString() },
    prepare(ctx) {
      const row = ctx.snapshot.hosts.get(hostId);
      if (!row || row.status !== 'active' || row.expiresAt) return null;
      const activity = hostActivity(owner, hostId);
      if (!activity.connected || activity.transportConnected || activity.observedAt === null) return null;
      const observedAt = new Date(Math.min(now.getTime(), activity.observedAt));
      if (!contactCheckpointDue(row, observedAt, true)) return null;
      const patch = { updatedAt: observedAt.toISOString(), lastContactAt: observedAt.toISOString(), transportPruneGuard: null };
      ctx.draft.upsert('hosts', { ...row, ...patch });
      ctx.write(async (tx) => tx.update(hosts).set(patch).where(eq(hosts.id, hostId)));
      return null;
    },
  });
}
