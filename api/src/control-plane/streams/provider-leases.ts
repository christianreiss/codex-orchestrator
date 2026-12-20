import { assertEmulationAdmission } from '../../services/quota-emulation.js';
import { eq, inArray } from 'drizzle-orm';
import {
  providerAccountSessions,
  providerAccounts,
  authPayloads,
  authEntries,
  grokAuthRefreshState,
  kimiAuthRefreshState,
} from '../../db/schema.js';
import type { OwnerRuntime } from '../state/runtime.js';
import { mutateOwnerState } from '../state/runtime.js';
import { ownerPresence } from '../presence.js';
import type { OwnerStateSnapshot } from '../state/store.js';
import { ConflictError, NotFoundError, ServiceUnavailableError } from '../../http/errors.js';
import { encodeLeaseModes, type AcquireOptions } from '../../services/account-policy.js';
import type { Engine } from '../../util/engine.js';
import type { Json } from '../commands.js';
import { isLiveLease, leaseExpired, PROVIDER_LEASE_TTL_MS } from './provider-lease-rules.js';
import { ownedAccount, pickLaunchAccount, projectPool } from './provider-pool.js';
import { isMythosModel, mythosUnavailable } from '../../services/model-entitlements.js';

export { isLiveLease, leaseExpired, PROVIDER_LEASE_TTL_MS };
export { ownedAccount, ownedAccountProof, ownedAccountUsable, ownedPoolPosition, ownedRefreshRow, ownedRefreshState } from './provider-pool.js';

/**
 * The binding generation of a scope without a live lease. A scope's rows are
 * deleted with its last lease, so nothing remembers the generation it had; a
 * wrapper does (its binding file) and ignores every answer below the number it
 * knows. Counting again from 1 therefore cut a re-reserved session off from
 * all later directives. Seconds since the epoch exceed any generation the
 * scope had before, since a scope cannot switch more than once a second, and
 * fit the unsigned 32-bit column until 2106.
 */
export function freshBindingGeneration(now: number = Date.now()): number {
  return Math.floor(now / 1000);
}

/** The pause of a lease as its provider stream carries it to the session (null: run). */
export function providerPause(lease: {
  pauseRound?: string | null;
  pauseDeadline?: string | null;
  pauseReadyAt?: string | null;
}): Json {
  if (!lease.pauseRound || !lease.pauseDeadline) return null;
  return { round: lease.pauseRound, deadline: lease.pauseDeadline, ready: !!lease.pauseReadyAt };
}

/** How long a connection-owned lease outlives its provider attachment. */
export const DETACHED_LEASE_GRACE_MS = 5 * 60_000;
/** When each attachment was first seen missing. In memory only: absence counts from this owner's boot. */
const detachedSince = new WeakMap<OwnerRuntime, Map<string, number>>();
/**
 * When the holder of a connection-owned lease last renewed it by heartbeat. A
 * wrapper that does so also takes back a lease it finds missing (heartbeat
 * 404, cxx 0.9.207 and later); an older one only redials its attachment and
 * would run on without a lease, its token uploads refused. In memory only.
 */
const renewedByHolder = new WeakMap<OwnerRuntime, Map<string, number>>();

export function noteProviderRenewal(owner: OwnerRuntime, id: string, at: number = Date.now()): void {
  const renewed = renewedByHolder.get(owner) ?? new Map<string, number>();
  renewedByHolder.set(owner, renewed);
  renewed.set(id, at);
}

/**
 * Removes leases nothing holds any more: connection-owned host leases of the
 * given engines that have had neither a provider attachment nor a heartbeat
 * for the grace period (the wrapper was killed or its host went down, so it
 * never released), and leases of any engine whose host was deleted.
 *
 * A lease is removed for absence only once its holder has shown that it can
 * take the lease back (`noteProviderRenewal`): a suspended laptop returns after
 * the grace period and must be able to recover. Internal leases (host 0: AI
 * assist, chat inference) have no attachment at all and end with their task.
 * Returns the removed ids.
 */
export async function reapAbandonedProviders(
  owner: OwnerRuntime,
  engines: ReadonlySet<string>,
  now: number = Date.now(),
): Promise<string[]> {
  owner.assertOwner();
  const presence = ownerPresence(owner);
  const seen = detachedSince.get(owner) ?? new Map<string, number>();
  detachedSince.set(owner, seen);
  const renewed = renewedByHolder.get(owner) ?? new Map<string, number>();
  renewedByHolder.set(owner, renewed);
  const state = owner.state.snapshot();
  const rows = state.table('providerAccountSessions').all();
  const ids = new Set(rows.map((r) => r.id));
  for (const id of seen.keys()) if (!ids.has(id)) seen.delete(id);
  for (const id of renewed.keys()) if (!ids.has(id)) renewed.delete(id);
  const due = new Set<string>();
  for (const row of rows) {
    if (row.hostId > 0 && !state.table('hosts').get(row.hostId)) {
      due.add(row.id);
      continue;
    }
    const renewal = renewed.get(row.id);
    if (
      row.hostId <= 0 ||
      row.ownershipMode !== 'connection' ||
      !engines.has(row.engine) ||
      renewal === undefined ||
      presence.hasProvider(row.id)
    ) {
      seen.delete(row.id);
      continue;
    }
    const since = seen.get(row.id) ?? now;
    seen.set(row.id, since);
    // A heartbeat is a sign of life too: the attachment can be down while HTTP still works.
    if (now - Math.max(since, renewal) >= DETACHED_LEASE_GRACE_MS) due.add(row.id);
  }
  if (!due.size) return [];
  const removed: string[] = [];
  await mutateOwnerState(owner, {
    kind: 'provider.sessions.reap',
    payload: { ids: [...due] },
    prepare({ snapshot: s, draft, write }) {
      removed.length = 0;
      // Presence is read again inside the mutation: an attachment that came
      // back meanwhile keeps its lease.
      for (const id of due) {
        const row = s.table('providerAccountSessions').get(id);
        if (!row) continue;
        const hostGone = row.hostId > 0 && !s.table('hosts').get(row.hostId);
        const alive = presence.hasProvider(id) || now - (renewed.get(id) ?? 0) < DETACHED_LEASE_GRACE_MS;
        if (!hostGone && alive) continue;
        draft.remove('providerAccountSessions', id);
        removed.push(id);
      }
      if (removed.length)
        write((tx) => tx.delete(providerAccountSessions).where(inArray(providerAccountSessions.id, [...removed])));
      return null;
    },
  });
  for (const id of removed) {
    seen.delete(id);
    renewed.delete(id);
  }
  return removed;
}

export function ownedProviderSession(owner: OwnerRuntime, hostId: number, engine: Engine, id: string) {
  owner.assertOwner();
  const row = owner.state.snapshot().table('providerAccountSessions').get(id);
  if (
    !row ||
    row.hostId !== hostId ||
    row.engine !== engine ||
    leaseExpired(row)
  )
    throw new NotFoundError('Account session not found');
  return row;
}
export async function acquireOwnedProvider(
  owner: OwnerRuntime,
  hostId: number,
  engine: Engine,
  scopeId: string,
  sessionId: string,
  threshold: number,
  preferred?: number,
  ownershipMode: 'timed' | 'connection' = 'connection',
  options: AcquireOptions = {},
) {
  const switchModes = encodeLeaseModes(options.switchModes, options.switchModesPending);
  return (await mutateOwnerState(owner, {
    kind: 'provider.session.acquire',
    payload: { hostId, engine, scopeId, sessionId, threshold, preferred: preferred ?? null, ownershipMode, prefer: options.prefer ?? null, switchModes, exclude: [...(options.exclude ?? [])], model: options.model ?? null },
    prepare({ snapshot: s, draft, write }) {
      const now = new Date().toISOString();
      const sessions = s
        .table('providerAccountSessions')
        .all()
        .filter((r) => isLiveLease(r, now));
      const prior = s.table('providerAccountSessions').get(sessionId);
      if (prior && (prior.hostId !== hostId || prior.engine !== engine || prior.scopeId !== scopeId))
        throw new ConflictError('Session ID already in use');
      const previous = sessions.find((r) => r.id === sessionId);
      const pinned =
        previous ?? sessions.find((r) => r.hostId === hostId && r.engine === engine && r.scopeId === scopeId);
      let account = pinned ? ownedAccount(s, pinned.accountId, engine) : undefined;
      if (account?.state === 'removed') throw new ConflictError('Account has been removed');
      // Set when no usable account of the pool is proven (runner down, idle
      // pool): the launch then falls back to the stored verdict, logged by
      // the caller outside this re-runnable prepare.
      let proofFallback = false;
      // This lease's own: the model its launch reported; a repeat without one keeps the stored model.
      const model = options.model ?? previous?.model ?? null;
      // A Mythos launch in a new scope goes only to an account that may serve
      // it (model-entitlements.ts); one that joins a live scope keeps the
      // scope's account (the caller asks the policy for a `model` move).
      const requireMythos = isMythosModel(model) && engine === 'claude';
      if (!account) {
        const pick = pickLaunchAccount(s, projectPool(s, engine), { threshold, preferred, prefer: options.prefer, exclude: options.exclude, requireMythos });
        proofFallback = pick.proofFallback;
        account = pick.account;
        if (!account && requireMythos) throw mythosUnavailable(preferred === undefined ? undefined : `account #${preferred} is not CVP-verified or cannot take a launch`);
      }
      if (!account)
        throw new ServiceUnavailableError('No verified provider account available', 'account_unavailable');
      assertEmulationAdmission(s, engine, account.id);
      // A previously timed grant is never silently upgraded by a connection.
      // A new acquire after expiration is an ordinary new durable grant.
      const mode = previous?.ownershipMode ?? ownershipMode;
      const expiresAt = previous?.expiresAt ?? new Date(Date.now() + PROVIDER_LEASE_TTL_MS).toISOString();
      // A lease joining a live scope inherits its binding generation and any
      // pending switch; a new scope starts at a generation above any it had.
      const scope = previous ?? pinned;
      const lease = {
        id: sessionId,
        hostId,
        engine,
        scopeId,
        accountId: account.id,
        ownershipMode: mode,
        expiresAt,
        createdAt: previous?.createdAt ?? now,
        bindingGeneration: scope?.bindingGeneration ?? freshBindingGeneration(),
        desiredAccountId: scope?.desiredAccountId ?? null,
        desiredReason: scope?.desiredReason ?? null,
        desiredAt: scope?.desiredAt ?? null,
        boundAt: scope?.boundAt ?? now,
        boundReason: scope?.boundReason ?? null,
        // That its hooks run is this lease's own proof and is never taken
        // from another row. A running pause round is the scope's: a lease
        // that joins is asked like the others and has not answered yet.
        pauseCapable: previous?.pauseCapable ?? 0,
        pauseRound: scope?.pauseRound ?? null,
        pauseDeadline: scope?.pauseDeadline ?? null,
        pauseState: previous?.pauseState ?? (scope?.pauseRound ? ('requested' as const) : null),
        pauseReportedAt: previous?.pauseReportedAt ?? null,
        pauseReadyAt: previous ? (previous.pauseReadyAt ?? null) : null,
        // What this launch can do on a switch is its own statement, never
        // the scope's; a repeated acquire states it again.
        switchModes,
        // Native adoption is this lease's own report (POST /auth/sessions/adopted);
        // the account before the scope's last switch is the scope's.
        adoptedGeneration: previous?.adoptedGeneration ?? null,
        adoptedAt: previous?.adoptedAt ?? null,
        previousAccountId: scope?.previousAccountId ?? null,
        // This lease's own: the model its launch reported (model-entitlements.ts).
        model,
      };
      draft.upsert('providerAccountSessions', lease);
      draft.upsert('providerAccounts', { ...account, lastSelectedAt: now });
      write(async (tx) => {
        await tx.insert(providerAccountSessions).values(lease).onDuplicateKeyUpdate({ set: lease });
        await tx
          .update(providerAccounts)
          .set({ lastSelectedAt: now })
          .where(eq(providerAccounts.id, account!.id));
      });
      return {
        account,
        session_id: sessionId,
        expires_at: expiresAt,
        ownership_mode: mode,
        // The launch joined a live scope (or repeated its own reservation): its account was not chosen now.
        joined: !!pinned,
        // The session repeated its own reservation (it held this lease already).
        repeated: !!previous,
        ...(proofFallback ? { proof_fallback: true } : {}),
      } as unknown as Json;
    },
  })) as unknown as {
    account: typeof providerAccounts.$inferSelect;
    session_id: string;
    expires_at: string;
    ownership_mode: string;
    /** The launch joined a live scope (or repeated its reservation): the account was not chosen now. */
    joined: boolean;
    /** The session repeated its own reservation: the lease existed before this acquire. */
    repeated: boolean;
    /** No usable account of the pool was proven; selection used the stored verdict. */
    proof_fallback?: boolean;
  };
}
export async function releaseOwnedProvider(owner: OwnerRuntime, hostId: number, engine: Engine, id: string) {
  const row = owner.state.snapshot().table('providerAccountSessions').get(id);
  if (!row || row.hostId !== hostId || row.engine !== engine) return;
  await mutateOwnerState(owner, {
    kind: 'provider.session.release',
    payload: { hostId, engine, id },
    prepare({ snapshot, draft, write }) {
      const current = snapshot.table('providerAccountSessions').get(id);
      if (!current || current.hostId !== hostId || current.engine !== engine) return null;
      draft.remove('providerAccountSessions', id);
      write((tx) => tx.delete(providerAccountSessions).where(eq(providerAccountSessions.id, id)));
      return null;
    },
  });
}
export async function drainOwnedProviders(owner: OwnerRuntime) {
  const needsWork = (s: OwnerStateSnapshot) =>
    s
      .table('providerAccountSessions')
      .all()
      .some((r) => leaseExpired(r)) ||
    s.accounts
      .all()
      .some(
        (a) => a.state === 'removing' && !s.table('providerAccountSessions').by('accountId', a.id).length,
      );
  owner.assertOwner();
  if (!needsWork(owner.state.snapshot())) return;
  await mutateOwnerState(owner, {
    kind: 'provider.sessions.drain',
    payload: {},
    prepare({ snapshot: s, draft, write }) {
      const expired = s
        .table('providerAccountSessions')
        .all()
        .filter((r) => leaseExpired(r));
      const ids = new Set(expired.map((r) => r.id));
      for (const row of expired) draft.remove('providerAccountSessions', row.id);
      if (expired.length)
        write((tx) =>
          tx.delete(providerAccountSessions).where(inArray(providerAccountSessions.id, [...ids])),
        );
      for (const a of s.accounts.all().filter(
        (a) =>
          a.state === 'removing' &&
          !s
            .table('providerAccountSessions')
            .by('accountId', a.id)
            .some((r) => !ids.has(r.id)),
      )) {
        const payloads = s.table('authPayloads').by('accountId', a.id);
        for (const p of payloads)
          draft.upsert('authPayloads', {
            ...p,
            body: null,
            verificationState: 'failed',
            verificationReason: 'account removed',
          });
        draft.upsert('providerAccounts', {
          ...a,
          state: 'removed',
          payloadId: null,
          updatedAt: new Date().toISOString(),
        });
        if (a.engine === 'grok') draft.remove('grokAuthRefreshState', a.id);
        if (a.engine === 'kimi') draft.remove('kimiAuthRefreshState', a.id);
        write(async (tx) => {
          if (payloads.length)
            await tx.delete(authEntries).where(
              inArray(
                authEntries.payloadId,
                payloads.map((p) => p.id),
              ),
            );
          await tx
            .update(authPayloads)
            .set({ body: null, verificationState: 'failed', verificationReason: 'account removed' })
            .where(eq(authPayloads.accountId, a.id));
          await tx
            .update(providerAccounts)
            .set({ state: 'removed', payloadId: null, updatedAt: new Date().toISOString() })
            .where(eq(providerAccounts.id, a.id));
          if (a.engine === 'kimi') await tx.delete(kimiAuthRefreshState).where(eq(kimiAuthRefreshState.accountId, a.id));
          if (a.engine === 'grok')
            await tx.delete(grokAuthRefreshState).where(eq(grokAuthRefreshState.accountId, a.id));
        });
      }
      return null;
    },
  });
}
