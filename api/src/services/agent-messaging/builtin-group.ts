import type { AgentBusAddress, AgentSession } from '../../db/schema.js';
import { ownerPresence } from '../../control-plane/presence.js';
import type { OwnerRuntime } from '../../control-plane/state/runtime.js';
import type { OwnerStateSnapshot } from '../../control-plane/state/store.js';

/** Whether a session has a live connection for its current binding: the one "online" predicate of rooms and `group:all`. */
export function sessionAttached(owner: OwnerRuntime, session: Pick<AgentSession, 'id' | 'endedAt' | 'bindingGeneration'> | undefined, address: Pick<AgentBusAddress, 'bindingGeneration'>): boolean {
  return (
    !!session &&
    !session.endedAt &&
    session.bindingGeneration === address.bindingGeneration &&
    ownerPresence(owner).hasSession(session.id, session.bindingGeneration)
  );
}

/** The implicit members of `group:all`: every enabled, unarchived agent address of a known host (the Server address is not an agent). */
export function builtinGroupAddresses(snapshot: OwnerStateSnapshot): AgentBusAddress[] {
  return snapshot
    .table('agentBusAddresses')
    .all()
    .filter((a) => a.engine !== 'server' && !a.archivedAt && a.enabled === 1 && snapshot.hosts.has(a.hostId));
}

/** The current session of an address when it is online now, else null. */
export function onlineSession(owner: OwnerRuntime, snapshot: OwnerStateSnapshot, address: AgentBusAddress): AgentSession | null {
  const session = address.currentSessionId ? snapshot.sessions.get(address.currentSessionId) : undefined;
  return session && sessionAttached(owner, session, address) ? session : null;
}
