import { randomUUID } from 'node:crypto';
import {
  agentBusAddresses,
  agentSessions,
  type AgentBusAddress,
  type AgentSession,
  type Host,
} from '../../db/schema.js';
import type { Env } from '../../env.js';
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  UnauthorizedError,
  ValidationError,
} from '../../http/errors.js';
import { hostAuthFingerprint, safeHashEqual } from '../../services/agent-messaging/internals.js';
import {
  normalizeBridgeToken,
  normalizeOptionalText,
  normalizeRequiredText,
  normalizeUuid,
  jsonRecord,
} from '../../services/agent-messaging/normalize.js';
import { normalizeWorkspace } from '../../services/agent-messaging/workspace.js';
import { publicAddress } from '../../services/agent-messaging/views.js';
import type { RegisterMessagingSessionInput } from '../../services/agent-messaging/types.js';
import { assertHostEngineEnabled } from '../../services/host-engine-policy.js';
import { EXTERNAL_ROLE } from '../../services/internal-hosts.js';
import { isTruthyFlagValue } from '../../services/settings.js';
import { isoOffsetSeconds, nowIso } from '../../util/timestamp.js';
import { wsPublisher } from '../../ws/publisher.js';
import type { Json } from '../commands.js';
import { ownedEngineState, ownedMessagingHost, requireOwnedMessaging } from './messaging.js';
import { stageLaunchName, translateOwnedAgent } from './names.js';
import { stageBeginReboot, stageCompleteReboot } from './reboot.js';
import { stageChanges, stageUpdate } from './rows.js';
import { mutateOwnerState, type OwnerMutationContext, type OwnerRuntime } from './runtime.js';
import { abandonedSessionRevivable, detachedHolderReplaceable, holderKind } from './owner-liveness.js';
import { assertOwnedHousekeeping } from './session-lifecycle.js';
import { sha256Hex } from '../../security/hash.js';
import { ownerPresence } from '../presence.js';

/**
 * A repeat registration of a connected session restates what the rows hold
 * (the external bridge does so every 30 s while its client polls). While the
 * session is attached, its liveness comes from the attachment and its observed
 * times are written again only when they are this old; their other readers are
 * the 24 h retention and suspend rules, the 24 h schedule-target grace,
 * ordering and displays. A session that is not attached is seen at every
 * registration: that time bounds its claims, Git lease and address.
 */
const OBSERVED_REFRESH_MS = 5 * 60_000;
function observedStale(stored: string | null | undefined, now: string, attached: boolean): boolean {
  const at = stored ? Date.parse(stored) : NaN;
  return !attached || !Number.isFinite(at) || Date.parse(now) - at >= OBSERVED_REFRESH_MS;
}
function sessionAttached(runtime: OwnerRuntime, sessionId: string, generation: number): boolean {
  try {
    return ownerPresence(runtime).hasSession(sessionId, generation);
  } catch {
    return false; // no presence bound: nothing proves the session connected
  }
}
/** The bridge credential is renewed once less than half its TTL is left; the answer names the stored expiry. */
function bridgeRenewalDue(stored: string | null | undefined, now: string, ttlSeconds: number): boolean {
  const at = stored ? Date.parse(stored) : NaN;
  return !Number.isFinite(at) || at - Date.parse(now) < (ttlSeconds * 1000) / 2;
}

function resolve(context: OwnerMutationContext, raw: string): AgentBusAddress {
  let value = raw.trim().toLowerCase();
  if (/^[0-9a-f]{8}-[0-9a-f-]{27}$/.test(value)) value = `agent:${value}`;
  if (value && !value.startsWith('agent:'))
    value = String(translateOwnedAgent(context.draft.view(), value, nowIso()).address);
  if (!value) throw new ValidationError('to is required', { param: 'to' });
  const address = context.draft
    .table('agentBusAddresses')
    .all()
    .find((row) => row.address === value || row.displayAlias === value);
  if (!address || address.archivedAt || !address.enabled)
    throw new NotFoundError('Agent address not found', 'agent_messaging_address_not_found');
  return address;
}

export async function registerOwnedMessagingSession(
  runtime: OwnerRuntime,
  host: Host,
  input: RegisterMessagingSessionInput,
  env: Env,
): Promise<Record<string, unknown>> {
  runtime.assertOwner();
  if (!isTruthyFlagValue(runtime.state.snapshot().setting('agent_messaging_enabled')))
    return { enabled: false, reason: 'master_disabled' };
  const sessionId = normalizeUuid(input.sessionId, 'session_id'),
    bridgeToken = normalizeBridgeToken(input.bridgeToken);
  const username = normalizeRequiredText(input.username, 'username', 255),
    cwd = normalizeRequiredText(input.cwd, 'cwd', 1024),
    workspace = normalizeWorkspace(input.workspace);
  const fingerprint = hostAuthFingerprint(host);
  // Whether the command staged anything: a registration that restated the rows
  // changes no address and wakes no subscriber.
  let changed = true;
  const response = await mutateOwnerState(runtime, {
    kind: 'messaging.session.register',
    principal: `host:${host.id}`,
    payload: JSON.parse(
      JSON.stringify({ ...input, bridgeToken: sha256Hex(bridgeToken), sessionId, username, cwd }),
    ) as Json,
    authorize(snapshot) {
      requireOwnedMessaging(snapshot);
      const current = ownedMessagingHost(snapshot, host.id);
      if (!safeHashEqual(current.authFingerprint, fingerprint))
        throw new UnauthorizedError(
          'Host credential changed during registration',
          'agent_bridge_host_auth_changed',
        );
      assertHostEngineEnabled(current, input.engine, ownedEngineState(snapshot));
    },
    prepare(context) {
      const { draft } = context,
        now = nowIso(),
        bridgeExpiresAt = isoOffsetSeconds(env.AGENT_PORTAL_BRIDGE_TTL_SECONDS);
      assertOwnedHousekeeping(context, host.id, input.engine);
      const reboot = stageBeginReboot(context, host.id, input, now);
      const existing = draft.table('agentSessions').get(sessionId);
      let current: AgentSession;
      if (existing) {
        if (
          existing.hostId !== host.id ||
          existing.engine !== input.engine ||
          existing.username !== username ||
          existing.cwd !== cwd ||
          existing.invocationKind !== input.invocationKind ||
          !safeHashEqual(existing.bridgeTokenHash, sha256Hex(bridgeToken))
        )
          throw new ConflictError(
            'Session registration does not match existing lifecycle',
            'agent_session_conflict',
          );
        if (existing.endedAt && !abandonedSessionRevivable(draft.view(), existing))
          throw new ConflictError(
            'Agent session is finished; resume in a new managed launch',
            'agent_session_finished',
          );
        // A revived lifecycle is renewed in full; a live one only where it moved.
        const revive = !!existing.endedAt;
        current = stageChanges(context, 'agentSessions', sessionId, {
          ...(revive ? { status: 'active', endedAt: null, expiresAt: null, activeTurnId: null, receiver: null } : {}),
          ...(input.workspace ? { workspace } : {}),
          hostAuthFingerprint: fingerprint,
          ...(revive || bridgeRenewalDue(existing.bridgeExpiresAt, now, env.AGENT_PORTAL_BRIDGE_TTL_SECONDS)
            ? { bridgeExpiresAt }
            : {}),
          ...(revive || observedStale(existing.heartbeatAt, now, sessionAttached(runtime, sessionId, existing.bindingGeneration))
            ? { heartbeatAt: now }
            : {}),
          updatedAt: now,
        });
      } else {
        current = {
          id: sessionId,
          hostId: host.id,
          launchName: null,
          providerAccountId: null,
          providerSessionId: null,
          engine: input.engine,
          username,
          cwd,
          workspace,
          activity: null,
          upstreamSessionId: normalizeOptionalText(input.upstreamSessionId, 255),
          agentBusAddressId: null,
          invocationKind: input.invocationKind,
          status: 'active',
          relayEnabled: 0,
          relayHeartbeatAt: null,
          activeTurnId: null,
          closeRequestedAt: null,
          adapterProtocol: normalizeOptionalText(input.adapterProtocol, 32),
          adapterCapabilities: input.adapterCapabilities ?? null,
          receiveHeartbeatAt: null,
          receiver: null,
          bindingGeneration: 0,
          suspendAttachmentGeneration: null,
          suspendRecoveryUntil: null,
          hostAuthFingerprint: fingerprint,
          bridgeTokenHash: sha256Hex(bridgeToken),
          bridgeExpiresAt,
          startedAt: now,
          heartbeatAt: now,
          endedAt: null,
          expiresAt: null,
          createdAt: now,
          updatedAt: now,
        };
        draft.upsert('agentSessions', current);
        context.write(async (tx) => {
          await tx.insert(agentSessions).values(current);
        });
      }
      let address = current.agentBusAddressId
        ? draft.table('agentBusAddresses').get(current.agentBusAddressId)
        : undefined;
      let inferred: 'native' | 'reset' | undefined;
      if (current.agentBusAddressId && (!address || address.archivedAt || address.enabled !== 1))
        throw new ConflictError('Agent address binding changed', 'agent_messaging_binding_stale');
      if (!address && input.requestedAddress) {
        address = resolve(context, input.requestedAddress);
        if (
          address.hostId !== host.id ||
          address.engine !== input.engine ||
          address.username !== username ||
          address.cwd !== cwd
        )
          throw new ForbiddenError(
            'Agent address registration does not match this host/user/directory',
            'agent_messaging_address_mismatch',
          );
        inferred = input.upstreamSessionId ? 'native' : 'reset';
        if (
          input.expectedBindingGeneration != null &&
          address.bindingGeneration !== input.expectedBindingGeneration
        )
          throw new ConflictError('Agent address binding changed', 'agent_messaging_binding_stale');
      }
      if (!address && input.upstreamSessionId) {
        address = draft
          .table('agentBusAddresses')
          .by('hostId', host.id)
          .filter(
            (row) =>
              row.engine === input.engine &&
              row.username === username &&
              row.lastUpstreamSessionId === input.upstreamSessionId &&
              row.enabled === 1 &&
              !row.archivedAt,
          )
          .sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt))[0];
        if (
          address?.currentSessionId &&
          address.currentSessionId !== sessionId &&
          !detachedHolderReplaceable(runtime, draft.view(), address.currentSessionId, host.id)
        )
          throw new ConflictError(
            'Native transcript is already bound to another lifecycle',
            'agent_messaging_address_busy',
            holderKind(runtime, draft.view(), address.currentSessionId),
          );
        if (address) inferred = 'native';
      }
      if (!address) {
        const id = randomUUID();
        address = {
          id,
          address: `agent:${id}`,
          displayAlias: null,
          launchName: null,
          hostId: host.id,
          engine: input.engine,
          username,
          cwd,
          cwdHash: sha256Hex(cwd),
          enabled: 1,
          currentSessionId: sessionId,
          lastUpstreamSessionId: normalizeOptionalText(input.upstreamSessionId, 255),
          bindingGeneration: 1,
          continuity: input.continuity ?? (input.upstreamSessionId ? 'native' : 'reset'),
          adapterProtocol: normalizeOptionalText(input.adapterProtocol, 32),
          adapterCapabilities: input.adapterCapabilities ?? null,
          readiness: input.adapterProtocol ? 'ready' : 'resumable',
          receiveHeartbeatAt: null,
          lastSeenAt: now,
          archivedAt: null,
          createdAt: now,
          updatedAt: now,
        };
        const created = address;
        draft.upsert('agentBusAddresses', created);
        context.write(async (tx) => {
          await tx.insert(agentBusAddresses).values(created);
        });
      } else {
        if (
          address.currentSessionId &&
          address.currentSessionId !== sessionId &&
          !(inferred === 'native' && input.upstreamSessionId &&
            detachedHolderReplaceable(runtime, draft.view(), address.currentSessionId, host.id))
        )
          throw new ConflictError(
            'Agent address is already bound to another lifecycle',
            'agent_messaging_address_busy',
            holderKind(runtime, draft.view(), address.currentSessionId),
          );
        const continuity =
          input.continuity ??
          (address.currentSessionId === sessionId
            ? address.continuity
            : (inferred ?? (input.upstreamSessionId || input.resumed ? 'native' : 'reset')));
        const upstream =
          (address.currentSessionId === sessionId ? current.upstreamSessionId : null) ??
          normalizeOptionalText(input.upstreamSessionId, 255) ??
          (continuity === 'reset' ? null : address.lastUpstreamSessionId);
        const rebinding = address.currentSessionId !== sessionId;
        address = stageChanges(context, 'agentBusAddresses', address.id, {
          currentSessionId: sessionId,
          lastUpstreamSessionId: upstream,
          bindingGeneration:
            address.currentSessionId === sessionId
              ? address.bindingGeneration
              : address.bindingGeneration + 1,
          continuity,
          adapterProtocol: normalizeOptionalText(input.adapterProtocol, 32),
          adapterCapabilities: input.adapterCapabilities ?? null,
          readiness: input.adapterProtocol ? 'ready' : 'resumable',
          receiveHeartbeatAt: null,
          ...(rebinding || observedStale(address.lastSeenAt, now, sessionAttached(runtime, sessionId, address.bindingGeneration))
            ? { lastSeenAt: now }
            : {}),
          updatedAt: now,
        });
      }
      if (input.deliveryMessageId && input.deliveryClaimId) {
        const delivery = draft.table('agentBusMessages').get(input.deliveryMessageId);
        if (
          !delivery ||
          (delivery.ownershipMode !== 'connection' && (!delivery.leaseUntil || delivery.leaseUntil <= now)) ||
          delivery.targetAddressId !== address.id ||
          delivery.claimId !== input.deliveryClaimId ||
          delivery.status !== 'accepted' ||
          !delivery.leaseOwner?.startsWith('relay:') ||
          delivery.targetBindingGeneration !== input.expectedBindingGeneration
        )
          throw new ConflictError('Native delivery no longer owns its target', 'agent_messaging_lease_lost');
        if (
          delivery.workKind &&
          (!input.upstreamSessionId ||
            input.upstreamSessionId !== delivery.deliveryUpstreamSessionId ||
            input.continuity === 'reset')
        ) {
          const grant = draft.table('agentFreshStartGrants').get(delivery.id);
          if (
            delivery.kind === 'schedule' ||
            !grant ||
            grant.consumedClaimId !== delivery.claimId ||
            grant.targetAddressId !== address.id ||
            grant.executionVersion !== delivery.executionVersion
          )
            throw new ConflictError(
              'Native replacement was not authorized for this delivery',
              'agent_fresh_start_not_authorized',
            );
        }
        const relay = draft.table('agentBusRelays').get(delivery.leaseOwner.split(':')[1]!);
        const relayUsername =
          jsonRecord(relay?.capabilities)?.host_daemon === true ? `${username}:daemon` : username;
        if (
          !relay ||
          relay.status !== 'active' ||
          relay.generation !== delivery.relayGeneration ||
          relay.hostId !== host.id ||
          relay.username !== relayUsername ||
          (delivery.ownerInstanceId && delivery.ownerInstanceId !== relay.instanceId)
        )
          throw new ConflictError('Relay generation changed', 'agent_messaging_lease_lost');
        stageUpdate(context, 'agentBusMessages', delivery.id, {
          targetBindingGeneration: address.bindingGeneration,
          deliverySessionId: sessionId,
        });
      }
      const bound = draft.table('agentSessions').get(sessionId)!;
      const rebound = bound.agentBusAddressId !== address.id || bound.bindingGeneration !== address.bindingGeneration;
      stageChanges(context, 'agentSessions', sessionId, {
        agentBusAddressId: address.id,
        upstreamSessionId: address.lastUpstreamSessionId,
        adapterProtocol: normalizeOptionalText(input.adapterProtocol, 32),
        adapterCapabilities: input.adapterCapabilities ?? null,
        receiveHeartbeatAt: null,
        bindingGeneration: address.bindingGeneration,
        ...(rebound || observedStale(bound.heartbeatAt, now, sessionAttached(runtime, sessionId, bound.bindingGeneration))
          ? { heartbeatAt: now }
          : {}),
        ...(rebound || bridgeRenewalDue(bound.bridgeExpiresAt, now, env.AGENT_PORTAL_BRIDGE_TTL_SECONDS)
          ? { bridgeExpiresAt }
          : {}),
        updatedAt: now,
      });
      // The same process came back after its binding moved on (messaging, engine or
      // address switched off and on, or an abandoned lifecycle revived). It registers
      // its native control only once, so a row left on the old generation would refuse
      // its stream and every delivery until the agent is relaunched.
      const control = draft.table('agentNativeControls').get(sessionId);
      if (control && control.bindingGeneration !== address.bindingGeneration)
        stageUpdate(context, 'agentNativeControls', sessionId, {
          bindingGeneration: address.bindingGeneration,
          updatedAt: now,
        });
      stageCompleteReboot(context, reboot, sessionId, address, now);
      const naming: { renamedFrom?: string } = {};
      // Only the server-owned external host may pin a name (an external client's configured name).
      const fixedName =
        host.internalRole === EXTERNAL_ROLE ? normalizeOptionalText(input.fixedName, 384) : null;
      const launchName = stageLaunchName(context, sessionId, address.id, now, naming, fixedName);
      if (!launchName && input.adapterCapabilities?.launch_identity_version === 1)
        throw new ConflictError(
          'No free launch name; retry after a name becomes available',
          'agent_name_pool_exhausted',
        );
      const registered = stageChanges(context, 'agentSessions', sessionId, { launchName });
      address = stageChanges(context, 'agentBusAddresses', address.id, { launchName });
      changed = draft.hasChanges();
      return JSON.parse(
        JSON.stringify({
          enabled: true,
          session_id: sessionId,
          bridge_token: bridgeToken,
          expires_at: registered.bridgeExpiresAt,
          address: publicAddress(address),
          name_status: launchName ? (naming.renamedFrom ? 'renamed' : 'assigned') : 'unavailable',
          ...(launchName && naming.renamedFrom ? { renamed_from: naming.renamedFrom } : {}),
          capabilities: { control_state_protocol: 1 },
        }),
      ) as Json;
    },
  });
  if (changed)
    wsPublisher.publish('agent_messaging.address.changed', {
      session_id: sessionId,
      host_id: host.id,
      engine: input.engine,
    });
  return response as Record<string, unknown>;
}
