import { ownerRuntimeFor } from '../../control-plane/state/runtime.js';
import { ownedRelayTargets } from '../../control-plane/streams/relay.js';
import type { Database } from '../../db/client.js';

/**
 * Certify only a valid, idle relay poll, from ONE statement's MVCC snapshot (plus the cached immutable relay
 * identity, re-verified in that statement): relay credential, host, daemon gate,
 * fleet flags, the host's daemon sessions and the candidate addresses that have pending work. A relay poll
 * used to read those in four to five statements. Anything uncertain, invalid or non-empty returns false, and the caller
 * runs the unchanged path with its admission errors, order and locked claim fences.
 */
export async function relayIdleProof(db: Database, relayId: string, rawToken: string): Promise<boolean> {
  const owner=ownerRuntimeFor(db);return ownedRelayTargets(owner,relayId,rawToken)===null;
}

