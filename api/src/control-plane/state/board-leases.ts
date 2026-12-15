/**
 * Lifetime of board leases (design D5): the presence tracker and the expiry
 * deadlines.
 *
 * An agent lease bound to a native instance stays live while that instance is
 * attached, with no heartbeat traffic. When the instance detaches, the tracker
 * stamps `disconnected_at` and extends `expires_at` to at least now plus the
 * board's grace; a reattach before the deadline clears `disconnected_at`. A
 * restart is a detach of everyone: the first reconcile stamps every bound lease
 * and the holders' reconnects clear them again.
 *
 * Every lease that is not held up by an attached instance has an owner deadline
 * at its `expires_at`. The deadline's command checks the lease again and ends it
 * as expired only if it is still not live, so a renewal or a reattach that won
 * the race wins. Reads never expire anything.
 *
 * It replaces the 1.0 board's ownership tracker once the board service serves
 * transports; until then nothing starts it.
 */
import type { OwnerRuntime } from './runtime.js';
import { mutateOwnerState } from './runtime.js';
import { ownerPresence } from '../presence.js';
import { stageUpdate } from './rows.js';
import { boardCommand } from '../../services/board/model.js';
import { SYSTEM_ACTOR } from '../../services/board/principal.js';
import { expireLeaseIfLapsed, leaseAttached, leaseBound, leasePolicy } from '../../services/board/leases.js';
import type { StateRow } from './catalog.js';

type Lease = Readonly<StateRow<'boardLeases'>>;

const deadlineKey = (id: string) => `board-lease:${id}`;

/** A lease that only an attached instance keeps alive needs no deadline. */
const heldByConnection = (lease: Lease) => leaseBound(lease) && !lease.disconnectedAt;

export function trackBoardLeases(owner: OwnerRuntime, options: { now?: () => number } = {}): () => void {
  const now = options.now ?? Date.now;
  const presence = ownerPresence(owner);
  let pending = false,
    closed = false;

  const schedule = (lease: Lease | undefined, id: string) => {
    if (closed) return;
    if (!lease || lease.releasedAt || heldByConnection(lease)) {
      owner.deadlines.cancel(deadlineKey(id));
      return;
    }
    owner.deadlines.schedule(deadlineKey(id), Date.parse(lease.expiresAt), () =>
      mutateOwnerState(owner, {
        kind: 'board.lease.expire',
        payload: { lease: id },
        prepare: (ctx) => {
          expireLeaseIfLapsed(boardCommand(ctx, owner, SYSTEM_ACTOR, now()), id);
          return null;
        },
      }).then(() => undefined),
    );
  };

  /** Bound leases whose attachment changed state since it was last stamped. */
  const drift = (lease: Lease) => leaseBound(lease) && leaseAttached(owner, lease) === Boolean(lease.disconnectedAt);

  const reconcile = () => {
    if (pending || closed) return;
    pending = true;
    queueMicrotask(() => {
      pending = false;
      if (closed) return;
      const changed = owner.state.snapshot().table('boardLeases').all().filter(drift);
      if (!changed.length) return;
      void mutateOwnerState(owner, {
        kind: 'board.lease.presence',
        payload: { leases: changed.map((lease) => lease.id) },
        prepare: (ctx) => {
          const at = now();
          for (const candidate of changed) {
            const lease = ctx.draft.get('boardLeases', candidate.id);
            if (!lease || lease.releasedAt || !drift(lease)) continue;
            if (leaseAttached(owner, lease)) {
              stageUpdate(ctx, 'boardLeases', lease.id, { disconnectedAt: null });
              continue;
            }
            const board = ctx.draft.get('boardBoards', lease.boardId);
            const grace = leasePolicy(board ?? { leaseTtlSeconds: null, disconnectGraceSeconds: null }).grace;
            stageUpdate(ctx, 'boardLeases', lease.id, {
              disconnectedAt: new Date(at).toISOString(),
              expiresAt: new Date(Math.max(Date.parse(lease.expiresAt), at + grace * 1000)).toISOString(),
            });
          }
          return null;
        },
      }).catch(() => {
        /* The executor owns command failures; the next presence change retries. */
      });
    });
  };

  const unsubscribePresence = presence.subscribe(reconcile);
  const unsubscribeState = owner.state.subscribe((_snapshot, _persistence, changes) => {
    let touched = false;
    changes.forEach('boardLeases', (_before, after, key) => {
      touched = true;
      const id = after?.id ?? (JSON.parse(key) as [string])[0];
      schedule(after, id);
    });
    if (touched) reconcile();
  });
  for (const lease of owner.state.snapshot().table('boardLeases').all()) schedule(lease, lease.id);
  reconcile();
  return () => {
    closed = true;
    unsubscribePresence();
    unsubscribeState();
    for (const lease of owner.state.snapshot().table('boardLeases').all()) owner.deadlines.cancel(deadlineKey(lease.id));
  };
}
