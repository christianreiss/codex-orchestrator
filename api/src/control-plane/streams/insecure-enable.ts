import type { OwnerStateSnapshot } from '../state/store.js';
import { ownedBridge } from '../state/messaging.js';
import { ForbiddenError } from '../../http/errors.js';
import { parseSecretScope } from '../../services/secret-scope.js';

interface BridgeProof {
  sessionId: string;
  bridgeToken: string;
  bindingGeneration: number;
  hostId: number;
  addressId: string;
}

/** The caller's bridge as it is when the serialized command runs: same session, binding and address. */
function currentBridge(snapshot: OwnerStateSnapshot, proof: BridgeProof) {
  const current = ownedBridge(snapshot, proof.sessionId, proof.bridgeToken, {
    generation: proof.bindingGeneration,
  });
  if (current.host.id !== proof.hostId || current.session.agentBusAddressId !== proof.addressId)
    throw new ForbiddenError('An active secure host is required', 'secure_host_required');
  return current;
}

/**
 * Recheck the exact bridge authority when its serialized command executes.
 *
 * Granting another host access is an operator-grade act, so the caller must be
 * an active secure host without a secret scope: a scoped host is one that reads
 * untrusted input (S-06) and may not open other hosts. Server-internal hosts are
 * managed by the stack and are never a target.
 */
export function authorizeAgentInsecureEnable(
  snapshot: OwnerStateSnapshot,
  proof: BridgeProof & { targetHostId: number },
): void {
  const current = currentBridge(snapshot, proof);
  if (current.host.secure !== 1 || current.host.status !== 'active')
    throw new ForbiddenError('An active secure host is required', 'secure_host_required');
  if (parseSecretScope(current.host.secretScope) !== null)
    throw new ForbiddenError('A host with a secret scope cannot grant access to other hosts', 'insecure_grant_outside_scope');
  const target = snapshot.hosts.get(proof.targetHostId);
  if (!target || target.status !== 'active' || target.internalRole) throw new ForbiddenError('Target host is inactive');
}

/**
 * Revoking only ever narrows access, so it needs the caller's current bridge and
 * nothing more; the service checks the grant is the caller's own.
 */
export function authorizeAgentInsecureRevoke(snapshot: OwnerStateSnapshot, proof: BridgeProof): void {
  currentBridge(snapshot, proof);
}
