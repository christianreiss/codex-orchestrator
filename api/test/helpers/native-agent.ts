import { randomUUID } from 'node:crypto';
import type { Database } from '../../src/db/client.js';
import { agentBusAddresses, agentSessions } from '../../src/db/schema.js';
import { withNativePrincipal } from '../../src/control-plane/state/native-principal.js';
import type { SqlOwner } from './test-owner.js';
import { sha256Hex } from '../../src/security/hash.js';

/**
 * A connected agent session on a real MySQL schema: the stored session and its
 * address, plus the live connection that proves it. `as` runs a call with the
 * identity the MCP transport supplies in production. The host must be secure,
 * have the engine, and Agent Messaging must be on.
 */
export async function connectNativeAgent(
  raw: Database,
  owner: SqlOwner,
  who: { hostId: number; engine: string; username: string; worktree: string },
) {
  const sessionId = randomUUID(), addressId = randomUUID(), instance = randomUUID(), token = 'bridge-' + sessionId;
  const now = new Date().toISOString();
  const common = { hostId: who.hostId, engine: who.engine, username: who.username, cwd: who.worktree, bindingGeneration: 1, createdAt: now, updatedAt: now };
  await raw.insert(agentSessions).values({
    ...common,
    id: sessionId,
    invocationKind: 'interactive',
    status: 'running',
    agentBusAddressId: addressId,
    hostAuthFingerprint: owner.runtime.state.snapshot().hosts.get(who.hostId)!.authFingerprint,
    bridgeTokenHash: sha256Hex(token),
    bridgeExpiresAt: '2099-01-01T00:00:00Z',
    startedAt: now,
    heartbeatAt: now,
  });
  await raw.insert(agentBusAddresses).values({
    ...common,
    id: addressId,
    address: 'agent:' + addressId,
    cwdHash: sha256Hex(who.worktree),
    currentSessionId: sessionId,
    lastSeenAt: now,
  });
  await owner.sync();
  const attach = () =>
    owner.presence.attach({
      connectionId: randomUUID(),
      hostId: who.hostId,
      username: who.username,
      scope: { topic: 'session', session_id: sessionId, binding_generation: 1, native_instance_id: instance },
    });
  let live = attach();
  return {
    sessionId,
    addressId,
    /** The fields an agent names itself with in a tool call. */
    args: { username: who.username, worktree_path: who.worktree },
    as: <T>(run: () => T): T => withNativePrincipal({ sessionId, bridgeToken: token }, run),
    disconnect: () => live.detach(),
    reconnect: () => void (live = attach()),
  };
}
