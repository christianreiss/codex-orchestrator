import type { OwnerMutationContext } from '../control-plane/state/runtime.js';
import { stageUpdate } from '../control-plane/state/rows.js';
import { nowIso } from '../util/timestamp.js';

/**
 * End the revocation chain of a host's agent grants (`insecure_agent_grants`).
 *
 * Called by every operator act that sets a host's window: an approval, a manual
 * enable, a domain allow, the bulk extend, a fleet window and re-registration.
 * After it, `host_insecure_revoke` on one of these grants records the revoke and
 * leaves the window alone, so an agent can never take back what an operator
 * granted after it. Revoked rows are marked too: the chain's base is its oldest
 * unsuperseded row, revoked or not.
 */
export function supersedeAgentGrants(ctx: OwnerMutationContext, hostId: number, at = nowIso()): void {
  for (const grant of [...ctx.draft.table('insecureAgentGrants').by('hostId', hostId)])
    if (!grant.supersededAt) stageUpdate(ctx, 'insecureAgentGrants', grant.id, { supersededAt: at, updatedAt: at });
}
