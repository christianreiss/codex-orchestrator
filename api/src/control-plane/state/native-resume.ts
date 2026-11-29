import { ownerPresence } from '../presence.js';
import type { OwnerRuntime } from './runtime.js';
import type { OwnerStateSnapshot } from './store.js';
import type { ScopeSession } from './coordination.js';

/**
 * Explicit continuation by the same agent of work held under the binding
 * `(previousSessionId, previousGeneration)`, once that binding is detached.
 * Returns the caller's current native attachment, which becomes the new owner proof.
 *
 * The same agent means one of:
 * - the same managed launch (session id) at a newer binding generation: a client
 *   restart or rebind of one lifecycle, authenticated by the same bridge credential;
 * - another lifecycle of the same agent address and the same native transcript on
 *   the same host, OS user, engine and host credential, whose predecessor is no
 *   longer attached. The predecessor need not have reported completion: a crashed
 *   lifecycle is never finalized, and its exclusion would otherwise outlive it.
 *
 * The caller must hold its address binding. A matching agent address alone is not
 * enough (a fresh conversation reuses it), nor is a still-attached holder binding:
 * the live original owner keeps its work.
 */
export function resumedNativeAttachment(
  owner: OwnerRuntime,
  snapshot: OwnerStateSnapshot,
  previousSessionId: string,
  previousGeneration: number,
  current: ScopeSession,
) {
  const previous = snapshot.sessions.get(previousSessionId);
  const presence = ownerPresence(owner);
  // Any stream of a binding (session or receiver topic) proves it is still attached.
  const attached = (id: string, generation: number) => presence.session(id, generation).length > 0;
  if (!previous || current.endedAt || attached(previous.id, previousGeneration)) return undefined;
  if (previous.id === current.id) {
    if (current.bindingGeneration <= previousGeneration) return undefined;
  } else if (
    !previous.upstreamSessionId ||
    previous.upstreamSessionId !== current.upstreamSessionId ||
    !previous.agentBusAddressId ||
    previous.agentBusAddressId !== current.agentBusAddressId ||
    previous.hostId !== current.hostId ||
    previous.engine !== current.engine ||
    previous.username !== current.username ||
    previous.hostAuthFingerprint !== current.hostAuthFingerprint ||
    (!previous.endedAt && attached(previous.id, previous.bindingGeneration))
  )
    return undefined;
  if (current.agentBusAddressId) {
    const address = snapshot.addresses.get(current.agentBusAddressId);
    if (
      !address ||
      address.enabled !== 1 ||
      address.archivedAt ||
      address.currentSessionId !== current.id ||
      address.bindingGeneration !== current.bindingGeneration ||
      (previous.id !== current.id && address.lastUpstreamSessionId !== current.upstreamSessionId)
    )
      return undefined;
  } else if (previous.id !== current.id) return undefined;
  return presence
    .session(current.id, current.bindingGeneration, 'session')
    .find((attachment) => attachment.scope.native_instance_id);
}
