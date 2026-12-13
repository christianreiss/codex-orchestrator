import { ownedSessionFinishedError } from './owner-liveness.js';
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ServiceUnavailableError,
  UnauthorizedError,
} from '../../http/errors.js';
import { safeHashEqual } from '../../services/agent-messaging/internals.js';
import { messagingHostEligibleAt } from '../../services/agent-messaging/eligibility.js';
import { isTruthyFlagValue } from '../../services/settings.js';
import { activeHostEngines, type FleetEngineState } from '../../services/host-engine-policy.js';
import { ENGINES, type Engine } from '../../util/engine.js';
import type { OwnerStateSnapshot } from './store.js';
import type { StateRow } from './catalog.js';
import { ownedCredentialDeadline } from '../credentials.js';
import { sha256Hex } from '../../security/hash.js';

export function ownedEngineState(snapshot: OwnerStateSnapshot): FleetEngineState {
  return Object.fromEntries(
    ENGINES.map((engine) => [engine, !isTruthyFlagValue(snapshot.setting(engine + '_engine_disabled'))]),
  ) as unknown as FleetEngineState;
}
export function requireOwnedMessaging(snapshot: OwnerStateSnapshot): void {
  if (!isTruthyFlagValue(snapshot.setting('agent_messaging_enabled'), false))
    throw new ServiceUnavailableError('Agent Messaging is disabled', 'agent_messaging_disabled');
}
/** `caller` is false for the host of a peer: only the caller's own closed window is the caller's to wait for. */
export function ownedMessagingHost(snapshot: OwnerStateSnapshot, hostId: number, now = Date.now(), caller = true) {
  const host = snapshot.hosts.get(hostId);
  // Wrappers back off half a minute on this code and keep their work; docs/interface-api.md names it.
  if (caller && host?.status === 'active' && host.secure !== 1 && !messagingHostEligibleAt(host, now))
    throw new ForbiddenError(
      'Agent Messaging on an insecure host requires an open allowed window',
      'agent_messaging_insecure_window_closed',
    );
  if (
    !host ||
    !messagingHostEligibleAt(host, now) ||
    (host.secure !== 1 &&
      (!host.insecureEnabledUntil || new Date(host.insecureEnabledUntil).getTime() <= now))
  )
    throw new ForbiddenError(
      'Agent Messaging requires a currently eligible host',
      'agent_messaging_host_ineligible',
    );
  if (host.expiresAt && (!Number.isFinite(Date.parse(host.expiresAt)) || Date.parse(host.expiresAt) <= now))
    throw new ForbiddenError('Host expired', 'agent_messaging_host_ineligible');
  return host;
}
/**
 * Whether no other session took this session's agent address. Switching Agent
 * Messaging off detaches every address without giving it to anyone, and the
 * portal has to keep working then; with messaging on, a detached address is an
 * operator's disable and stays a fence.
 */
export function sessionKeepsBinding(snapshot: OwnerStateSnapshot, session: Readonly<StateRow<'agentSessions'>>): boolean {
  if (!session.agentBusAddressId) return true;
  const address = snapshot.addresses.get(session.agentBusAddressId);
  if (!address) return false;
  if (address.currentSessionId === null)
    return !isTruthyFlagValue(snapshot.setting('agent_messaging_enabled'));
  return (
    address.enabled === 1 &&
    !address.archivedAt &&
    address.currentSessionId === session.id &&
    address.bindingGeneration === session.bindingGeneration
  );
}
interface BridgeOptions {
  allowEnded?: boolean;
  generation?: number;
  now?: number;
}
/** A session's own credential for Agent Messaging, which has to be on. */
export function ownedBridge(snapshot: OwnerStateSnapshot, sessionId: string, rawToken: string, options: BridgeOptions = {}) {
  requireOwnedMessaging(snapshot);
  return ownedNativeSession(snapshot, sessionId, rawToken, options);
}
/**
 * The same proof without the messaging switch, for everything a running
 * session may do while messaging is off: MCP, the Git Director and the board.
 */
export function ownedNativeSession(
  snapshot: OwnerStateSnapshot,
  sessionId: string,
  rawToken: string,
  options: BridgeOptions = {},
) {
  const now = options.now ?? Date.now(),
    session = snapshot.sessions.get(sessionId);
  if (!session || !safeHashEqual(sha256Hex(rawToken), session.bridgeTokenHash))
    throw new UnauthorizedError('Invalid agent bridge credential', 'agent_bridge_unauthorized');
  const current = snapshot.hosts.get(session.hostId);
  // Terminal for this session, unlike a closed window or an unreachable peer host.
  if (!current || current.status !== 'active' || (current.expiresAt && !(Date.parse(current.expiresAt) > now)))
    throw new ForbiddenError('The host of this session is inactive or expired', 'agent_bridge_host_inactive');
  const host = ownedMessagingHost(snapshot, session.hostId, now);
  if (!safeHashEqual(host.authFingerprint, session.hostAuthFingerprint))
    throw new UnauthorizedError('Agent bridge host credential changed', 'agent_bridge_host_auth_changed');
  if (!activeHostEngines(host.engines, ownedEngineState(snapshot)).includes(session.engine as Engine))
    throw new ForbiddenError('Engine disabled', 'engine_disabled');
  if (session.endedAt && !options.allowEnded) throw ownedSessionFinishedError(snapshot, session);
  if (!session.endedAt && ownedCredentialDeadline(snapshot, 'session', sessionId) <= now)
    throw new UnauthorizedError('Agent bridge credential expired', 'agent_bridge_expired');
  if (options.generation !== undefined && session.bindingGeneration !== options.generation)
    throw new ConflictError('Session binding generation changed', 'agent_binding_changed');
  return { session, host };
}
export function ownedAddress(snapshot: OwnerStateSnapshot, id: string, now = Date.now()) {
  const address = snapshot.addresses.get(id);
  if (!address || address.enabled !== 1 || address.archivedAt)
    throw new NotFoundError('Agent address not found', 'agent_messaging_address_not_found');
  const host = ownedMessagingHost(snapshot, address.hostId, now, false);
  if (!activeHostEngines(host.engines, ownedEngineState(snapshot)).includes(address.engine as Engine))
    throw new NotFoundError('Agent address not found', 'agent_messaging_address_not_found');
  return address;
}
export function ownedRelay(
  snapshot: OwnerStateSnapshot,
  relayId: string,
  rawToken: string,
  now = Date.now(),
) {
  requireOwnedMessaging(snapshot);
  const relay = snapshot.table('agentBusRelays').get(relayId);
  if (
    !relay ||
    relay.status !== 'active' ||
    !relay.tokenHash ||
    !safeHashEqual(sha256Hex(rawToken), relay.tokenHash)
  )
    throw new UnauthorizedError('Invalid agent relay credential', 'agent_messaging_relay_unauthorized');
  const host = ownedMessagingHost(snapshot, relay.hostId, now);
  if (ownedCredentialDeadline(snapshot, 'relay', relayId) <= now)
    throw new UnauthorizedError('Agent relay credential expired', 'agent_messaging_relay_expired');
  if (!safeHashEqual(host.authFingerprint, relay.hostAuthFingerprint))
    throw new UnauthorizedError(
      'Agent relay host credential changed',
      'agent_messaging_relay_host_auth_changed',
    );
  return { relay, host };
}
