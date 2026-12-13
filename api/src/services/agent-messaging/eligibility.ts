/**
 * Who may use the bus: host eligibility and participation checks.
 *
 * Part of the `agent-messaging` module; the public interface is the
 * `AgentMessagingService` facade in `../agent-messaging.ts`.
 */


import { type AgentBusConversation, type Host } from '../../db/schema.js';
import { type Engine } from '../../util/engine.js';
import { insecureWindowActive, insecureWindowActiveAt } from '../insecure-window.js';

/**
 * The single host-eligibility rule for Agent Messaging. The fleet switch is
 * the only switch: once it is on the bus is on for every host, including
 * insecure ones. An insecure host is authorized per operation for as long as
 * its allowed window is open, which is read, never extended — see
 * `insecureWindowActive`. Status and engine remain gates because an inactive
 * host or a removed engine has no agent to address.
 */
export function messagingHostEligible(
  host: Pick<Host, 'status' | 'secure' | 'insecureEnabledUntil'>,
): boolean {
  return host.status === 'active' && (host.secure === 1 || insecureWindowActive(host));
}

export function messagingHostEligibleAt(
  host: Pick<Host, 'status' | 'secure' | 'insecureEnabledUntil'>, now: number,
): boolean {
  return host.status === 'active' && (host.secure === 1 || insecureWindowActiveAt(host, now));
}

export function addressIneligibleReason(
  masterEnabled: boolean,
  eligible: boolean,
  secure: boolean,
  hostStatus: string,
  engines: Engine[],
  engine: Engine,
): string | null {
  if (!masterEnabled) return 'master_disabled';
  if (hostStatus !== 'active') return 'host_inactive';
  if (!secure && !eligible) return 'insecure_window_closed';
  if (!engines.includes(engine)) return 'engine_disabled';
  return null;
}

export function conversationIncludes(conversation: AgentBusConversation, addressId: string): boolean {
  return conversation.addressAId === addressId || conversation.addressBId === addressId;
}
