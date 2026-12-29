import { ownerRuntimeFor } from '../control-plane/state/runtime.js';
import { noteImmediateInsertion } from '../control-plane/state/immediate-slot.js';
import { registerOwnedReceiver, updateOwnedReceiver, statusOwnedReceiver, assertOwnedReceiverClaim, retryOwnedReceiver } from '../control-plane/streams/receiver.js';
import type { Database } from '../db/client.js';
import type { Env } from '../env.js';
import type { Keyring } from '../security/keyring.js';
import { createAgentMessagingService } from './agent-messaging.js';
import { createAgentPortalService } from './agent-portal.js';
import { wsPublisher } from '../ws/publisher.js';
import { type ReceiverSource, type ReceiverState, type ReceiverClaimGate, type ReceiverDeliveryCapabilities } from './agent-receiver-state.js';

/** One connection owns reception across both queues; its health never survives a reconnect. */
export class AgentReceiverService {
  private messaging;
  private portal;
  constructor(
    private db: Database,
    private env: Env,
    keyring: Keyring,
  ) {
    this.messaging = createAgentMessagingService(db, env, keyring);
    this.portal = createAgentPortalService(db, env, keyring);
  }

  private changed(id: string) {
    wsPublisher.publish('agent_portal.sessions.changed', { session_id: id });
    wsPublisher.publish('agent_messaging.address.changed', { session_id: id });
  }

  async register(
    id: string,
    token: string,
    input: { generation: string; protocol: ReceiverState['protocol']; native_session_id: string; capabilities?: ReceiverDeliveryCapabilities },
  ) {
    const owner=ownerRuntimeFor(this.db);const result=await registerOwnedReceiver(owner,this.env,id,token,input);this.changed(id);return result;
  }

  async update(
    id: string,
    token: string,
    generation: string,
    operation: 'heartbeat' | 'stop' | 'ack',
    input: { source?: ReceiverSource; nonce?: string; failure?: string; claim_gate?: ReceiverClaimGate },
  ) {
    const owner=ownerRuntimeFor(this.db);const result=await updateOwnedReceiver(owner,id,token,generation,operation,input);if(operation!=='heartbeat')this.changed(id);return result;
  }

  async status(id: string, token: string) {
    const owner=ownerRuntimeFor(this.db);return statusOwnedReceiver(owner,id,token);
  }

  async claim(id: string, token: string, generation: string, source: ReceiverSource, claimId: string, informationalOnly = false, immediateOnly = false, coordinationOnly = false) {
    const owner=ownerRuntimeFor(this.db);assertOwnedReceiverClaim(owner,id,token,generation,source);if(source==='peer'){await this.messaging.notifyPresenceReturn(id);return{delivery:await this.messaging.claimForSession(id,token,claimId,generation,informationalOnly || immediateOnly,immediateOnly,undefined,undefined,immediateOnly && coordinationOnly)};}
    // A busy receiver takes from the Portal only the answer to its own question.
    const message=await this.portal.claimMessage(id,token,claimId,undefined,generation,immediateOnly);
    if(message&&immediateOnly)noteImmediateInsertion(owner,owner.state.snapshot().sessions.get(id));
    return{message};
  }

  async retry(id: string) {
    const owner=ownerRuntimeFor(this.db);const result=await retryOwnedReceiver(owner,id);this.changed(id);return result;
  }
}
