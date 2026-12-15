import type { Host } from '../../db/schema.js';
import { ConflictError, NotFoundError } from '../../http/errors.js';
import type { OwnerRuntime } from '../../control-plane/state/runtime.js';
import type { OwnerStateSnapshot } from '../../control-plane/state/store.js';
import {
  ownedAddress,
  ownedBridge,
  ownedEngineState,
} from '../../control-plane/state/messaging.js';
import { ownedAddressPresence } from '../../control-plane/state/presence-notices.js';
import { ownedReceiverView } from '../../control-plane/streams/receiver.js';
import { translateOwnedAgent } from '../../control-plane/state/names.js';
import { activeHostEngines } from '../host-engine-policy.js';
import { isPresent, AGENT_PRESENCE_RANK } from '../agent-presence.js';
import { isTruthyFlagValue } from '../settings.js';
import { nowIso } from '../../util/timestamp.js';
import type { Engine } from '../../util/engine.js';
import { normalizeFqdn, normalizeFqdnFilter, pageAgentAddresses, type AgentDiscoveryFilters } from './discovery.js';
import { workspaceMatch, workspaceCoverage, readWorkspace } from './workspace.js';
import { publicAddress } from './views.js';
import { LIVE_MESSAGE_STATUSES } from './constants.js';
import type { HostInventoryFilters } from './host-inventory.js';
import { EXTERNAL_ROLE } from '../internal-hosts.js';

/**
 * The last retained message the current session accepted. A frozen heartbeat
 * once hid deaf receivers (feedback f2b100b0); this is actual delivery evidence.
 */
function lastDeliveredAt(snapshot: OwnerStateSnapshot, addressId: string, sessionId: string | undefined): string | null {
  if (!sessionId) return null;
  let last: string | null = null;
  for (const message of snapshot.messages.by('targetAddressId', addressId))
    if (message.deliverySessionId === sessionId && message.acceptedAt && (!last || message.acceptedAt > last))
      last = message.acceptedAt;
  return last;
}
function withDelivery<T extends Record<string, unknown> | null>(
  receiver: T,
  snapshot: OwnerStateSnapshot,
  addressId: string,
  sessionId: string | undefined,
): T {
  return receiver ? { ...receiver, last_delivered_at: lastDeliveredAt(snapshot, addressId, sessionId) } : receiver;
}

export async function ownedSelf(
  runtime: OwnerRuntime,
  id: string,
  token: string,
): Promise<Record<string, unknown>> {
  runtime.assertOwner();
  const snapshot = runtime.state.snapshot(),
    session = ownedBridge(snapshot, id, token).session;
  if (!session.agentBusAddressId)
    throw new ConflictError('Launch identity unavailable', 'agent_identity_unavailable');
  const address = ownedAddress(snapshot, session.agentBusAddressId);
  if (
    address.currentSessionId !== id ||
    address.bindingGeneration !== session.bindingGeneration ||
    !session.launchName ||
    address.launchName !== session.launchName
  )
    throw new ConflictError('Launch identity binding changed', 'agent_identity_unavailable');
  const identity = translateOwnedAgent(snapshot, session.launchName, nowIso());
  if (identity.uuid !== address.id || identity.session_id !== id || identity.status !== 'active')
    throw new ConflictError('Launch name lease changed', 'agent_identity_unavailable');
  const previous = snapshot
    .table('agentNameLeases')
    .all()
    .filter((row) => row.addressId === address.id || row.sessionId === id);
  ownedBridge(runtime.state.snapshot(), id, token, { generation: session.bindingGeneration });
  return {
    identity_version: 1,
    name: session.launchName,
    uuid: address.id,
    address: address.address,
    session_id: id,
    native_session_id: session.upstreamSessionId,
    engine: session.engine,
    binding_generation: session.bindingGeneration,
    previous_names: [...new Set(previous.map((row) => row.name))],
    task_title: session.taskTitleNativeId === session.upstreamSessionId ? session.taskTitle : null,
    // Retired agent roles: kept constant so older wrappers see no shape change.
    role: null,
    role_labels: [],
  };
}
export async function discoverOwnedAddresses(
  runtime: OwnerRuntime,
  id: string,
  token: string,
  filters: AgentDiscoveryFilters,
): Promise<Record<string, unknown>> {
  runtime.assertOwner();
  const snapshot = runtime.state.snapshot(),
    me = ownedBridge(snapshot, id, token).session,
    scope = filters.scope ?? 'fleet';
  if (!me.agentBusAddressId)
    throw new ConflictError('Agent session has no messaging address', 'agent_messaging_address_missing');
  const self = ownedAddress(snapshot, me.agentBusAddressId);
  if (self.currentSessionId !== id || self.bindingGeneration !== me.bindingGeneration)
    throw new ConflictError('Address binding changed', 'agent_messaging_binding_stale');
  const fqdns = normalizeFqdnFilter(filters.fqdns);
  const eligible = snapshot.addresses.all().flatMap((address) => {
    if (
      address.id === self.id ||
      (filters.engine && address.engine !== filters.engine) ||
      (filters.hostId && address.hostId !== filters.hostId) ||
      (fqdns && !fqdns.has(normalizeFqdn(snapshot.hosts.get(address.hostId)?.fqdn ?? ''))) ||
      // Agent roles were removed: a role filter from an older wrapper matches nobody.
      Boolean(filters.role) ||
      // The advisor's host stays invisible; external clients are ordinary peers.
      (snapshot.hosts.get(address.hostId)?.internalRole && snapshot.hosts.get(address.hostId)?.internalRole !== EXTERNAL_ROLE)
    )
      return [];
    try {
      ownedAddress(snapshot, address.id);
    } catch {
      return [];
    }
    const session = address.currentSessionId ? snapshot.sessions.get(address.currentSessionId) : undefined,
      presence = ownedAddressPresence(runtime, snapshot, address);
    if (filters.includeOffline === false && !isPresent(presence)) return [];
    if (filters.repositoryKey && readWorkspace(session?.workspace)?.repository_key !== filters.repositoryKey) return [];
    return [
      {
        address,
        session,
        presence,
        fqdn: snapshot.hosts.get(address.hostId)!.fqdn,
        receiver: session ? ownedReceiverView(runtime, session) : null,
      },
    ];
  });
  const projectPeers = new Set<string>();
  if (scope === 'project' && snapshot.setting('agent_coordination_enabled') === '1') {
    const members = snapshot
        .table('agentScopeMembers')
        .all()
        .filter(
          (m) => m.state === 'active' && snapshot.table('agentScopes').get(m.scopeId)?.kind === 'project',
        ),
      own = members.find((m) => m.sessionId === id);
    if (own)
      for (const member of members) if (member.scopeId === own.scopeId) projectPeers.add(member.sessionId);
  }
  const ranked = eligible
    .map((row) => ({
      ...row,
      match:
        scope === 'project' && projectPeers.has(row.session?.id ?? '')
          ? 'same_project'
          : workspaceMatch(
              me,
              {
                hostId: row.address.hostId,
                cwd: row.session?.cwd ?? row.address.cwd,
                workspace: row.session?.workspace,
              },
              scope,
            ),
    }))
    .filter((row) => row.match !== null)
    .sort(
      (a, b) =>
        AGENT_PRESENCE_RANK[a.presence] - AGENT_PRESENCE_RANK[b.presence] ||
        b.address.lastSeenAt.localeCompare(a.address.lastSeenAt) ||
        a.address.address.localeCompare(b.address.address),
    );
  // Earlier launch names of each address, as agent_self counts them: leases on
  // the address and leases of sessions bound to it (a picker resume first ran
  // under a provisional address and name). A renamed agent stays findable by
  // the name the caller last saw, and the row says which old name matched.
  const leases = snapshot.table('agentNameLeases');
  const previousNames = (addressId: string, current: string | null) => [
    ...new Set(
      [
        ...leases.by('addressId', addressId),
        ...snapshot.sessions.by('agentBusAddressId', addressId).flatMap((session) => leases.by('sessionId', session.id)),
      ]
        .map((row) => row.name)
        .filter((name) => name !== current),
    ),
  ];
  const wanted = filters.name?.trim().toLowerCase();
  const formerMatch = (address: (typeof ranked)[number]['address']) =>
    wanted &&
    ![address.launchName, address.displayAlias, address.address].some((value) =>
      value?.toLowerCase().includes(wanted),
    )
      ? (previousNames(address.id, address.launchName).find((name) => name.toLowerCase().includes(wanted)) ?? null)
      : null;
  const withFormerMatch = (name: string | null) => (name ? { matched_previous_name: name } : {});
  const page = pageAgentAddresses(ranked, filters, (row) =>
    wanted ? previousNames(row.address.id, row.address.launchName) : [],
  );
  ownedBridge(runtime.state.snapshot(), id, token, { generation: me.bindingGeneration });
  return {
    ...page,
    scope,
    observed_at: nowIso(),
    ...workspaceCoverage(
      me,
      eligible.map((row) => ({
        hostId: row.address.hostId,
        cwd: row.session?.cwd ?? row.address.cwd,
        workspace: row.session?.workspace,
      })),
      scope,
    ),
    addresses: page.addresses.map((row) => ({
      ...publicAddress(row.address, row.fqdn, row.presence),
      ...withFormerMatch(formerMatch(row.address)),
      presence_source: 'connection',
      receiver: withDelivery(row.receiver, snapshot, row.address.id, row.session?.id),
      cwd: readWorkspace(row.session?.workspace)?.cwd ?? row.session?.cwd ?? row.address.cwd,
      task_title:
        row.session?.taskTitleNativeId === row.session?.upstreamSessionId
          ? (row.session?.taskTitle ?? null)
          : null,
      // Retired agent roles: kept as null so older clients see no shape change.
      role: null,
      match_reason: row.match,
    })),
  };
}
export function ownedHostInventory(runtime: OwnerRuntime, host: Host, filters: HostInventoryFilters = {}) {
  runtime.assertOwner();
  const snapshot = runtime.state.snapshot(),
    current = snapshot.hosts.get(host.id);
  if (!current) throw new NotFoundError('Host not found', 'host_not_found');
  const enabled = isTruthyFlagValue(snapshot.setting('agent_messaging_enabled'), false),
    active = activeHostEngines(current.engines, ownedEngineState(snapshot));
  const addresses = snapshot.addresses
    .by('hostId', host.id)
    .filter((address) => !address.archivedAt && (!filters.engine || address.engine === filters.engine))
    .sort((a, b) => a.address.localeCompare(b.address))
    .flatMap((address) => {
      const session = address.currentSessionId ? snapshot.sessions.get(address.currentSessionId) : undefined,
        presence = ownedAddressPresence(runtime, snapshot, address);
      if (filters.includeOffline === false && !isPresent(presence)) return [];
      const counts: Record<string, number> = {};
      for (const message of snapshot.messages.by('targetAddressId', address.id))
        if (LIVE_MESSAGE_STATUSES.includes(message.status as (typeof LIVE_MESSAGE_STATUSES)[number]))
          counts[message.status] = (counts[message.status] ?? 0) + 1;
      return [
        {
          ...publicAddress(address, current.fqdn, presence),
          presence_source: 'connection',
          cwd: session?.cwd ?? address.cwd,
          receiver: withDelivery(session ? ownedReceiverView(runtime, session) : null, snapshot, address.id, session?.id),
          current_session_id: address.currentSessionId,
          upstream_session_id: session?.upstreamSessionId ?? null,
          last_upstream_session_id: address.lastUpstreamSessionId,
          engine_active: active.includes(address.engine as Engine),
          queue_depth: Object.values(counts).reduce((sum, n) => sum + n, 0),
          accepted_work: counts.accepted ?? 0,
          queue: counts,
        },
      ];
    });
  return {
    scope: 'host',
    read_only: true,
    enabled,
    host_id: host.id,
    fqdn: current.fqdn,
    observed_at: nowIso(),
    total: addresses.length,
    addresses,
  };
}
