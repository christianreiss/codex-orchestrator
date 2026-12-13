/** The live connection of a registered session's own native process, as its communicator stream proves it. */
import { randomBytes, randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { Database } from '../../src/db/client.js';
import type { Host } from '../../src/db/schema.js';
import { withNativePrincipal } from '../../src/control-plane/state/native-principal.js';
import type { AgentMessagingService } from '../../src/services/agent-messaging.js';
import type { Engine } from '../../src/util/engine.js';
import type { ConnectionPresence } from '../../src/control-plane/presence.js';
import type { OwnerRuntime } from '../../src/control-plane/state/runtime.js';
import { pollOwnedControl } from '../../src/control-plane/streams/native-control.js';

/** Reports the native instance and attaches the session. Messages are only delivered to such a process. */
export async function connectNative(
  owner: { runtime: OwnerRuntime; presence: ConnectionPresence },
  sessionId: string,
  instance: string = randomUUID(),
) {
  const { binding_generation } = await pollOwnedControl(owner.runtime, sessionId, instance);
  const session = owner.runtime.state.snapshot().sessions.get(sessionId)!;
  const connect = { connectionId: randomUUID(), hostId: session.hostId, username: session.username };
  const live = owner.presence.attach({
    ...connect,
    scope: { topic: 'session', session_id: sessionId, binding_generation, native_instance_id: instance },
  });
  return {
    instance,
    detach: () => live.detach(),
    /** Connects the idle receiver of the given generation as well. */
    receiver: (generation: string) =>
      owner.presence.attach({
        ...connect,
        scope: { topic: 'receiver', session_id: sessionId, binding_generation, receiver_generation: generation },
      }),
  };
}

/** Attaches the registered relay's own process. Only an attached relay may see and claim work. */
export function connectRelay(
  owner: { runtime: OwnerRuntime; presence: ConnectionPresence },
  relayId: string,
): { detach(): void } {
  const relay = owner.runtime.state.snapshot().table('agentBusRelays').get(relayId)!;
  return owner.presence.attach({
    connectionId: randomUUID(),
    hostId: relay.hostId,
    username: relay.username,
    scope: { topic: 'relay', relay_id: relay.id, native_instance_id: relay.instanceId, binding_generation: relay.generation },
  });
}

export type NativeAgent = Awaited<ReturnType<typeof launchAgent>>;

/** A registered and connected agent working in the Git checkout `path`. */
export async function launchAgent(
  owner: { runtime: OwnerRuntime; presence: ConnectionPresence },
  bus: AgentMessagingService,
  host: Host,
  input: { engine: Engine; path: string; username?: string; commonDir?: string; remote?: string; branch?: string },
) {
  const id = randomUUID(),
    token = randomBytes(32).toString('base64url'),
    username = input.username ?? id;
  const registered = await bus.registerSession(host, {
    sessionId: id,
    bridgeToken: token,
    engine: input.engine,
    username,
    cwd: input.path,
    upstreamSessionId: randomUUID(),
    invocationKind: 'interactive',
    workspace: {
      cwd: input.path,
      git_status: 'repository',
      git_root: input.path,
      git_common_dir: input.commonDir ?? `${input.path}/.git`,
      branch: input.branch,
      origin_url: input.remote,
    },
    adapterCapabilities: { scope_protocol_version: 1, execution_contract_version: 2 },
  });
  return {
    id,
    token,
    username,
    engine: input.engine,
    path: input.path,
    addressId: (registered.address as { id: string }).id,
    native: await connectNative(owner, id),
    /** Runs a call as this agent: its private MCP broker proves the session. */
    as: <T>(run: () => Promise<T>) => withNativePrincipal({ sessionId: id, bridgeToken: token }, run),
  };
}

/** Removes a test host with its sessions, addresses, mail and Git records. */
export async function removeHost(raw: Database, hostId: number): Promise<void> {
  const sessions = sql`(SELECT id FROM agent_sessions WHERE host_id = ${hostId})`,
    addresses = sql`(SELECT id FROM agent_bus_addresses WHERE host_id = ${hostId})`;
  for (const statement of [
    sql`DELETE FROM host_daemon_operations WHERE host_id = ${hostId}`,
    sql`DELETE FROM host_daemon_portal_bindings WHERE portal_session_id IN ${sessions}`,
    sql`DELETE FROM host_daemon_sessions WHERE host_id = ${hostId}`,
    sql`DELETE FROM host_daemons WHERE host_id = ${hostId}`,
    sql`DELETE FROM agent_bus_relays WHERE host_id = ${hostId}`,
    sql`DELETE FROM git_merge_requests WHERE clone_id IN (SELECT id FROM git_clones WHERE host_id = ${hostId})`,
    sql`DELETE FROM git_worktrees WHERE host_id = ${hostId}`,
    sql`DELETE FROM git_clones WHERE host_id = ${hostId}`,
    sql`DELETE FROM admin_events WHERE host_id = ${hostId}`,
    sql`DELETE FROM agent_resource_claims WHERE session_id IN ${sessions}`,
    sql`DELETE FROM agent_native_controls WHERE session_id IN ${sessions}`,
    sql`DELETE FROM agent_scope_members WHERE session_id IN ${sessions}`,
    sql`UPDATE agent_name_pool SET current_session_id = NULL WHERE current_session_id IN ${sessions}`,
    sql`DELETE FROM agent_name_leases WHERE address_id IN ${addresses}`,
    sql`DELETE FROM agent_task_results WHERE message_id IN (SELECT id FROM agent_bus_messages WHERE target_address_id IN ${addresses})`,
    sql`DELETE FROM agent_schedules WHERE target_address_id IN ${addresses}`,
    sql`DELETE FROM agent_reboot_handoffs WHERE host_id = ${hostId}`,
    sql`DELETE FROM agent_bus_messages WHERE sender_address_id IN ${addresses} OR target_address_id IN ${addresses}`,
    sql`DELETE FROM agent_bus_conversations WHERE address_a_id IN ${addresses} OR address_b_id IN ${addresses}`,
    sql`DELETE FROM agent_events WHERE session_id IN ${sessions}`,
    sql`DELETE FROM agent_messages WHERE session_id IN ${sessions}`,
    sql`DELETE FROM agent_prompts WHERE session_id IN ${sessions}`,
    sql`DELETE FROM agent_sessions WHERE host_id = ${hostId}`,
    sql`DELETE FROM agent_bus_addresses WHERE host_id = ${hostId}`,
    sql`DELETE FROM hosts WHERE id = ${hostId}`,
  ])
    await raw.execute(statement);
}
