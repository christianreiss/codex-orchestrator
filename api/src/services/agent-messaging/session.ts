import { discoverOwnedAddresses } from './owned-discovery.js';
import { ownerRuntimeFor, mutateOwnerState } from '../../control-plane/state/runtime.js';
import { ownedBridge } from '../../control-plane/state/messaging.js';
import { stageSessionFinish } from '../../control-plane/state/session-lifecycle.js';
import { registerOwnedMessagingSession } from '../../control-plane/state/session-registration.js';
import { updateOwnedSession } from '../../control-plane/state/session-update.js';
import { type AgentDiscoveryFilters } from './discovery.js';
import type { Keyring } from '../../security/keyring.js';
import { type WatchdogFailure } from '../watchdog-lifecycle.js';

import type { Database } from '../../db/client.js';
import { type Host } from '../../db/schema.js';
import type { Env } from '../../env.js';
import { nowIso } from '../../util/timestamp.js';
import { wsPublisher } from '../../ws/publisher.js';
import type { RegisterMessagingSessionInput } from './types.js';

/** What the session registry borrows from the bus. */
export interface SessionCore {
  readonly db: Database;
  readonly keyring: Keyring;
  readonly env: Env;
}

export class SessionRegistry {
  constructor(private readonly core: SessionCore) {}

  async registerSession(host: Host, input: RegisterMessagingSessionInput): Promise<Record<string, unknown>> {
    const owner = ownerRuntimeFor(this.core.db);
    return registerOwnedMessagingSession(owner, host, input, this.core.env);
  }

  async heartbeatSession(
    sessionId: string,
    bridgeToken: string,
    input: {
      status?: string;
      upstreamSessionId?: string | null;
      adapterProtocol?: string | null;
      adapterCapabilities?: Record<string, unknown> | null;
      receiveCapable?: boolean;
      expectedBindingGeneration?: number | null;
      continuity?: 'native' | 'reset';
      /**
       * Return null instead of raising when this session never received a
       * messaging address.
       *
       * The shared liveness heartbeat is sent by *every* managed session,
       * including ones that registered while the fleet switch was off and so
       * were never given an address. For those, messaging simply does not
       * apply, and raising a conflict fails the whole shared heartbeat —
       * taking Agent Portal down with it for the life of the session. An
       * explicit bind keeps raising, because there the caller is asking for a
       * binding it must be told it cannot have.
       */
      skipIfUnbound?: boolean;
    },
  ): Promise<Record<string, unknown> | null> {
    const owner = ownerRuntimeFor(this.core.db);
    return updateOwnedSession(owner, sessionId, bridgeToken, input);
  }

  async finishSession(sessionId: string, bridgeToken: string, status: 'completed' | 'failed', watchdogFailure?: WatchdogFailure): Promise<Record<string, unknown>> {
    const owner = ownerRuntimeFor(this.core.db);
    owner.assertOwner();
    const authenticated = ownedBridge(owner.state.snapshot(), sessionId, bridgeToken, { allowEnded: true });
    if (authenticated.session.endedAt) return { enabled: true, status: authenticated.session.status };
    const result = await mutateOwnerState(owner, {
      kind: 'messaging.session.finish',responseAuthorization:'commit', principal: `session:${sessionId}`, payload: { sessionId, status, failure: watchdogFailure ?? null },
      authorize(snapshot) { ownedBridge(snapshot, sessionId, bridgeToken, { allowEnded: true, generation: authenticated.session.bindingGeneration }); },
      prepare(context) {
        const session = context.snapshot.sessions.get(sessionId)!;
        if (!session.endedAt) stageSessionFinish(context, session, status, nowIso(), watchdogFailure);
        return { enabled: true, status: context.draft.table('agentSessions').get(sessionId)!.status };
      },
    });
    wsPublisher.publish('agent_messaging.address.changed', { address_id: authenticated.session.agentBusAddressId, status });
    return result as Record<string, unknown>;
  }

  async listAddresses(sessionId: string, bridgeToken: string, filters: AgentDiscoveryFilters = {}): Promise<Record<string, unknown>> {
    const owner=ownerRuntimeFor(this.core.db);return discoverOwnedAddresses(owner,sessionId,bridgeToken,filters);
  }
}
