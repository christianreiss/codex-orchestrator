import { readDigestPage } from './agent-messaging/read-page.js';
import {ownedSelf} from './agent-messaging/owned-discovery.js';
import { cancelOwnedConversation, stageCancelOwnedConversation } from './agent-messaging/owned-cancel.js';
import { registerOwnedRelay, heartbeatOwnedRelay, stopOwnedRelay, ownedRelayTargets } from '../control-plane/streams/relay.js';
import type { MessagingHost } from './agent-messaging/types.js';
import { queueOwnedPresenceNotices } from '../control-plane/state/presence-notices.js';
import { sendOwnedMessage } from './agent-messaging/owned-send.js';
import { acknowledgeOwnedDelivery, renewOwnedDelivery } from './agent-messaging/owned-delivery.js';
import { claimOwnedDelivery, explicitClaimBlocker, type ExplicitClaimBlocker, type OwnedClaimOptions } from './agent-messaging/owned-claim.js';
import { replyOwnedMessage } from './agent-messaging/owned-reply.js';
import { getOwnedMessage, peekOwnedMailbox, waitOwnedMessages } from './agent-messaging/owned-read.js';
import { processedOwnedWork } from './agent-messaging/owned-processed.js';
import { stageCoordinationNotice, type CoordinationNoticeOptions } from '../control-plane/state/coordination-notices.js';
import type { OwnerMutationContext } from '../control-plane/state/runtime.js';
import type { StateRow } from '../control-plane/state/catalog.js';
import { ownerRuntimeFor, setOwnerRequestPrincipal, mutateOwnerState } from '../control-plane/state/runtime.js';
import { ownedBridge, ownedRelay, requireOwnedMessaging, ownedAddress } from '../control-plane/state/messaging.js';
import { captureQueuePolicy, smartQueueAllowed, peerBatchAllowed, type QueuePolicy } from './agent-messaging/smart-queue.js';
import { daemonExecutionEnabled, daemonResidentFor } from './host-daemon/policy.js';
import { relayIdleProof } from './agent-messaging/relay-idle.js';
import { type AgentDiscoveryFilters } from './agent-messaging/discovery.js';
import { translateOwnedAgent } from '../control-plane/state/names.js';
import { listHostInventory, type HostInventoryFilters } from './agent-messaging/host-inventory.js';
import { jsonRecord } from './agent-messaging/normalize.js';
import { agentTaskResults } from '../db/schema.js';
import { approveOwnedFreshStart, discardOwnedFreshStart, taskResultSchema, type TaskResult } from './agent-messaging/task-execution.js';
import { receiverState } from './agent-receiver-state.js';
import type { WatchdogFailure } from './watchdog-lifecycle.js';
import {
  and,
  asc,
  eq,
  gt,
  inArray,
  or,
  sql,
} from 'drizzle-orm';

import type { Database } from '../db/client.js';
import {
  agentBusMessages,
  type AgentBusAddress,
  type AgentBusMessage,
  type AgentBusRelay,
  type AgentSession,
  type Host,
} from '../db/schema.js';
import type { Env } from '../env.js';
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ServiceUnavailableError,
  ValidationError,
} from '../http/errors.js';
import type { Keyring } from '../security/keyring.js';
import { decrypt } from '../security/secret-box.js';
import { nowIso } from '../util/timestamp.js';
import { wsPublisher } from '../ws/publisher.js';
import {
} from './agent-presence.js';
import { activeHostEngines } from './host-engine-policy.js';
import { readFleetEngineState } from './engine-switch.js';
import { SettingsService } from './settings.js';

import { AGENT_MESSAGING_ENABLED_KEY } from './agent-messaging/constants.js';
import {
  type AgentMessagingDb,
  type AgentMessagingOutcome,
  type MessageDelivery,
  type RegisterMessagingSessionInput,
} from './agent-messaging/types.js';
import { normalizeMessageBody, normalizeUuid } from './agent-messaging/normalize.js';
import { forwardedView, messageForParticipant } from './agent-messaging/views.js';
import { AgentMessagingAdmin } from './agent-messaging/admin.js';
import { SessionRegistry } from './agent-messaging/session.js';
import { ConferenceCoordinator } from './agent-messaging/conference.js';
import { AgentMessagingGroups } from './agent-messaging/groups.js';
import type { AdminListFilters } from './agent-messaging/participant-filter.js';
import { conversationIncludes, messagingHostEligible } from './agent-messaging/eligibility.js';

/*
 * Agent Messaging: the fleet message bus.
 *
 * `AgentMessagingService` is the interface every caller uses; the modules under
 * `agent-messaging/` are its implementation, imported here and re-exported where
 * they were part of the published surface. Splitting them out keeps this file
 * about orchestration rather than about string shapes and row projections.
 */

export { AGENT_MESSAGING_ENABLED_KEY } from './agent-messaging/constants.js';

export { type AgentMessagingOutcome } from './agent-messaging/types.js';

export { messagingHostEligible } from './agent-messaging/eligibility.js';


export class AgentMessagingService {
  private readonly settings: SettingsService;
  private readonly sessions: SessionRegistry;
  private readonly conference: ConferenceCoordinator;
  private readonly admin: AgentMessagingAdmin;
  private readonly groups: AgentMessagingGroups;

  constructor(
    private readonly db: Database,
    private readonly env: Env,
    private readonly keyring: Keyring,
  ) {
    this.settings = new SettingsService(db);
    this.groups = new AgentMessagingGroups({
      db, keyring,
      requireEnabledLocked: (tx) => this.requireEnabledLocked(tx),
      requireAddressLocked: (tx, id) => this.requireAddressLocked(tx, id),
      assertAddressEligibleLocked: (tx, address) => this.assertAddressEligibleLocked(tx, address),
    });
    // The coordinator gets an explicit adapter rather than `this`, so the
    // primitives it may use stay a short, reviewable list and the service's
    // own internals stay private.
    this.sessions = new SessionRegistry({
      db,
      env,
      keyring,
    });
    this.conference = new ConferenceCoordinator({
      db,
      keyring,
      presenceFreshSeconds: env.AGENT_PORTAL_HEARTBEAT_FRESH_SECONDS,
    });
    this.admin = new AgentMessagingAdmin({
      db,
      keyring,
      settings: this.settings,
      decodeContent: (message) => this.decodeContent(message),
      cancelConversationInternal: (conversationId, canceledBy, reason, addressId, sessionId) =>
        this.cancelConversationInternal(conversationId, canceledBy, reason, addressId, sessionId),
      addressMap: (ids) => this.addressMap(ids),
    });
  }

  async isEnabled(): Promise<boolean> {
    return await this.settings.getFlag(AGENT_MESSAGING_ENABLED_KEY, false);
  }

  async state(): Promise<Record<string, unknown>> {
    return this.admin.state();
  }

  async setEnabled(enabled: boolean): Promise<Record<string, unknown>> {
    return this.admin.setEnabled(enabled);
  }

  async registerSession(host: Host, input: RegisterMessagingSessionInput): Promise<Record<string, unknown>> {
    const result = await this.sessions.registerSession(host, input);
    if (input.adapterProtocol) await this.notifyPresenceReturn(input.sessionId);
    return result;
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
      skipIfUnbound?: boolean;
    },
  ): Promise<Record<string, unknown> | null> {
    const result = await this.sessions.heartbeatSession(sessionId, bridgeToken, input);
    if (result) await this.notifyPresenceReturn(sessionId);
    return result;
  }

  async finishSession(sessionId: string, bridgeToken: string, status: 'completed' | 'failed', watchdogFailure?: WatchdogFailure): Promise<Record<string, unknown>> {
    return this.sessions.finishSession(sessionId, bridgeToken, status, watchdogFailure);
  }

  async notifyPresenceReturn(sessionId: string): Promise<void> {
    if (!await this.isEnabled()) return;
    const owner = ownerRuntimeFor(this.db);
    for (const receipt of await queueOwnedPresenceNotices(owner, sessionId, this.keyring)) wsPublisher.publish('agent_messaging.message.changed', receipt);
    return;
  }

  async listAddresses(sessionId: string, bridgeToken: string, filters: AgentDiscoveryFilters = {}): Promise<Record<string, unknown>> {
    return this.sessions.listAddresses(sessionId, bridgeToken, filters);
  }

  // =====================================================================
  // Conferences
  //
  // Delegated to `ConferenceCoordinator`; the wire-facing names stay here so
  // no route or test has to know the room logic moved.
  // =====================================================================

  async openConference(
    sessionId: string,
    bridgeToken: string,
    input: {
      topic?: string | null;
      purpose?: string | null;
      ttlSeconds?: number | null;
      maxMembers?: number | null;
      joinExisting?: boolean | null;
    } = {},
  ): Promise<Record<string, unknown>> {
    return this.conference.open(sessionId, bridgeToken, input);
  }

  async inviteToConference(
    sessionId: string,
    bridgeToken: string,
    input: { conferenceId: string; to: string[]; note?: string | null },
  ): Promise<Record<string, unknown>> {
    return this.conference.invite(sessionId, bridgeToken, input);
  }

  async joinConference(
    sessionId: string,
    bridgeToken: string,
    input: { pin?: string | null; conferenceId?: string | null; purpose?: string | null; content?: string | null },
  ): Promise<Record<string, unknown>> {
    return this.conference.join(sessionId, bridgeToken, input);
  }

  async listConferences(sessionId: string, bridgeToken: string): Promise<Record<string, unknown>> {
    return this.conference.list(sessionId, bridgeToken);
  }

  async conferenceRoster(sessionId: string, bridgeToken: string, conferenceId: string): Promise<Record<string, unknown>> {
    return this.conference.roster(sessionId, bridgeToken, conferenceId);
  }

  async conferenceSay(
    sessionId: string,
    bridgeToken: string,
    input: { conferenceId: string; content: string; to?: string | null },
  ): Promise<Record<string, unknown>> {
    return this.conference.say(sessionId, bridgeToken, input);
  }

  async conferenceDispatch(
    sessionId: string,
    bridgeToken: string,
    input: { conferenceId: string; to: string; task: string; etaSeconds?: number | null },
  ): Promise<Record<string, unknown>> {
    return this.conference.dispatch(sessionId, bridgeToken, input);
  }

  async adjournConference(
    sessionId: string,
    bridgeToken: string,
    input: { conferenceId: string; reason?: string | null; force?: boolean },
  ): Promise<Record<string, unknown>> {
    return this.conference.adjourn(sessionId, bridgeToken, input);
  }

  listAdminGroups() { return this.groups.listAdmin(); }
  getAdminGroup(slug: string) { return this.groups.detailAdmin(slug); }
  createAdminGroup(input: {slug: string; title: string; description?: string | null}) { return this.groups.createAdmin(input); }
  listAdminSubscriptions() { return this.groups.subscriptionsAdmin(); }
  publishAdmin(input: {topic: string; content: string; clientMessageId: string; ttlSeconds?: number | null; deliveryTiming?: 'immediate' | 'after_turn'}) { return this.groups.publishAdmin(input); }
  noticeAddresses(addressIds: string[], content: string, noticeId?: string) { return this.groups.noticeAddresses(addressIds, content, noticeId); }
  listGroups(sessionId: string, token: string) { return this.groups.listForAgent(sessionId, token); }
  createGroup(sessionId: string, token: string, input: {slug: string; title: string; description?: string | null}) { return this.groups.createForAgent(sessionId, token, input); }
  groupMembers(sessionId: string, token: string, slug: string) { return this.groups.detailForAgent(sessionId, token, slug); }
  deleteGroup(sessionId: string, token: string, slug: string) { return this.groups.deleteForAgent(sessionId, token, slug); }
  deleteAdminGroup(slug: string) { return this.groups.deleteAdmin(slug); }
  subscribe(sessionId: string, token: string, topic: string) { return this.groups.subscribe(sessionId, token, topic, true); }
  unsubscribe(sessionId: string, token: string, topic: string) { return this.groups.subscribe(sessionId, token, topic, false); }
  subscriptions(sessionId: string, token: string) { return this.groups.subscriptionsForAgent(sessionId, token); }
  publish(sessionId: string, token: string, input: {topic: string; content: string; clientMessageId: string; ttlSeconds?: number | null; deliveryTiming?: 'immediate' | 'after_turn'}) { return this.groups.publishForAgent(sessionId, token, input); }

  async sendMessage(
    sessionId: string,
    bridgeToken: string,
    input: {
      to: string;
      content: string;
      clientMessageId: string;
      conversationId?: string | null;
      ttlSeconds?: number | null;
      kind?: 'message' | 'request';
      queue?: QueuePolicy;
      forwardMessageId?: string | null;
    },
  ): Promise<Record<string, unknown>> {
    input = { ...input, queue: captureQueuePolicy(input.queue) };
    const owner = ownerRuntimeFor(this.db);
    return sendOwnedMessage(this.db, owner, this.keyring, sessionId, bridgeToken, input);
  }

  async replyMessage(
    sessionId: string,
    bridgeToken: string,
    parentMessageId: string,
    input: { content: string; clientMessageId: string; ttlSeconds?: number | null; claimId?: string; taskResult?: TaskResult; queue?: QueuePolicy },
  ): Promise<Record<string, unknown>> {
    input = { ...input, queue: captureQueuePolicy(input.queue) };
    const owner = ownerRuntimeFor(this.db);
    return replyOwnedMessage(this.db, owner, this.keyring, {kind:'session',id:sessionId,token:bridgeToken}, parentMessageId, input);
  }

  async waitForMessages(
    sessionId: string,
    bridgeToken: string,
    conversationId: string,
    afterSequence = 0,
  ): Promise<Record<string, unknown>> {
    const owner = ownerRuntimeFor(this.db);
    return waitOwnedMessages(this.db, owner, this.keyring, sessionId, bridgeToken, conversationId, afterSequence);
  }

  async getMessage(sessionId: string, bridgeToken: string, messageId: string): Promise<Record<string, unknown>> {
    const owner = ownerRuntimeFor(this.db);
    return getOwnedMessage(this.db, owner, this.keyring, sessionId, bridgeToken, messageId);
  }

  /** `agent_processed`: the requester settles the queued replies and result notice of finished work. */
  async processedWork(sessionId: string, bridgeToken: string, messageId: string): Promise<Record<string, unknown>> {
    return processedOwnedWork(this.db, ownerRuntimeFor(this.db), sessionId, bridgeToken, messageId);
  }

  async getDigest(sessionId: string, token: string, digestId: string, after = 0, limit = 20): Promise<Record<string, unknown>> {
    const auth = await this.authenticateBridge(sessionId, token);
    const id = normalizeUuid(digestId, 'digest_id');
    const root = await this.getMessage(sessionId, token, id);
    const message = root.message as Record<string, unknown>;
    if (message.kind !== 'digest') throw new NotFoundError('Digest not found', 'agent_messaging_message_not_found');
    const members = await this.db.select().from(agentBusMessages).where(and(or(eq(agentBusMessages.digestId, id), sql`${agentBusMessages.supersededById} IN (SELECT member.id FROM agent_bus_messages member WHERE member.digest_id = ${id})`), eq(agentBusMessages.targetAddressId, auth.session.agentBusAddressId!), gt(agentBusMessages.dispatchOrder, after))).orderBy(asc(agentBusMessages.dispatchOrder)).limit(limit + 1);
    const addresses = await this.addressMap(members.slice(0, limit).flatMap(m => [m.senderAddressId, m.targetAddressId]));
    return readDigestPage(id, members, limit, m => ({
      ...messageForParticipant(m, this.decodeContent(m), addresses.get(m.senderAddressId)!, addresses.get(m.targetAddressId)!),
      ...forwardedView(m, this.keyring),
    }));
  }

  async cancelConversation(sessionId: string, bridgeToken: string, conversationId: string, reason?: string | null): Promise<Record<string, unknown>> {
    const authenticated = await this.authenticateBridge(sessionId, bridgeToken);
    const addressId = authenticated.session.agentBusAddressId;
    if (!addressId) throw new ConflictError('Agent session has no messaging address', 'agent_messaging_address_missing');
    const id = normalizeUuid(conversationId, 'conversation_id');
    const owner=ownerRuntimeFor(this.db); return await cancelOwnedConversation(owner,this.keyring,id,`agent:${addressId}`,reason??'Canceled by participant',{sessionId,token:bridgeToken}) as Record<string,unknown>;
  }

  /** `onBlocked` receives why an explicit (`message_id`) claim found nothing, when that can be named. */
  async claimForSession(sessionId: string, bridgeToken: string, claimId: string, receiverGeneration?: string, informationalOnly = false, immediateOnly = false, explicitMessageId?: string, onBlocked?: (blocked: ExplicitClaimBlocker) => void, coordinationOnly = false): Promise<MessageDelivery | null> {
    const authenticated = await this.authenticateBridge(sessionId, bridgeToken);
    const addressId = authenticated.session.agentBusAddressId;
    if (!addressId) throw new ConflictError('Agent session has no messaging address', 'agent_messaging_address_missing');
    const owner = ownerRuntimeFor(this.db);
    if (explicitMessageId) {
      const options: OwnedClaimOptions = { targetAddressIds: [addressId], leaseOwner: `session:${sessionId}`, claimId, relayGeneration: null, skipReceiveCapable: false, receiverGeneration, informationalOnly, immediateOnly, deliveryTimingEnabled: receiverState(authenticated.session.receiver)?.delivery_timing_v1 === true, smartQueue: smartQueueAllowed(this.env, authenticated.host.id, authenticated.session.receiver), peerBatch: peerBatchAllowed(this.env, authenticated.session.receiver), explicitMessageId };
      const delivery = await claimOwnedDelivery(this.db, owner, this.keyring, options);
      const blocked = delivery || !onBlocked ? null : explicitClaimBlocker(owner.state.snapshot(), options);
      if (blocked) onBlocked!(blocked);
      return delivery;
    }
    return this.claimDelivery([addressId], `session:${sessionId}`, claimId, null, false, receiverGeneration, informationalOnly, smartQueueAllowed(this.env, authenticated.host.id, authenticated.session.receiver), peerBatchAllowed(this.env, authenticated.session.receiver), immediateOnly, receiverState(authenticated.session.receiver)?.delivery_timing_v1 === true, coordinationOnly);
  }

  /**
   * Report what is waiting without touching it.
   *
   * An interactive agent has no interrupt -- it exists only during a turn -- so
   * until something tells it otherwise, a queued message simply expires unread.
   * This is the ring. Two constraints follow from that job and neither is
   * negotiable:
   *
   * - It must work *before* the agent has ever bound receive-capable, because
   *   binding happens on the first `agent_listen` and the whole point is that
   *   the agent has not listened yet. So, unlike `claimForSession`, there is no
   *   `receiveHeartbeatAt` gate here.
   * - It must leave the queue exactly as it found it: no lease, no status
   *   transition, no attempt burned. Peeking is not claiming.
   *
   * Content is deliberately omitted. Hearing the phone ring is not answering
   * it, and handing the body over without a lease would tell the sender its
   * message went unread while the target had in fact read it.
   *
   * `missed` exists because expiry is otherwise entirely invisible: today an
   * unanswered message flips to `expired` and no one ever learns a call was
   * placed at all. Only calls count: expired server presence notices,
   * publications, digest roots and progress/notice-class updates are left out,
   * because the wrapper tells the operator "a peer tried to reach this session"
   * for every entry (feedback 903f1b88).
   */
  async peekMailbox(sessionId: string, bridgeToken: string): Promise<Record<string, unknown>> {
    const owner = ownerRuntimeFor(this.db);
    return peekOwnedMailbox(owner, sessionId, bridgeToken);
  }

  async registerRelay(
    host: Host,
    input: {
      username: string;
      instanceId: string;
      wrapperVersion: string;
      capabilities?: Record<string, unknown> | null;
    },
  ): Promise<Record<string, unknown>> {
    const owner=ownerRuntimeFor(this.db);return registerOwnedRelay(owner,host,input);
  }

  async heartbeatRelay(relayId: string, rawToken: string): Promise<Record<string, unknown>> {
    const owner=ownerRuntimeFor(this.db);return heartbeatOwnedRelay(owner,relayId,rawToken);
  }

  async stopRelay(relayId: string, rawToken: string): Promise<Record<string, unknown>> {
    const owner=ownerRuntimeFor(this.db);return stopOwnedRelay(owner,relayId,rawToken);
  }

  async claimForRelay(relayId: string, rawToken: string, claimId: string): Promise<MessageDelivery | null> {
    if (await relayIdleProof(this.db, relayId, rawToken)) return null;
    const targets = await this.relayClaimTargets(relayId, rawToken);
    if (!targets) return null;
    return await this.claimDelivery(targets.ids, `relay:${targets.relay.id}:${targets.relay.generation}`, claimId, targets.relay.generation, true);
  }

  /**
   * True exactly when `claimForRelay` would return null before claimDelivery. Same admission and the same errors in
   * the same order; it claims nothing, so concurrent waiters of one relay credential may share a true answer.
   */
  async relayIdle(relayId: string, rawToken: string): Promise<boolean> {
    const owner=ownerRuntimeFor(this.db);return ownedRelayTargets(owner,relayId,rawToken)===null;
  }

  private async relayClaimTargets(relayId: string, rawToken: string): Promise<{ relay: AgentBusRelay; ids: string[] } | null> {
    const owner=ownerRuntimeFor(this.db);return ownedRelayTargets(owner,relayId,rawToken);
  }

  async approveMessageFreshStart(messageId: string, version: number, reason: string, actor: string): Promise<Record<string, unknown>> {
    const id = normalizeUuid(messageId, 'message_id');
    const why = normalizeMessageBody(reason);
    if (Buffer.byteLength(why, 'utf8') > 500) throw new ValidationError('Reason exceeds 500 bytes');
    const owner = ownerRuntimeFor(this.db);
    const result = await approveOwnedFreshStart(owner, this.db, id, version, why, actor) as {grant: import('../control-plane/commands.js').Json};
    wsPublisher.publish('agent_messaging.message.changed', { message_id: id });
    return { grant: result.grant };
  }

  async discardMessageFreshStart(messageId: string, version: number, actor: string): Promise<Record<string, unknown>> {
    const id = normalizeUuid(messageId, 'message_id');
    const owner = ownerRuntimeFor(this.db);
    const result = await discardOwnedFreshStart(owner, this.db, id, version, actor) as Record<string, unknown>;
    wsPublisher.publish('agent_messaging.message.changed', { message_id: id });
    return result;
  }

  async renewSessionDelivery(sessionId: string, bridgeToken: string, messageId: string, claimId: string): Promise<Record<string, unknown>> {
    await this.authenticateBridge(sessionId, bridgeToken);
    return await this.renewDelivery(messageId, claimId, `session:${sessionId}`, null);
  }

  async renewRelayDelivery(relayId: string, rawToken: string, messageId: string, claimId: string): Promise<Record<string, unknown>> {
    const relay = await this.authenticateRelay(relayId, rawToken);
    return await this.renewDelivery(
      messageId,
      claimId,
      `relay:${relay.id}:${relay.generation}`,
      relay.generation,
    );
  }

  async acknowledgeSessionDelivery(
    sessionId: string,
    bridgeToken: string,
    messageId: string,
    input: { claimId: string; outcome: AgentMessagingOutcome; taskResult?: TaskResult; upstreamSessionId?: string | null; errorCode?: string | null; error?: string | null },
  ): Promise<Record<string, unknown>> {
    const authenticated = await this.authenticateBridge(sessionId, bridgeToken);
    return await this.acknowledgeDelivery(messageId, input, `session:${sessionId}`, null, authenticated.session.id);
  }

  async acknowledgeRelayDelivery(
    relayId: string,
    rawToken: string,
    messageId: string,
    input: { claimId: string; outcome: AgentMessagingOutcome; taskResult?: TaskResult; deliverySessionId?: string | null; upstreamSessionId?: string | null; errorCode?: string | null; error?: string | null },
  ): Promise<Record<string, unknown>> {
    const relay = await this.authenticateRelay(relayId, rawToken);
    return await this.acknowledgeDelivery(
      messageId,
      input,
      `relay:${relay.id}:${relay.generation}`,
      relay.generation,
      input.deliverySessionId ?? null,
    );
  }

  async replyFromRelayDelivery(
    relayId: string,
    rawToken: string,
    parentMessageId: string,
    input: {
      claimId: string;
      content: string;
      taskResult?: TaskResult;
      clientMessageId: string;
      deliverySessionId?: string | null;
      upstreamSessionId?: string | null;
    },
  ): Promise<Record<string, unknown>> {
    const owner = ownerRuntimeFor(this.db);
    return replyOwnedMessage(this.db, owner, this.keyring, {kind:'relay',id:relayId,token:rawToken}, parentMessageId, input);
  }

  async listAdminAddresses(): Promise<Record<string, unknown>> {
    return this.admin.listAdminAddresses();
  }

  async translateForHost(host: Host, value: string): Promise<Record<string, unknown>> {
    this.assertEligibleHost(host);
    if (!activeHostEngines(host.engines, await readFleetEngineState(this.db)).length)
      throw new ForbiddenError('Host engines are suspended', 'engine_disabled');
    return await this.translate(value);
  }

  /** Read-only host-scope inventory for an operator shell (host API key). */
  async listAddressesForHost(host: Host, filters: HostInventoryFilters = {}): Promise<Record<string, unknown>> {
    this.assertEligibleHost(host);
    return await listHostInventory(
      { db: this.db, presenceFreshSeconds: this.env.AGENT_PORTAL_HEARTBEAT_FRESH_SECONDS, },
      host,
      filters,
    );
  }

  async translate(value: string, sessionId?: string, bridgeToken?: string): Promise<Record<string, unknown>> {
    if (sessionId && bridgeToken) await this.authenticateBridge(sessionId, bridgeToken);
    const owner = ownerRuntimeFor(this.db);
    owner.assertOwner();
    const snapshot = owner.state.snapshot();
    requireOwnedMessaging(snapshot);
    const result = translateOwnedAgent(snapshot, value, nowIso());
    ownedAddress(snapshot, String(result.uuid));
    return result;
  }

  async self(sessionId: string, bridgeToken: string): Promise<Record<string, unknown>> {
    const owner=ownerRuntimeFor(this.db);return ownedSelf(owner,sessionId,bridgeToken);
  }

  async setAddressAlias(addressId: string, displayAlias: string | null): Promise<Record<string, unknown>> {
    return this.admin.setAddressAlias(addressId, displayAlias);
  }

  async setAddressEnabled(addressId: string, enabled: boolean): Promise<Record<string, unknown>> {
    return this.admin.setAddressEnabled(addressId, enabled);
  }

  async listAdminConversations(options: { status?: string; limit?: number } & AdminListFilters = {}): Promise<Record<string, unknown>> {
    return this.admin.listAdminConversations(options);
  }

  async listAdminMessages(options: { conversationId?: string; messageId?: string; status?: string; needs?: string; limit?: number } & AdminListFilters = {}): Promise<Record<string, unknown>> {
    return this.admin.listAdminMessages(options);
  }

  async readAdminMessages(options: { conversationId?: string; messageId?: string; status?: string; needs?: string; limit?: number } & AdminListFilters): Promise<Record<string, unknown>> {
    const read = await this.admin.readAdminMessages(options) as { messages: Array<Record<string, unknown> & { id: string }> };
    const ids = read.messages.map((message) => message.id);
    const reports = ids.length
      ? await this.db.select().from(agentTaskResults).where(inArray(agentTaskResults.messageId, ids)).orderBy(asc(agentTaskResults.createdAt))
      : [];
    const byMessage = new Map<string, Array<Record<string, unknown>>>();
    for (const r of reports) {
      const list = byMessage.get(r.messageId) ?? [];
      list.push({ claim_id: r.claimId, created_at: r.createdAt, task_result: taskResultSchema.parse(JSON.parse(decrypt(r.bodyEnc, this.keyring))) });
      byMessage.set(r.messageId, list);
    }
    return { messages: read.messages.map((message) => ({ ...message, task_results: byMessage.get(message.id) ?? [] })) };
  }

  async revealMessage(messageId: string): Promise<Record<string, unknown>> {
    const revealed = await this.admin.revealMessage(messageId);
    const results = await this.db.select().from(agentTaskResults).where(eq(agentTaskResults.messageId, normalizeUuid(messageId, 'message_id'))).orderBy(asc(agentTaskResults.createdAt));
    return { ...revealed, task_results: results.map(r => ({ claim_id: r.claimId, created_at: r.createdAt, task_result: taskResultSchema.parse(JSON.parse(decrypt(r.bodyEnc, this.keyring))) })) };
  }

  async adminCancelConversation(conversationId: string, reason?: string | null): Promise<Record<string, unknown>> {
    return this.admin.adminCancelConversation(conversationId, reason);
  }

  async redriveMessage(messageId: string): Promise<Record<string, unknown>> {
    return this.admin.redriveMessage(messageId);
  }


  private async claimDelivery(
    targetAddressIds: string[],
    leaseOwner: string,
    rawClaimId: string,
    relayGeneration: number | null,
    skipReceiveCapable: boolean,
    receiverGeneration?: string,
    informationalOnly = false,
    smartQueue = false,
    peerBatch = false,
    immediateOnly = false,
    deliveryTimingEnabled = false,
    coordinationOnly = false,
  ): Promise<MessageDelivery | null> {
    informationalOnly ||= immediateOnly;
    if (immediateOnly && !deliveryTimingEnabled) throw new ConflictError('Receiver does not support immediate delivery', 'delivery_timing_unsupported');
    const owner = ownerRuntimeFor(this.db);
    return claimOwnedDelivery(this.db, owner, this.keyring, { targetAddressIds, leaseOwner, claimId: rawClaimId, relayGeneration, skipReceiveCapable, receiverGeneration, informationalOnly: informationalOnly || immediateOnly, immediateOnly, coordinationOnly, deliveryTimingEnabled, smartQueue, peerBatch });
  }

  private async renewDelivery(
    messageId: string,
    rawClaimId: string,
    leaseOwner: string,
    relayGeneration: number | null,
  ): Promise<Record<string, unknown>> {
    const owner = ownerRuntimeFor(this.db);
    return renewOwnedDelivery(owner, messageId, rawClaimId, leaseOwner, relayGeneration);
  }

  private async acknowledgeDelivery(
    messageId: string,
    input: { claimId: string; outcome: AgentMessagingOutcome; taskResult?: TaskResult; upstreamSessionId?: string | null; errorCode?: string | null; error?: string | null },
    leaseOwner: string,
    relayGeneration: number | null,
    deliverySessionId: string | null,
  ): Promise<Record<string, unknown>> {
    const owner = ownerRuntimeFor(this.db);
    return acknowledgeOwnedDelivery(this.db, owner, this.keyring, messageId, input, leaseOwner, relayGeneration, deliverySessionId);
  }

  private async cancelConversationInternal(
    conversationId: string,
    canceledBy: string,
    reason: string,
    participantAddressId?: string,
    participantSessionId?: string,
  ): Promise<Record<string, unknown>> {
    const owner=ownerRuntimeFor(this.db);
    return await mutateOwnerState(owner,{kind:'messaging.conversation.cancel',payload:{conversationId,canceledBy,reason},authorize(snapshot){
      requireOwnedMessaging(snapshot);
      if(participantAddressId&&participantSessionId){const address=ownedAddress(snapshot,participantAddressId),session=snapshot.sessions.get(participantSessionId),conversation=snapshot.table('agentBusConversations').get(conversationId);if(!session||session.endedAt||address.currentSessionId!==session.id||address.bindingGeneration!==session.bindingGeneration||!conversation||!conversationIncludes(conversation,address.id))throw new NotFoundError('Conversation not found','agent_messaging_conversation_not_found');}
    },prepare:ctx=>JSON.parse(JSON.stringify(stageCancelOwnedConversation(ctx,{runtime:owner,keyring:this.keyring},conversationId,canceledBy,reason,nowIso())))}) as Record<string,unknown>;
  }

  async authenticateBridge(sessionId: string, rawToken: string, allowEnded = false): Promise<{ session: AgentSession; host: MessagingHost }> {
    const id = await this.normalizeEnabledUuid(sessionId, 'session_id');
    const owner = ownerRuntimeFor(this.db);
    owner.assertOwner();
    const current = ownedBridge(owner.state.snapshot(), id, rawToken, { allowEnded });
    setOwnerRequestPrincipal({ principal: `session:${id}`, revalidate(snapshot) {
      ownedBridge(snapshot, id, rawToken, { allowEnded, generation: current.session.bindingGeneration });
    } });
    return { session: current.session, host: current.host };
  }

  /** The enable check used to be its own statement before every bridge/relay read; it rides on that read now. */
  private async normalizeEnabledUuid(value: string, field: string): Promise<string> {
    try {
      return normalizeUuid(value, field);
    } catch (error) {
      await this.requireEnabled();
      throw error;
    }
  }

  /**
   * `requirePersistent` gates heartbeat and claim: a per-user relay resumes dormant agents headless, which is remote
   * execution and exists only on a persistent host (docs/host-runtime-policy.md); a host-daemon relay instead re-checks
   * the registration gate (daemonExecutionEnabled) unless it is draining. The host-daemon row rides on the
   * same query, so the hot polling path stays one statement. Stop, renew, reply and ack pass false so in-flight work
   * can finish and be recorded.
   */
  /**
   * `requirePersistent` gates heartbeat and claim: a per-user relay resumes dormant agents headless, which is remote
   * execution and exists only on a persistent host (docs/host-runtime-policy.md); a host-daemon relay instead re-checks
   * the registration gate unless it is draining. Stop, renew, reply and ack pass false so in-flight work can finish
   * and be recorded.
   */
  private async authenticateRelay(relayId: string, rawToken: string, requirePersistent = false): Promise<AgentBusRelay> {
    const id = await this.normalizeEnabledUuid(relayId, 'relay_id');
    const owner = ownerRuntimeFor(this.db);
    owner.assertOwner();
    const current = ownedRelay(owner.state.snapshot(), id, rawToken);
    if (requirePersistent) {
      const daemon = owner.state.snapshot().daemons.get(current.relay.hostId);
      if (jsonRecord(current.relay.capabilities)?.host_daemon === true) {
        if (!(daemon && daemonExecutionEnabled(daemon.settings)) && !(await this.daemonRelayDraining(current.relay.hostId))) throw new ForbiddenError('Daemon relay is not enabled');
      } else if (!(daemon && daemonResidentFor(daemon.settings, current.relay.username))) throw notPersistentRelay();
    }
    setOwnerRequestPrincipal({ principal: `relay:${id}:${current.relay.generation}`, revalidate(snapshot) {
      if (ownedRelay(snapshot, id, rawToken).relay.generation !== current.relay.generation)
        throw new ConflictError('Agent relay generation changed', 'agent_messaging_lease_lost');
    } });
    return current.relay;
  }

  /**
   * A daemon relay outside its registration gate (disabled, timed deadline passed, migration fence) keeps heartbeat
   * and claim only while accepted work drains: the wrapper runs every turn under the poll context that a heartbeat
   * or claim error cancels, and the 15-minute token must stay valid so the result can still be recorded. claimDelivery
   * hands such a relay no new work. Mirrors HostDaemonService.migration's readiness count.
   */
  private async daemonRelayDraining(hostId: number): Promise<boolean> {
    const owner = ownerRuntimeFor(this.db);
    owner.assertOwner();
    const snapshot = owner.state.snapshot(), work = snapshot.table('hostDaemonSessions').by('hostId', hostId);
    if (work.some(session => session.status === 'running' || session.status === 'stopping')) return true;
    return work.some(session => session.addressId && snapshot.messages.by('targetAddressId', session.addressId).some(message => ['leased', 'accepted'].includes(message.status)));
  }

  private async requireAddressLocked(db: AgentMessagingDb, id: string): Promise<AgentBusAddress> {
    const owner = ownerRuntimeFor(db);
    owner.assertOwner();
    const address = owner.state.snapshot().addresses.get(id);
    if (!address) throw new NotFoundError('Agent address not found', 'agent_messaging_address_not_found');
    return address;
  }

  private async assertAddressEligibleLocked(db: AgentMessagingDb, address: AgentBusAddress): Promise<void> {
    const owner = ownerRuntimeFor(db);
    owner.assertOwner(); ownedAddress(owner.state.snapshot(), address.id); return;
  }

  private assertEligibleHost(host: MessagingHost): void {
    if (!messagingHostEligible(host)) {
      throw new ForbiddenError(
        host.secure === 1
          ? 'Agent Messaging requires an active host'
          : 'Agent Messaging on an insecure host requires an open allowed window',
        host.secure === 1 ? 'agent_messaging_host_ineligible' : 'agent_messaging_insecure_window_closed',
      );
    }
  }

  private decodeContent(message: Pick<AgentBusMessage, 'contentEnc'>): string {
    return decrypt(message.contentEnc, this.keyring);
  }

  private async addressMap(ids: string[]): Promise<Map<string, AgentBusAddress>> {
    const owner = ownerRuntimeFor(this.db);
    owner.assertOwner(); const addresses = owner.state.snapshot().addresses; return new Map(ids.flatMap(id => { const row=addresses.get(id); return row?[[id,row] as const]:[]; }));
  }

  coordinationNoticeOwned(ctx: OwnerMutationContext, session: StateRow<'agentSessions'>, content: string, roomQuestion = false, clientMessageId?: string, noticeOptions: Omit<CoordinationNoticeOptions, 'roomQuestion' | 'clientMessageId'> = {}): string | undefined {
    return stageCoordinationNotice(ctx, this.keyring, session, content, { roomQuestion, clientMessageId, ...noticeOptions });
  }

  private async requireEnabled(): Promise<void> {
    if (!(await this.isEnabled())) throw new ServiceUnavailableError('Agent Messaging is disabled', 'agent_messaging_disabled');
  }

  private async requireEnabledLocked(db: AgentMessagingDb): Promise<void> {
    const owner = ownerRuntimeFor(db);
    owner.assertOwner(); requireOwnedMessaging(owner.state.snapshot()); return;
  }

}


export function createAgentMessagingService(db: Database, env: Env, keyring: Keyring): AgentMessagingService {
  return new AgentMessagingService(db, env, keyring);
}

function notPersistentRelay(): ServiceUnavailableError {
  return new ServiceUnavailableError('Agent relays run only on persistent hosts', 'agent_messaging_relay_not_persistent');
}
