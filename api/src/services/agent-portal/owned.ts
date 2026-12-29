import { isDeepStrictEqual } from 'node:util';
import { stageSupervisorArm } from '../agent-supervisor/arm.js';
import { acceptOwnedClaudeTurnProof } from '../../control-plane/state/receiver-turn-proof.js';
import { historyRetentionHours } from '../server-retention/policy.js';
import { recordMessagingRowChange } from '../../control-plane/state/messaging-totals.js';
import { randomBytes, randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import {
  agentSessions,
  agentEvents,
  agentMessages,
  agentPrompts,
  versions,
  type Host,
  type AgentSession,
  type AgentMessage,
} from '../../db/schema.js';
import type { Env } from '../../env.js';
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ServiceUnavailableError,
  UnauthorizedError,
  ValidationError,
} from '../../http/errors.js';
import { encrypt, decrypt } from '../../security/secret-box.js';
import type { Keyring } from '../../security/keyring.js';
import { nowIso, isoOffsetSeconds } from '../../util/timestamp.js';
import { isEngine } from '../../util/engine.js';
import { wsPublisher } from '../../ws/publisher.js';
import type { Json } from '../../control-plane/commands.js';
import type { StateRow } from '../../control-plane/state/catalog.js';
import type { OwnerStateSnapshot } from '../../control-plane/state/store.js';
import {
  addOwnerResponseProof,
  mutateOwnerState,
  type OwnerRuntime,
  type OwnerMutationContext,
} from '../../control-plane/state/runtime.js';
import { stageUpdate } from '../../control-plane/state/rows.js';
import { stagePortalEvent } from '../../control-plane/state/portal-events.js';
import {
  stagePortalSessionFinish,
  stageCancelSessionPending,
  stageUndeliveredNotice,
} from '../../control-plane/state/portal-lifecycle.js';
import { ownedEngineState, ownedMessagingHost } from '../../control-plane/state/messaging.js';
import { assertOwnedHousekeeping } from '../../control-plane/state/session-lifecycle.js';
import {
  ownedSessionAuthority,
  ownedReceiverReady,
  ownedReceiverView,
} from '../../control-plane/streams/receiver.js';
import { stageAttachmentLink } from '../../control-plane/streams/attachments.js';
import { ownerPresence } from '../../control-plane/presence.js';
import { ownedCredentialDeadline } from '../../control-plane/credentials.js';
import { acceptActivity, activityView, approvalWaitEnded, attentionApplies, attentionOpen, displayActivityView, type ActivityInput } from '../agent-activity.js';
import { hostAuthFingerprint, safeHashEqual } from '../agent-messaging/internals.js';
import { normalizeWorkspace } from '../agent-messaging/workspace.js';
import { namedSessionTitle } from '../agent-messaging/names.js';
import { receiverState } from '../agent-receiver-state.js';
import { assertHostEngineEnabled } from '../host-engine-policy.js';
import { isTruthyFlagValue } from '../settings.js';
import { ChatAttachments } from '../agent-chat/attachments.js';
import { chatMetadataSchema, validAnswer, type ChatMetadata } from '../agent-chat/contracts.js';
import {
  AGENT_EVENT_TYPES,
  AGENT_PORTAL_MAX_DELIVERY_ATTEMPTS,
  type PortalAckOutcome,
  AGENT_PORTAL_MAX_WAITING_MESSAGES,
  queuedMessageExpired,
  queueFullError,
  normalizeRequiredText,
  normalizeOptionalText,
  normalizeMessage,
  normalizeCloseNote,
  normalizeUuid,
  normalizeBridgeToken,
  comparableChatEvent,
  inlineChatEvent,
  normalizeEventId,
  normalizeEvent,
  messageView,
  closeState,
  backoffSeconds,
  type PortalActor,
  type RegisterAgentInput,
  type AgentEventInput,
  type EventTransactionOptions,
  type ClaimedMessage,
} from '../agent-portal.js';
import { deliveryTerminal, deliveryView, type TerminalReason } from './delivery-view.js';
import { readPortalEventBodies, readPortalNoticeBodies, readPortalPromptBodies } from './cold-content.js';
import { sha256Hex } from '../../security/hash.js';
import { runPortalAnswerHooks } from './answer-hooks.js';

const json = (value: unknown): Json => JSON.parse(JSON.stringify(value)) as Json;
const lost = () =>
  new ConflictError('Message is no longer owned by this delivery', 'agent_message_lease_lost');
/** Enqueue without an owning native instance: the agent is gone, not a lease race. */
const offline = () =>
  new ConflictError('The agent is offline. Messages cannot be queued for it.', 'agent_offline');
/**
 * Wakes the companion `agents` scope with a session hint, the admin console and
 * this session's idle receiver hold. Sent after the owner commit, never from `prepare`.
 */
/** Per owner runtime: the façade below is built per call (`closeEndedApproval`). */
const ATTENTION_APPROVALS = new WeakMap<OwnerRuntime, Map<string, { cursor: number; approvalId: string | null }>>();
const sessionChanged = (sessionId: string) =>
  wsPublisher.publish('agent_portal.sessions.changed', { session_id: sessionId });
/** Agent events that only add to the transcript; `addEvent` publishes no session change for them. */
const TRANSCRIPT_ONLY_EVENTS: readonly string[] = ['progress', 'terminal_block'];
/** Operator messages whose delivery the companion tracks (both write a `user_message`). */
const TRACKED_KINDS = ['message', 'answer'];
/** `deliveries` keeps terminal messages this long after their last change. */
const RECENT_DELIVERY_MS = 10 * 60_000;
const MAX_DELIVERIES = 50;
const NEEDS_SUMMARY_MAX = 200;
/** Plain, single-line and at most 200 characters, for `needs_operator.summary`. */
function plainSummary(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.replace(/\s+/gu, ' ').trim();
  if (!text) return null;
  const chars = [...text];
  return chars.length <= NEEDS_SUMMARY_MAX ? text : chars.slice(0, NEEDS_SUMMARY_MAX - 1).join('') + '…';
}
function enabled(snapshot: OwnerStateSnapshot): void {
  if (!isTruthyFlagValue(snapshot.setting('agent_portal_enabled'), false))
    throw new ServiceUnavailableError('Agent sessions are disabled', 'agent_portal_disabled');
}
function actor(snapshot: OwnerStateSnapshot, input: PortalActor) {
  const user = snapshot.table('adminUsers').get(input.user.id);
  if (!user) throw new NotFoundError('Admin user not found', 'admin_user_not_found');
  if (user.active !== 1) throw new ForbiddenError('Admin account is disabled', 'admin_disabled');
  return { id: user.id, displayName: user.name || user.username, accessLevel: user.accessLevel };
}
export function visiblePortalSession(snapshot: OwnerStateSnapshot, id: string) {
  const row = snapshot.sessions.get(id);
  if (
    !row ||
    (row.expiresAt &&
      row.expiresAt <= nowIso() &&
      !snapshot
        .table('agentChatNotices')
        .by('sessionId', id)
        .some((n) => !n.resolvedAt))
  )
    throw new NotFoundError('Agent session not found', 'agent_session_not_found');
  return row;
}
function live(session: Readonly<StateRow<'agentSessions'>>): void {
  if (session.endedAt || !['starting', 'active', 'waiting', 'offline'].includes(session.status))
    throw new ConflictError('Agent session is read-only', 'agent_session_finished');
}
function conversation(snapshot: OwnerStateSnapshot, id: string): string {
  return snapshot.table('hostDaemonPortalBindings').get(id)?.daemonSessionId ?? id;
}
function instance(
  runtime: OwnerRuntime,
  snapshot: OwnerStateSnapshot,
  session: Readonly<StateRow<'agentSessions'>>,
  ready = true,
): string {
  live(session);
  const native = snapshot.table('agentNativeControls').get(session.id);
  if (
    !native ||
    native.bindingGeneration !== session.bindingGeneration ||
    !['ready', 'requested', 'accepted'].includes(native.status)
  )
    throw lost();
  if (
    !ownerPresence(runtime)
      .session(session.id, session.bindingGeneration, 'session')
      .some((a) => a.scope.native_instance_id === native.instanceId)
  )
    throw lost();
  if (
    ready &&
    (session.receiver ? !ownedReceiverReady(runtime, session, 'portal') : session.relayEnabled !== 1)
  )
    throw notReady();
  return native.instanceId;
}
/** Runs an owning-instance check for enqueue, reporting a missing owner as `agent_offline`. */
function owning(check: () => unknown): void {
  try {
    check();
  } catch (error) {
    if (error instanceof ConflictError && error.code === 'agent_message_lease_lost') throw offline();
    throw error;
  }
}
const notReady = () =>
  new ConflictError('Agent is not listening for portal messages', 'agent_relay_not_ready');
/** The same readiness `instance(..., true)` enforces, without the native/presence proof. */
function portalListening(runtime: OwnerRuntime, session: Readonly<StateRow<'agentSessions'>>): boolean {
  return session.receiver ? ownedReceiverReady(runtime, session, 'portal') : session.relayEnabled === 1;
}
/**
 * A message may wait for a connected receiver that is merely not ready. A
 * failed or deliberately closed receiver refuses, and so does a session
 * without receiver state: there `relayEnabled = 0` means never polled, closed
 * and stopped alike, so it cannot be told apart from a deliberate close.
 */
function assertMessageHoldable(session: Readonly<StateRow<'agentSessions'>>): void {
  const state = receiverState(session.receiver);
  if (!state || state.failure || state.portal_closed) throw notReady();
}
/**
 * The question a plain operator message answers: the session's one open,
 * unexpired question that takes free text. A buttons-only question keeps its
 * buttons, and a message with a choice value or no text is never mapped
 * (operator decision 2026-12-13, feedback c9185295).
 */
function freeTextPrompt(
  snapshot: OwnerStateSnapshot,
  sessionId: string,
  text: string,
  metadata: ChatMetadata,
  now: string,
): Readonly<StateRow<'agentPrompts'>> | undefined {
  if (!text || metadata.choice_value !== undefined) return undefined;
  const open = snapshot
    .table('agentPrompts')
    .by('sessionId', sessionId)
    .filter((p) => p.status === 'open' && (!p.expiresAt || p.expiresAt > now));
  return open.length === 1 && validAnswer(open[0]!.answerMode ?? 'both', [], text) ? open[0] : undefined;
}
function releaseAnswer(
  ctx: OwnerMutationContext,
  row: Readonly<StateRow<'agentMessages'>>,
  now: string,
): void {
  if (row.kind !== 'answer' || !row.promptId) return;
  const prompt = ctx.draft.table('agentPrompts').get(row.promptId),
    session = ctx.draft.table('agentSessions').get(row.sessionId);
  if (!prompt || prompt.status !== 'answered' || prompt.answerMessageId !== row.messageId) return;
  const reopen = session && !session.endedAt && (!prompt.expiresAt || prompt.expiresAt > now);
  stageUpdate(ctx, 'agentPrompts', prompt.id, {
    status: reopen ? 'open' : 'expired',
    answeredByUserId: null,
    answerMessageId: null,
    answeredAt: null,
    expiresAt: reopen ? prompt.expiresAt : now,
    version: prompt.version + 1,
  });
}

/** Notice severities that block the agent (`severitySchema`: important < critical < blocker). */
const BLOCKING_SEVERITIES = ['blocker', 'critical'];
/**
 * What the operator is asked for, first match wins: an open question, a blocking
 * notice, then a plain attention event. A non-blocking (`important`) notice asks
 * for nothing: the only writer is task supervision reporting that it stopped
 * (`stageSupervisorAttention`), which stays in the timeline but offered the
 * operator no action and outlived its incident (operator decision 2026-12-01).
 * Attention that carries a severity is such a notice too and is ignored.
 */
export function needsOperator(
  prompt: { id: string; question: string; options: string[]; answer_mode: string; choices: Array<{ label: string }>; version: number; created_at: string } | null,
  notices: ReadonlyArray<{ severity: string; since: string; summary: unknown }>,
  attention: { since: string; summary: unknown; wait_reason?: 'approval' } | null,
) {
  if (prompt)
    return {
      kind: 'question' as const,
      since: prompt.created_at,
      summary: plainSummary(prompt.question),
      prompt_id: prompt.id,
      prompt_version: prompt.version,
      answer_mode: prompt.answer_mode,
      choices: prompt.choices.length ? prompt.choices.map((c) => c.label) : prompt.options,
    };
  const notice = notices.find((n) => BLOCKING_SEVERITIES.includes(n.severity));
  if (notice)
    return {
      kind: 'blocker' as const,
      since: notice.since,
      summary: plainSummary(notice.summary),
      severity: notice.severity,
    };
  if (attention && !(attention as { severity?: unknown }).severity)
    return {
      kind: 'attention' as const,
      since: attention.since,
      summary: plainSummary(attention.summary),
      ...(attention.wait_reason === 'approval' ? { wait_reason: attention.wait_reason } : {}),
    };
  return null;
}

/** How long an offered instruction waits for its acceptance before another claim of the session gets it. */
const OFFER_GRACE_MS = 30_000;
/** Portal metadata is owner RAM; only explicit message/event bodies read cold storage. */
export class OwnedPortal {
  constructor(
    readonly runtime: OwnerRuntime,
    readonly db: Database,
    readonly env: Env,
    readonly keyring: Keyring,
  ) {}
  /** The newest attention of a session and the approval wait it names, if any (`closeEndedApproval`). */
  private get attentionApprovals() {
    let cache = ATTENTION_APPROVALS.get(this.runtime);
    if (!cache) ATTENTION_APPROVALS.set(this.runtime, (cache = new Map()));
    return cache;
  }
  private snapshot() {
    this.runtime.assertOwner();
    return this.runtime.state.snapshot();
  }
  private encode(value: unknown) {
    return encrypt(JSON.stringify(value), this.keyring);
  }
  private decode<T>(value: string | null, fallback: T): T {
    try {
      return value ? (JSON.parse(decrypt(value, this.keyring)) as T) : fallback;
    } catch {
      return fallback;
    }
  }
  authority(snapshot: OwnerStateSnapshot, id: string, token: string, hostId?: number, allowEnded = false) {
    enabled(snapshot);
    const session = ownedSessionAuthority(snapshot, id, token, { allowEnded }).session;
    if (hostId !== undefined && session.hostId !== hostId)
      throw new ForbiddenError('Agent bridge belongs to a different host', 'agent_bridge_host_mismatch');
    addOwnerResponseProof('portal:' + id, (state) => {
      enabled(state);
      const current = ownedSessionAuthority(state, id, token, {
        allowEnded,
        bindingGeneration: session.bindingGeneration,
      }).session;
      if (hostId !== undefined && current.hostId !== hostId)
        throw new ForbiddenError('Agent bridge host changed');
    });
    return session;
  }
  authenticate(id: string, token: string, hostId?: number, allowEnded = false) {
    return this.authority(this.snapshot(), id, token, hostId, allowEnded);
  }
  health() {
    const s = this.snapshot(),
      messages = s.table('agentMessages').all();
    return {
      active_sessions: s.sessions.all().filter((row) => !row.endedAt).length,
      queued_messages: messages.filter((row) => ['queued', 'leased'].includes(row.status)).length,
      dead_messages: messages.filter((row) => row.status === 'dead').length,
    };
  }
  async setEnabled(value: boolean) {
    return mutateOwnerState(this.runtime, {
      kind: 'portal.enabled',
      payload: { enabled: value },
      prepare: (ctx) => {
        const now = nowIso(),
          previous = ctx.snapshot.settings.get('agent_portal_enabled');
        if (previous?.version === (value ? '1' : '0'))
          return { enabled: value, canceled: 0, revoked_sessions: 0 };
        const row = { name: 'agent_portal_enabled', version: value ? '1' : '0', updatedAt: now };
        ctx.draft.upsert('versions', row);
        ctx.write(async (tx) => {
          await tx
            .insert(versions)
            .values(row)
            .onDuplicateKeyUpdate({ set: { version: row.version, updatedAt: now } });
        });
        let canceled = 0;
        if (!value)
          for (const session of ctx.draft.table('agentSessions').all()) {
            canceled += ctx.draft
              .table('agentMessages')
              .by('sessionId', session.id)
              .filter((m) => m.status === 'queued').length;
            stageCancelSessionPending(ctx, session.id, now, this.keyring);
            if (session.relayEnabled)
              stageUpdate(ctx, 'agentSessions', session.id, {
                relayEnabled: 0,
                relayHeartbeatAt: null,
                updatedAt: now,
              });
          }
        return { enabled: value, canceled, revoked_sessions: 0 };
      },
    });
  }
  async register(host: Host, input: RegisterAgentInput) {
    if (!isTruthyFlagValue(this.snapshot().setting('agent_portal_enabled'))) return { enabled: false };
    const username = normalizeRequiredText(input.username, 'username', 255),
      cwd = normalizeRequiredText(input.cwd, 'cwd', 1024),
      workspace = normalizeWorkspace(input.workspace);
    if (!isEngine(input.engine)) throw new ValidationError('Invalid engine');
    const id = input.sessionId ? normalizeUuid(input.sessionId, 'session_id') : randomUUID(),
      token = input.bridgeToken
        ? normalizeBridgeToken(input.bridgeToken)
        : randomBytes(32).toString('base64url'),
      fingerprint = hostAuthFingerprint(host);
    const registered = await mutateOwnerState(this.runtime, {
      kind: 'portal.register',
      principal: `host:${host.id}`,
      payload: json({ ...input, sessionId: id, bridgeToken: sha256Hex(token) }),
      authorize: (s) => {
        enabled(s);
        const h = ownedMessagingHost(s, host.id);
        if (!safeHashEqual(h.authFingerprint, fingerprint))
          throw new UnauthorizedError('Host credential changed', 'agent_bridge_host_auth_changed');
        assertHostEngineEnabled(h, input.engine, ownedEngineState(s));
      },
      prepare: async (ctx) => {
        assertOwnedHousekeeping(ctx, host.id, input.engine);
        const now = nowIso(),
          expiresAt = isoOffsetSeconds(this.env.AGENT_PORTAL_BRIDGE_TTL_SECONDS),
          old = ctx.snapshot.sessions.get(id);
        if (old) {
          if (
            old.hostId !== host.id ||
            old.engine !== input.engine ||
            old.username !== username ||
            old.cwd !== cwd ||
            old.invocationKind !== input.invocationKind ||
            !safeHashEqual(old.bridgeTokenHash, sha256Hex(token))
          )
            throw new ConflictError('Agent session registration conflicts', 'agent_session_conflict');
          live(old);
          stageUpdate(ctx, 'agentSessions', id, {
            hostAuthFingerprint: fingerprint,
            bridgeExpiresAt: expiresAt,
            // Reconnects replay the wrapper's launch cwd, while context/update
            // may have explicitly moved this same lifecycle to a worktree.
            // Only fill a missing check-in; explicit moves own later changes.
            ...(input.workspace && !old.workspace ? { workspace } : {}),
            updatedAt: now,
          });
        } else {
          const row: AgentSession = {
            id,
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
            adapterProtocol: null,
            adapterCapabilities: null,
            receiveHeartbeatAt: null,
            receiver: null,
            bindingGeneration: 0,
            suspendAttachmentGeneration: null,
            suspendRecoveryUntil: null,
            hostAuthFingerprint: fingerprint,
            bridgeTokenHash: sha256Hex(token),
            bridgeExpiresAt: expiresAt,
            startedAt: now,
            heartbeatAt: now,
            endedAt: null,
            expiresAt: null,
            createdAt: now,
            updatedAt: now,
          };
          ctx.draft.upsert('agentSessions', row);
          ctx.write(async (tx) => {
            await tx.insert(agentSessions).values(row);
          });
          stagePortalEvent(ctx, {
            sessionId: id,
            clientEventId: 'server:started',
            eventType: input.resumed ? 'resumed' : 'started',
            source: 'bridge',
            payloadEnc: this.encode({ summary: input.resumed ? 'Agent resumed' : 'Agent started' }),
            createdAt: now,
          });
        }
        return { enabled: true, session_id: id, bridge_token: token, expires_at: expiresAt };
      },
    });
    sessionChanged(id);
    return registered;
  }
  async heartbeat(
    id: string,
    token: string,
    input: { status?: string; activeTurnId?: string | null; relayAction?: 'poll' | 'close' },
    hostId?: number,
  ) {
    const current = this.authenticate(id, token, hostId),
      requested = input.status?.trim().toLowerCase();
    const status =
      requested && ['starting', 'active', 'waiting', 'offline'].includes(requested)
        ? requested
        : current.status;
    const turn =
      input.activeTurnId === undefined
        ? current.activeTurnId
        : normalizeOptionalText(input.activeTurnId, 255);
    const relay = input.relayAction === 'close' ? 0 : input.relayAction === 'poll' ? 1 : current.relayEnabled;
    const changed = status !== current.status || turn !== current.activeTurnId || relay !== current.relayEnabled;
    if (changed)
      await mutateOwnerState(this.runtime, {
        kind: 'portal.state',
        payload: json({ id, input }),
        authorize: (s) => {
          this.authority(s, id, token, hostId);
        },
        prepare: (ctx) => {
          const session = ctx.snapshot.sessions.get(id)!,
            now = nowIso(),
            automatic = receiverState(session.receiver);
          const patch: Partial<AgentSession> = {
            status,
            activeTurnId: turn,
            relayEnabled: relay,
            updatedAt: now,
          };
          if (input.relayAction === 'close') {
            if (automatic)
              patch.receiver = {
                ...automatic,
                portal_closed: true,
                probes: Object.fromEntries(
                  Object.entries(automatic.probes).filter(([source]) => source !== 'portal'),
                ),
              };
            patch.relayHeartbeatAt = null;
            stageCancelSessionPending(ctx, id, now, this.keyring);
          }
          if (input.relayAction === 'poll' && automatic?.portal_closed)
            patch.receiver = {
              ...automatic,
              portal_closed: false,
              probes: { ...automatic.probes, portal: {} },
              failure: 'portal_reopened',
            };
          stageUpdate(ctx, 'agentSessions', id, patch);
          return null;
        },
      });
    if (changed) sessionChanged(id);
    return {
      enabled: true,
      expires_at: new Date(ownedCredentialDeadline(this.snapshot(), 'session', id)).toISOString(),
      status,
      relay_active: relay === 1,
    };
  }
  private activityConnected(session: Readonly<StateRow<'agentSessions'>>): boolean {
    const receiver = receiverState(session.receiver);
    return Boolean(
      receiver && !receiver.failure && !session.endedAt &&
        ownerPresence(this.runtime).hasReceiver(session.id, session.bindingGeneration, receiver.generation),
    );
  }
  async activity(id: string, token: string, input: ActivityInput) {
    const session = this.authenticate(id, token),
      next = acceptActivity(session, input, Date.now(), this.activityConnected(session));
    if (!next) return { accepted: false };
    const result = await mutateOwnerState(this.runtime, {
      kind: 'portal.activity',
      persistence: 'volatile',
      payload: json({ id, input }),
      authorize: (s) => {
        this.authority(s, id, token);
        acceptOwnedClaudeTurnProof(this.runtime, s.sessions.get(id)!, input.turn_proof);
      },
      prepare: (ctx) => {
        const current = ctx.snapshot.sessions.get(id)!;
        const turnProof = acceptOwnedClaudeTurnProof(this.runtime, current, input.turn_proof);
        const value = acceptActivity(current, input, Date.now(), this.activityConnected(current));
        if (!value) return { accepted: false };
        stageUpdate(ctx, 'agentSessions', id, { activity: { ...value, ...(turnProof ? { turn_proof: turnProof } : {}) } });
        return { accepted: true };
      },
    });
    if ((result as { accepted?: boolean } | null)?.accepted && approvalWaitEnded(input, null)) await this.closeEndedApproval(id, input);
    return result;
  }

  /**
   * Closes a terminal-approval attention for good once accepted activity shows
   * its wait is over, so a later report of the same wait (an older cxx whose
   * broker kept it) cannot bring it back, and every reader agrees with the
   * conversation. Only positive evidence closes: an unknown, expired or
   * disconnected report says nothing about the wait.
   */
  private async closeEndedApproval(id: string, input: ActivityInput) {
    const session = this.snapshot().sessions.get(id);
    if (!session || session.endedAt || session.portalAttentionCursor <= session.portalAttentionClosedCursor) return;
    const cursor = session.portalAttentionCursor;
    let known = this.attentionApprovals.get(id);
    if (known?.cursor !== cursor) {
      // Activity is reported often; read each attention's body once.
      const [row] = await readPortalEventBodies(this.db, this.snapshot(), [cursor]);
      const payload = row ? this.decode<Record<string, unknown>>(row.payloadEnc, {}) : {};
      known = { cursor, approvalId: payload.wait_reason === 'approval' && typeof payload.approval_id === 'string' ? payload.approval_id : null };
      if (this.attentionApprovals.size >= 10_000) this.attentionApprovals.clear();
      this.attentionApprovals.set(id, known);
    }
    const approvalId = known.approvalId;
    if (!approvalId || !approvalWaitEnded(input, approvalId)) return;
    const closed = await mutateOwnerState(this.runtime, {
      kind: 'portal.approval-ended',
      payload: json({ id, cursor, approval_id: approvalId }),
      prepare: (ctx) => {
        const current = ctx.snapshot.sessions.get(id);
        // Another attention, a resolution or a close came first.
        if (!current || current.endedAt || current.portalAttentionCursor !== cursor || cursor <= current.portalAttentionClosedCursor)
          return false;
        stagePortalEvent(ctx, {
          sessionId: id,
          clientEventId: `approval-ended:${approvalId}`,
          eventType: 'attention_resolved',
          source: 'server',
          payloadEnc: this.encode({ summary: 'The terminal approval wait ended.' }),
          createdAt: nowIso(),
        }, { once: true });
        return true;
      },
    });
    if (closed) sessionChanged(id);
    this.attentionApprovals.delete(id);
  }
  async addEvent(
    id: string,
    original: AgentEventInput,
    options: EventTransactionOptions = {},
    admin?: PortalActor,
  ) {
    const input = inlineChatEvent(original);
    if (!(AGENT_EVENT_TYPES as readonly string[]).includes(input.type))
      throw new ValidationError('Unsupported agent event type');
    const eventId = normalizeEventId(input.clientEventId),
      normalized = normalizeEvent(input.type, input.payload ?? {});
    if (normalized.prompt) {
      normalized.payload.prompt_id = normalized.prompt.id;
      normalized.payload.prompt_version = 1;
    }
    const authorize = (s: OwnerStateSnapshot) => {
      enabled(s);
      if (admin) actor(s, admin);
      return options.bridge
        ? this.authority(s, id, options.bridge.token, options.bridge.hostId, options.bridge.allowEnded)
        : visiblePortalSession(s, id);
    };
    const result = await mutateOwnerState(this.runtime, {
      kind: 'portal.event',
      responseAuthorization: options.terminal ? 'commit' : undefined,
      principal: admin ? `admin:${admin.user.id}` : `portal:${id}`,
      id: eventId,
      payload: json({ id, input: original, terminal: options.terminal ?? null }),
      authorize: (s) => {
        authorize(s);
      },
      prepare: async (ctx) => {
        const session = authorize(ctx.snapshot),
          now = nowIso();
        if (options.terminal && session.endedAt && session.status !== options.terminal.status)
          throw new ConflictError('Session ended with another status', 'agent_session_finished');
        if (input.type === 'session_named') {
          if (
            normalized.payload.native_session_id !== undefined &&
            normalized.payload.native_session_id !== session.upstreamSessionId
          )
            throw new ConflictError('Native session changed before naming', 'agent_session_name_stale');
          normalized.payload.native_session_id = session.upstreamSessionId;
        }
        // Explicit legacy idempotency/history lookup; never a background probe.
        const [existing] = await this.db
          .select()
          .from(agentEvents)
          .where(and(eq(agentEvents.sessionId, id), eq(agentEvents.clientEventId, eventId)))
          .limit(1);
        if (existing) {
          const payload = this.decode<Record<string, unknown>>(existing.payloadEnc, {});
          const comparable = comparableChatEvent(existing.eventType, payload, input);
          if (
            comparable.type !== input.type ||
            existing.source !== input.source ||
            !isDeepStrictEqual(comparable.payload, normalized.payload)
          )
            throw new ConflictError(
              'Event ID was already used for another event',
              'client_event_id_conflict',
            );
          return json({
            cursor: existing.id,
            session_id: id,
            type: existing.eventType,
            source: existing.source,
            payload,
            created_at: existing.createdAt,
          });
        }
        if (
          input.type === 'session_named' &&
          normalized.payload.only_if_missing === true &&
          session.taskTitle &&
          session.taskTitleNativeId === session.upstreamSessionId
        ) {
          const [named] = await this.db
            .select()
            .from(agentEvents)
            .where(eq(agentEvents.id, session.taskTitleEventId!))
            .limit(1);
          if (named)
            return json({
              cursor: named.id,
              session_id: id,
              type: named.eventType,
              source: named.source,
              payload: this.decode(named.payloadEnc, {}),
              created_at: named.createdAt,
            });
        }
        if (input.type === 'attention' && normalized.payload.wait_reason === 'approval' &&
          !attentionApplies(normalized.payload, session.activity, activityView(session, Date.now(), false, this.activityConnected(session))))
          throw new ConflictError('Terminal approval is no longer pending', 'approval_wait_changed');
        if (input.type === 'message_read' || input.type === 'message_processing') {
          const message = ctx.snapshot
            .table('agentMessages')
            .by('messageId', normalizeUuid(normalized.payload.message_id, 'message_id'))[0];
          if (
            !message ||
            message.sessionId !== id ||
            message.status !== 'accepted' ||
            !message.upstreamId ||
            session.activeTurnId !== message.upstreamId
          )
            throw new ConflictError(
              'Message is not current accepted instruction',
              'agent_message_not_active',
            );
          // Receipts stamp once; a repeated receipt keeps the first time.
          const field = input.type === 'message_read' ? 'readAt' : 'processingAt';
          if (!message[field]) stageUpdate(ctx, 'agentMessages', message.id, { [field]: now, updatedAt: now });
        }
        if (input.type === 'assistant_message' || input.type === 'waiting_input') {
          // The reply names its instruction (`agent_receiver_reply`), or answers the active turn.
          const named =
            typeof normalized.payload.message_id === 'string'
              ? ctx.draft.table('agentMessages').by('messageId', normalized.payload.message_id)[0]
              : undefined;
          const target =
            named?.sessionId === id
              ? named
              : session.activeTurnId
                ? ctx.draft
                    .table('agentMessages')
                    .by('sessionId', id)
                    .filter((m) => m.status === 'accepted' && m.upstreamId === session.activeTurnId)
                    .sort((a, b) => b.id - a.id)[0]
                : undefined;
          if (target && target.status === 'accepted' && TRACKED_KINDS.includes(target.kind) && !target.repliedAt)
            stageUpdate(ctx, 'agentMessages', target.id, { repliedAt: now, updatedAt: now });
        }
        if (normalized.prompt) {
          for (const old of ctx.draft.table('agentPrompts').by('sessionId', id))
            if (old.status === 'open')
              stageUpdate(ctx, 'agentPrompts', old.id, {
                status: 'expired',
                expiresAt: now,
                version: old.version + 1,
              });
          const p = normalized.prompt,
            row: typeof agentPrompts.$inferSelect = {
              id: p.id,
              sessionId: id,
              eventId: null,
              questionEnc: encrypt(p.question, this.keyring),
              optionsEnc: p.options.length ? this.encode(p.options) : null,
              answerMode: p.answerMode,
              choicesEnc: this.encode(p.choices),
              status: 'open',
              answeredByUserId: null,
              answerMessageId: null,
              version: 1,
              createdAt: now,
              answeredAt: null,
              expiresAt: p.expiresAt,
            };
          if (ctx.snapshot.table('agentPrompts').has(p.id))
            throw new ConflictError('Prompt ID already exists');
          ctx.draft.upsert('agentPrompts', row);
          ctx.write(async (tx) => {
            await tx.insert(agentPrompts).values(row);
          });
        }
        if (input.type === 'assistant_message' || input.type === 'waiting_input')
          stageAttachmentLink(
            ctx,
            id,
            chatMetadataSchema.parse({
              attachments: normalized.payload.attachments,
              reply_to: normalized.payload.reply_to,
            }),
            new ChatAttachments(this.db, this.keyring, this.env.DATA_ROOT ?? 'storage').limits()
              .max_total_bytes,
            `agent:${id}`,
          );
        const inserted = stagePortalEvent(ctx, {
          sessionId: id,
          clientEventId: eventId,
          eventType: input.type,
          source: input.source,
          payloadEnc: this.encode(normalized.payload),
          createdAt: now,
        });
        if (input.type === 'attention_resolved' && normalized.payload.notice_id) {
          const target = ctx.draft.table('agentChatNotices').get(String(normalized.payload.notice_id));
          if (!target || conversation(ctx.snapshot, target.sessionId) !== conversation(ctx.snapshot, id))
            throw new NotFoundError('Notice not found');
          stageUpdate(ctx, 'agentChatNotices', target.id, { resolvedAt: now });
          for (const sessionId of new Set([target.sessionId, id])) {
            const retained = ctx.draft.table('agentSessions').get(sessionId);
            if (retained?.expiresAt && retained.expiresAt <= now)
              stageUpdate(ctx, 'agentSessions', sessionId, {
                expiresAt: isoOffsetSeconds(
                  historyRetentionHours(
                    this.runtime.state.snapshot(),
                    this.env.AGENT_PORTAL_RETENTION_HOURS,
                  ) * 3600,
                ),
              });
          }
        }
        if (normalized.prompt)
          ctx.write(async (tx) => {
            await tx
              .update(agentPrompts)
              .set({ eventId: inserted.id })
              .where(eq(agentPrompts.id, normalized.prompt!.id));
            const p = ctx.draft.table('agentPrompts').get(normalized.prompt!.id)!;
            ctx.draft.upsert('agentPrompts', { ...p, eventId: inserted.id });
          });
        if (input.type === 'session_named')
          ctx.write(async () => {
            const current = ctx.draft.table('agentSessions').get(id)!;
            ctx.draft.upsert('agentSessions', {
              ...current,
              taskTitle: String(normalized.payload.name).slice(0, 160),
              taskTitleNativeId: session.upstreamSessionId,
              taskTitleEventId: inserted.id,
            });
          });
        if (options.terminal && !session.endedAt && ['capacity','crash','hang'].includes(options.terminal.watchdogFailure??(options.terminal.status==='failed'?'crash':'')))stageSupervisorArm(ctx,session,this.keyring,now);
        if (options.terminal && !session.endedAt)
          stagePortalSessionFinish(
            ctx,
            session,
            options.terminal.status,
            options.terminal.expiresAt,
            now,
            this.keyring,
            options.terminal.watchdogFailure,
          );
        else if (
          !session.endedAt &&
          ['waiting_input', 'assistant_message', 'message_accepted'].includes(input.type)
        )
          stageUpdate(ctx, 'agentSessions', id, {
            status: input.type === 'waiting_input' ? 'waiting' : 'active',
            updatedAt: now,
          });
        return () =>
          json({
            cursor: inserted.id,
            session_id: id,
            type: input.type,
            source: input.source,
            payload: normalized.payload,
            created_at: now,
          });
      },
    });
    // Pure transcript events (progress, terminal output) change no delivery, prompt,
    // notice or session state, and the companion hint comes from the event cursor
    // (`portalEventsAdvanced`). Publishing them would end this session's idle receiver
    // hold, schedule a coordination tick and wake the companion `rooms` scope per event.
    if (options.terminal || !TRANSCRIPT_ONLY_EVENTS.includes(input.type)) sessionChanged(id);
    return result;
  }
  async enqueue(
    admin: PortalActor,
    input: {
      sessionId: string;
      clientMessageId: string;
      content?: string;
      answer?: string;
      note?: string;
      promptId?: string;
      version?: number;
      metadata?: ChatMetadata;
      /** Never the answer to an open question, whatever it says. */
      standalone?: boolean;
    },
    kind: 'message' | 'answer' | 'close',
  ) {
    const metadata = chatMetadataSchema.parse(input.metadata ?? {}),
      raw = kind === 'answer' ? input.answer : input.content;
    const text =
      kind === 'close'
        ? normalizeCloseNote(input.note)
        : metadata.attachments?.length && !raw?.trim()
          ? ''
          : normalizeMessage(raw);
    const clientId = normalizeUuid(input.clientMessageId, 'client_message_id'),
      id = randomUUID();
    const authorize = (s: OwnerStateSnapshot) => {
      enabled(s);
      actor(s, admin);
      return visiblePortalSession(s, input.sessionId);
    };
    const afterCommit: Array<() => void> = [];
    const reply = await mutateOwnerState(this.runtime, {
      kind: 'portal.enqueue',
      principal: `admin:${admin.user.id}`,
      id: clientId,
      payload: json({ sessionId: input.sessionId, kind, text, promptId: input.promptId ?? null, metadata }),
      authorize: (s) => {
        authorize(s);
      },
      prepare: async (ctx) => {
        const session = authorize(ctx.snapshot),
          user = actor(ctx.snapshot, admin),
          now = nowIso();
        const [old] = await this.db
          .select()
          .from(agentMessages)
          .where(
            and(eq(agentMessages.sessionId, input.sessionId), eq(agentMessages.clientMessageId, clientId)),
          )
          .limit(1);
        if (old) {
          // A plain message stored as the answer to the open question replays as that answer.
          const answered = kind === 'message' && !input.promptId && old.kind === 'answer' && old.promptId !== null;
          if (
            old.adminUserId !== user.id ||
            (!answered && (old.kind !== kind || old.promptId !== (input.promptId ?? null))) ||
            decrypt(old.contentEnc, this.keyring) !== text ||
            JSON.stringify(this.decode(old.metadataEnc, {})) !== JSON.stringify(metadata)
          )
            throw new ConflictError(
              'Message ID already used for different content',
              'client_message_id_conflict',
            );
          return json(this.enqueuedView(old, session.closeRequestedAt));
        }
        live(session);
        if (kind === 'message') {
          owning(() => instance(this.runtime, ctx.snapshot, session, false));
          this.expireQueued(ctx, session.id, now);
          if (!portalListening(this.runtime, session)) {
            assertMessageHoldable(session);
            const waiting = ctx.draft
              .table('agentMessages')
              .by('sessionId', session.id)
              .filter((m) => TRACKED_KINDS.includes(m.kind) && ['queued', 'leased'].includes(m.status)).length;
            if (waiting >= AGENT_PORTAL_MAX_WAITING_MESSAGES) throw queueFullError();
          }
        } else owning(() => instance(this.runtime, ctx.snapshot, session));
        let answerPrompt: Readonly<StateRow<'agentPrompts'>> | undefined;
        let rowKind = kind,
          promptId = input.promptId ?? null;
        if (kind === 'message') {
          // The message stays as written and is delivered as the question's answer. The draft
          // includes a question the expiry sweep above just reopened.
          answerPrompt = input.standalone ? undefined : freeTextPrompt(ctx.draft.view(), session.id, text, metadata, now);
          if (answerPrompt) {
            rowKind = 'answer';
            promptId = answerPrompt.id;
          }
        }
        if (kind === 'answer') {
          const prompt = ctx.snapshot.table('agentPrompts').get(input.promptId!);
          if (!prompt || prompt.sessionId !== input.sessionId)
            throw new NotFoundError('Prompt not found', 'agent_prompt_not_found');
          if (prompt.status !== 'open')
            throw new ConflictError('Prompt was already answered', 'already_answered', {
              answered_by_user_id: prompt.answeredByUserId,
              answered_at: prompt.answeredAt,
            });
          if (input.version !== undefined && input.version !== prompt.version)
            throw new ConflictError('Prompt version changed', 'prompt_version_conflict', {
              current_version: prompt.version,
            });
          if (prompt.expiresAt && prompt.expiresAt <= now) throw new ConflictError('Question expired');
          const [body] = await this.db
            .select()
            .from(agentPrompts)
            .where(eq(agentPrompts.id, prompt.id))
            .limit(1);
          if (!body) throw new NotFoundError('Prompt not found');
          const choices = body.choicesEnc
            ? this.decode<Array<{ label: string; value: string }>>(body.choicesEnc, [])
            : this.decode<string[]>(body.optionsEnc, []).map((value) => ({ label: value, value }));
          if (!validAnswer(prompt.answerMode ?? 'both', choices, text, metadata.choice_value))
            throw new ValidationError('Answer is not allowed for this question');
          answerPrompt = prompt;
        }
        // A module that owns the question stores its meaning of the answer in this command.
        if (answerPrompt)
          afterCommit.push(
            ...runPortalAnswerHooks({
              ctx,
              prompt: answerPrompt,
              session,
              text,
              choiceValue: metadata.choice_value,
              user: { id: user.id, name: user.displayName, accessLevel: user.accessLevel },
              deps: { db: this.db, keyring: this.keyring, publicBaseUrl: this.env.PUBLIC_BASE_URL },
            }),
          );
        stageAttachmentLink(
          ctx,
          input.sessionId,
          metadata,
          new ChatAttachments(this.db, this.keyring, this.env.DATA_ROOT ?? 'storage').limits()
            .max_total_bytes,
          `admin:${user.id}`,
        );
        const row: AgentMessage = {
          id: 0,
          messageId: id,
          sessionId: input.sessionId,
          portalUserId: null,
          adminUserId: user.id,
          kind: rowKind,
          promptId,
          clientMessageId: clientId,
          contentEnc: encrypt(text, this.keyring),
          metadataEnc: this.encode(metadata),
          status: 'queued',
          ownershipMode: 'connection',
          ownerInstanceId: null,
          ownerBindingGeneration: null,
          attempts: 0,
          nextAttemptAt: now,
          leaseOwner: null,
          leaseUntil: null,
          upstreamId: null,
          lastError: null,
          acceptedAt: null,
          canceledAt: null,
          readAt: null,
          processingAt: null,
          repliedAt: null,
          terminalReason: null,
          createdAt: now,
          updatedAt: now,
        };
        ctx.write(async (tx) => {
          const { id: _id, ...values } = row;
          const [result] = await tx.insert(agentMessages).values(values);
          row.id = Number(result.insertId);
          recordMessagingRowChange(ctx.draft, 'agentMessages', null, row);
          ctx.draft.upsert('agentMessages', row);
        });
        if (answerPrompt)
          stageUpdate(ctx, 'agentPrompts', answerPrompt.id, {
            status: 'answered',
            answeredByUserId: user.id,
            answerMessageId: id,
            answeredAt: now,
            version: answerPrompt.version + 1,
          });
        const requestedAt = kind === 'close' ? (session.closeRequestedAt ?? now) : session.closeRequestedAt;
        if (kind === 'close')
          stageUpdate(ctx, 'agentSessions', session.id, { closeRequestedAt: requestedAt, updatedAt: now });
        const payload =
          kind === 'close'
            ? { message_id: id, summary: text, author: user.displayName, delivery_status: 'queued' }
            : {
                message_id: id,
                ...(promptId ? { prompt_id: promptId } : {}),
                text,
                ...metadata,
                author: user.displayName,
                delivery_status: 'queued',
              };
        stagePortalEvent(ctx, {
          sessionId: session.id,
          clientEventId: `portal:${kind === 'close' ? 'close' : 'message'}:${id}`,
          eventType: kind === 'close' ? 'close_requested' : 'user_message',
          source: 'portal',
          payloadEnc: this.encode(payload),
          createdAt: now,
        });
        return () => json(this.enqueuedView(row, requestedAt));
      },
    });
    for (const done of afterCommit) {
      try {
        done();
      } catch {
        /* publishing is best effort after the commit */
      }
    }
    const snapshot = this.snapshot(),
      current = snapshot.table('agentMessages').by('messageId', String((reply as Record<string, Json>).message_id))[0],
      session = snapshot.sessions.get(input.sessionId);
    sessionChanged(input.sessionId);
    const view = (
      current ? this.enqueuedView(current, session?.closeRequestedAt ?? null) : reply
    ) as Record<string, unknown>;
    // Derived at response time, so receipt replays report the current wait and
    // delivery; the stored idempotency receipt never carries either.
    const delivery = current && session && kind !== 'close' ? { delivery: this.delivery(current, session) } : {};
    if (kind !== 'message') return { ...view, ...delivery };
    return {
      ...view,
      waiting_for_receiver:
        view.status === 'queued' && !(session && portalListening(this.runtime, session)),
      ...delivery,
    };
  }
  /** The S6 delivery object of one message row, from owner RAM only. */
  private delivery(row: Readonly<StateRow<'agentMessages'>>, session: Readonly<StateRow<'agentSessions'>>) {
    return deliveryView(row, { activeTurnId: session.activeTurnId, listening: portalListening(this.runtime, session) });
  }
  /**
   * Delivery of the session's operator messages that can still change, or changed in
   * the last ten minutes, newest first and at most 50: receipts outside an events page.
   */
  deliveries(sessionId: string, at = Date.now()) {
    const snapshot = this.snapshot(),
      session = visiblePortalSession(snapshot, sessionId),
      since = new Date(at - RECENT_DELIVERY_MS).toISOString();
    return snapshot
      .table('agentMessages')
      .by('sessionId', sessionId)
      .filter((m) => TRACKED_KINDS.includes(m.kind))
      .sort((a, b) => b.id - a.id)
      .map((m) => ({ row: m, delivery: this.delivery(m, session) }))
      .filter(
        ({ row, delivery }) =>
          row.updatedAt >= since ||
          // Accepted messages advance only while they are the active turn.
          (!deliveryTerminal(delivery) && (row.status !== 'accepted' || row.upstreamId === session.activeTurnId)),
      )
      .slice(0, MAX_DELIVERIES)
      .map(({ row, delivery }) => ({ message_id: row.messageId, client_message_id: row.clientMessageId, delivery }));
  }
  /** `user_message` events gain the message's `client_message_id` and current `delivery` (never stored). */
  decorateEvents<T extends { type?: unknown; payload: Record<string, unknown> }>(sessionId: string, events: T[]): T[] {
    const snapshot = this.snapshot(),
      session = snapshot.sessions.get(sessionId);
    if (!session) return events;
    return events.map((event) => {
      const messageId = event.payload.message_id;
      if (event.type !== 'user_message' || typeof messageId !== 'string') return event;
      const row = snapshot.table('agentMessages').by('messageId', messageId)[0];
      if (!row || row.sessionId !== sessionId) return event;
      return {
        ...event,
        payload: { ...event.payload, client_message_id: row.clientMessageId, delivery: this.delivery(row, session) },
      };
    });
  }
  /** Lazy TTL sweep for one session; claim applies the same rule while delivering. */
  private expireQueued(ctx: OwnerMutationContext, sessionId: string, now: string): void {
    for (const row of ctx.draft.table('agentMessages').by('sessionId', sessionId)) {
      if (!queuedMessageExpired(row, Date.parse(now))) continue;
      stageUpdate(ctx, 'agentMessages', row.id, {
        status: 'canceled',
        canceledAt: now,
        leaseOwner: null,
        leaseUntil: null,
        terminalReason: 'expired',
        updatedAt: now,
      });
      // An expired answer reopens its question, as withdrawing it does.
      releaseAnswer(ctx, row, now);
      stageUndeliveredNotice(ctx, row, now, this.keyring, 'expired');
    }
  }
  /** Operator withdrawal of a message or answer nobody has been offered yet. */
  async cancelMessage(admin: PortalActor, input: { sessionId: string; messageId: string }) {
    const messageId = normalizeUuid(input.messageId, 'message_id');
    const find = (s: OwnerStateSnapshot) => {
      enabled(s);
      actor(s, admin);
      visiblePortalSession(s, input.sessionId);
      const row = s.table('agentMessages').by('messageId', messageId)[0];
      if (!row || row.sessionId !== input.sessionId)
        throw new NotFoundError('Message not found', 'agent_message_not_found');
      return row;
    };
    const current = find(this.snapshot());
    if (current.status === 'canceled') return { ...messageView(current as AgentMessage), already_canceled: true };
    await mutateOwnerState(this.runtime, {
      kind: 'portal.message-cancel',
      principal: `admin:${admin.user.id}`,
      payload: json({ sessionId: input.sessionId, messageId }),
      authorize: (s) => {
        find(s);
      },
      prepare: (ctx) => {
        const row = find(ctx.draft.view()),
          user = actor(ctx.snapshot, admin),
          now = nowIso();
        if (row.status === 'canceled') return null;
        if (row.status !== 'queued' || !TRACKED_KINDS.includes(row.kind))
          throw new ConflictError('Message can no longer be canceled', 'agent_message_not_cancelable', {
            status: row.status,
            kind: row.kind,
          });
        stageUpdate(ctx, 'agentMessages', row.id, {
          status: 'canceled',
          canceledAt: now,
          leaseOwner: null,
          leaseUntil: null,
          terminalReason: 'withdrawn',
          updatedAt: now,
        });
        // A withdrawn answer (also a message that answered the open question) reopens it.
        releaseAnswer(ctx, row, now);
        stagePortalEvent(ctx, {
          sessionId: row.sessionId,
          clientEventId: `portal:message-cancel:${row.messageId}`,
          eventType: 'message_canceled',
          source: 'portal',
          payloadEnc: this.encode({
            message_id: row.messageId,
            summary: `Canceled by ${user.displayName} before delivery.`,
            delivery_status: 'canceled',
            author: user.displayName,
            canceled_by: 'operator',
            reason: 'withdrawn',
          }),
          createdAt: now,
        });
        return null;
      },
    });
    sessionChanged(input.sessionId);
    const after = find(this.snapshot());
    return { ...messageView(after as AgentMessage), already_canceled: false };
  }
  private enqueuedView(row: Readonly<StateRow<'agentMessages'>> | AgentMessage, requestedAt: string | null) {
    const view = messageView(row as AgentMessage);
    return row.kind === 'close'
      ? {
          ...view,
          close_requested_at: requestedAt ?? row.createdAt,
          close: { requested_at: requestedAt ?? row.createdAt, state: closeState(row.status) },
        }
      : view;
  }
  async forceClose(admin: PortalActor, input: { sessionId: string; clientMessageId: string; note?: string }) {
    const note = normalizeCloseNote(input.note),
      clientId = normalizeUuid(input.clientMessageId, 'client_message_id');
    const result = await mutateOwnerState(this.runtime, {
      kind: 'portal.force-close',
      principal: `admin:${admin.user.id}`,
      id: clientId,
      payload: json({ id: input.sessionId, note }),
      authorize: (s) => {
        enabled(s);
        actor(s, admin);
        visiblePortalSession(s, input.sessionId);
      },
      prepare: (ctx) => {
        const session = visiblePortalSession(ctx.snapshot, input.sessionId),
          user = actor(ctx.snapshot, admin);
        if (session.endedAt)
          return {
            forced: false,
            already_ended: true,
            status: session.status,
            ended_at: session.endedAt,
            expires_at: session.expiresAt,
          };
        const now = nowIso(),
          expires = isoOffsetSeconds(
            historyRetentionHours(this.runtime.state.snapshot(), this.env.AGENT_PORTAL_RETENTION_HOURS) *
              3600,
          );
        stagePortalEvent(ctx, {
          sessionId: session.id,
          clientEventId: `portal:close-force:${clientId}`,
          eventType: 'close_requested',
          source: 'portal',
          payloadEnc: this.encode({ summary: note, author: user.displayName, delivery_status: 'forced' }),
          createdAt: now,
        });
        const changed = stageUpdate(ctx, 'agentSessions', session.id, {
          closeRequestedAt: session.closeRequestedAt ?? now,
          updatedAt: now,
        });
        stagePortalSessionFinish(ctx, changed, 'completed', expires, now, this.keyring);
        return {
          forced: true,
          already_ended: false,
          status: 'completed',
          ended_at: now,
          expires_at: expires,
        };
      },
    });
    sessionChanged(input.sessionId);
    return result;
  }
  async claim(
    id: string,
    token: string,
    claimId: string,
    hostId?: number,
    generation?: string,
    answersOnly = false,
  ): Promise<ClaimedMessage | null> {
    const claim = normalizeUuid(claimId, 'claim_id');
    const check = (s: OwnerStateSnapshot) => {
      const session = this.authority(s, id, token, hostId);
      if (receiverState(session.receiver)?.generation !== generation && session.receiver)
        throw new ConflictError('Receiver generation changed', 'receiver_generation_changed');
      if (answersOnly && receiverState(session.receiver)?.delivery_timing_v1 !== true)
        throw new ConflictError('Receiver does not support immediate delivery', 'delivery_timing_unsupported');
      return session;
    };
    // A busy receiver (immediate_only) may take the answer to its own question,
    // never an instruction, and not while another instruction is on offer.
    const eligible = (rows: Readonly<StateRow<'agentMessages'>>[]) =>
      answersOnly
        ? rows.some((m) => m.kind !== 'answer' && m.status === 'leased')
          ? []
          : rows.filter((m) => m.kind === 'answer' && m.promptId)
        : rows;
    const initial = this.snapshot();
    check(initial);
    const pending = eligible(
      initial
        .table('agentMessages')
        .by('sessionId', id)
        .filter((m) => ['queued', 'leased'].includes(m.status)),
    ).sort((a, b) => a.id - b.id);
    if (!pending.length) return null;
    if (
      initial
        .table('agentRebootHandoffs')
        .by('oldSessionId', id)
        .some((h) => h.status === 'armed')
    )
      return null;
    let offeredInstance: string | undefined,
      changed = false;
    const result = await mutateOwnerState(this.runtime, {
      kind: 'portal.claim',
      principal: `portal:${id}`,
      id: claim,
      // Nothing leased (backoff, another lease, only expired rows): retries re-evaluate.
      refusalNotReplayed: true,
      payload: { id, claim },
      authorize: (s) => {
        const current = check(s);
        if (offeredInstance && instance(this.runtime, s, current) !== offeredInstance) throw lost();
      },
      prepare: async (ctx) => {
        const session = check(ctx.snapshot),
          native = instance(this.runtime, ctx.snapshot, session),
          now = nowIso();
        offeredInstance = native;
        for (const row of eligible(
          ctx.draft
            .table('agentMessages')
            .by('sessionId', id)
            .filter((m) => ['queued', 'leased'].includes(m.status)),
        ).sort((a, b) => a.id - b.id)) {
          // The session asks again without having accepted: the earlier answer was
          // lost on its way. Offer the instruction anew once that answer is stale.
          const lostOffer = row.status === 'leased' && row.leaseOwner !== claim;
          if (lostOffer && Date.parse(row.updatedAt) + OFFER_GRACE_MS > Date.parse(now)) return null;
          if (
            row.status === 'leased' &&
            !lostOffer &&
            (row.ownerInstanceId !== native || row.ownerBindingGeneration !== session.bindingGeneration)
          )
            throw lost();
          if (row.status === 'queued' && row.nextAttemptAt > now) return null;
          // The first condition that holds names the reason.
          const reason: TerminalReason | null =
            row.adminUserId === null || ctx.snapshot.table('adminUsers').get(row.adminUserId)?.active !== 1
              ? 'operator_inactive'
              : row.attempts >= AGENT_PORTAL_MAX_DELIVERY_ATTEMPTS && (row.status === 'queued' || lostOffer)
                ? 'attempts_exhausted'
                : queuedMessageExpired(row, Date.parse(now))
                  ? 'expired'
                  : null;
          if (reason) {
            stageUpdate(ctx, 'agentMessages', row.id, {
              status: 'canceled',
              canceledAt: now,
              leaseOwner: null,
              leaseUntil: null,
              terminalReason: reason,
              updatedAt: now,
            });
            releaseAnswer(ctx, row, now);
            stageUndeliveredNotice(ctx, row, now, this.keyring, reason);
            changed = true;
            continue;
          }
          const [body] = await this.db
            .select({ content: agentMessages.contentEnc, metadata: agentMessages.metadataEnc })
            .from(agentMessages)
            .where(eq(agentMessages.id, row.id))
            .limit(1);
          if (!body) throw new Error('Portal body missing');
          const repeated = row.status === 'leased' && !lostOffer;
          const attempts = repeated ? row.attempts : row.attempts + 1;
          if (!repeated) {
            changed = true;
            stageUpdate(ctx, 'agentMessages', row.id, {
              status: 'leased',
              attempts,
              leaseOwner: claim,
              leaseUntil: null,
              ownershipMode: 'connection',
              ownerInstanceId: native,
              ownerBindingGeneration: session.bindingGeneration,
              updatedAt: now,
            });
          }
          return json({
            message_id: row.messageId,
            sequence: row.id,
            kind: row.kind,
            prompt_id: row.promptId,
            content: decrypt(body.content, this.keyring),
            metadata: this.decode(body.metadata, {}),
            attempts,
            lease_owner: claim,
            created_at: row.createdAt,
          });
        }
        return null;
      },
    });
    // Only a real change publishes: the event also ends this receiver's idle hold.
    if (changed) sessionChanged(id);
    if (!result) return null;
    const snapshot = this.snapshot(),
      session = check(snapshot),
      message = snapshot
        .table('agentMessages')
        .by('messageId', String((result as Record<string, Json>).message_id))[0];
    if (!message || message.status !== 'leased' || message.leaseOwner !== claim) return null;
    if (
      message.ownerInstanceId !== instance(this.runtime, snapshot, session) ||
      message.ownerBindingGeneration !== session.bindingGeneration
    )
      throw lost();
    return result as unknown as ClaimedMessage;
  }
  async ack(
    id: string,
    token: string,
    input: {
      messageId: string;
      leaseOwner: string;
      outcome: PortalAckOutcome;
      upstreamId?: string | null;
      error?: string | null;
    },
    hostId?: number,
  ) {
    const upstream = normalizeOptionalText(input.upstreamId, 255),
      error = normalizeOptionalText(input.error, 2000);
    const auth = (s: OwnerStateSnapshot) => {
      const session = ownedSessionAuthority(s, id, token, { allowEnded: true }).session;
      if (hostId !== undefined && session.hostId !== hostId)
        throw new ForbiddenError('Agent bridge belongs to another host', 'agent_bridge_host_mismatch');
      return session;
    };
    const result = await mutateOwnerState(this.runtime, {
      kind: 'portal.ack',
      principal: `portal:${id}`,
      id: `${input.leaseOwner}:${input.outcome}`,
      payload: json({ id, ...input, upstreamId: upstream, error }),
      authorize: (s) => {
        auth(s);
      },
      prepare: (ctx) => {
        const session = auth(ctx.snapshot),
          row = ctx.snapshot.table('agentMessages').by('messageId', input.messageId)[0];
        if (!row || row.sessionId !== id)
          throw new NotFoundError('Message not found', 'agent_message_not_found');
        if (row.leaseOwner !== input.leaseOwner) throw lost();
        if (row.status === 'accepted' && input.outcome === 'undelivered') {
          const now = nowIso();
          const next = stageUpdate(ctx, 'agentMessages', row.id, {
            status: 'dead',
            lastError: error ?? 'not delivered',
            leaseUntil: null,
            terminalReason: 'not_delivered',
            updatedAt: now,
          });
          if (!session.endedAt && session.activeTurnId === row.upstreamId)
            stageUpdate(ctx, 'agentSessions', id, { activeTurnId: null, updatedAt: now });
          releaseAnswer(ctx, row, now);
          stageUndeliveredNotice(ctx, row, now, this.keyring, 'not_delivered');
          return json(messageView(next as AgentMessage));
        }
        if (row.status === 'dead' && row.terminalReason === 'not_delivered' && input.outcome === 'undelivered')
          return json(messageView(row as AgentMessage));
        if (row.status === 'accepted') {
          if (input.outcome !== 'accepted' || row.upstreamId !== upstream) throw lost();
          return json(messageView(row as AgentMessage));
        }
        if (row.status !== 'leased') throw lost();
        const native = ctx.snapshot.table('agentNativeControls').get(id);
        if (
          row.ownerInstanceId &&
          (native?.instanceId !== row.ownerInstanceId ||
            native.bindingGeneration !== row.ownerBindingGeneration ||
            (!session.endedAt && session.bindingGeneration !== row.ownerBindingGeneration))
        )
          throw lost();
        const now = nowIso();
        let next: Readonly<StateRow<'agentMessages'>>;
        if (input.outcome === 'accepted') {
          // A late receipt confirms an existing offer; it never grants new work.
          next = stageUpdate(ctx, 'agentMessages', row.id, {
            status: 'accepted',
            acceptedAt: now,
            upstreamId: upstream,
            lastError: null,
            leaseUntil: null,
            updatedAt: now,
          });
          stagePortalEvent(ctx, {
            sessionId: id,
            clientEventId: `server:accepted:${row.messageId}`,
            eventType: 'message_accepted',
            source: 'bridge',
            payloadEnc: this.encode({
              message_id: row.messageId,
              upstream_id: upstream,
              delivery_status: 'accepted',
            }),
            createdAt: now,
          });
          if (!session.endedAt)
            stageUpdate(ctx, 'agentSessions', id, {
              status: 'active',
              ...(upstream ? { activeTurnId: upstream } : {}),
              updatedAt: now,
            });
        } else if (input.outcome !== 'failed' && row.attempts < AGENT_PORTAL_MAX_DELIVERY_ATTEMPTS) {
          next = stageUpdate(ctx, 'agentMessages', row.id, {
            status: 'queued',
            nextAttemptAt: isoOffsetSeconds(backoffSeconds(row.attempts)),
            lastError: error,
            leaseOwner: null,
            leaseUntil: null,
            ownerInstanceId: null,
            ownerBindingGeneration: null,
            updatedAt: now,
          });
        } else {
          // `failed`: the receiver refused the instruction; `retry` past the limit ran out.
          const reason: TerminalReason = input.outcome === 'failed' ? 'refused' : 'attempts_exhausted';
          next = stageUpdate(ctx, 'agentMessages', row.id, {
            status: 'dead',
            lastError: error ?? 'delivery failed',
            leaseOwner: null,
            leaseUntil: null,
            terminalReason: reason,
            updatedAt: now,
          });
          releaseAnswer(ctx, row, now);
          stageUndeliveredNotice(ctx, row, now, this.keyring, reason);
        }
        return json(messageView(next as AgentMessage));
      },
    });
    sessionChanged(id);
    return result;
  }
  async resolve(admin: PortalActor, id: string, noticeId: string, eventId: string) {
    const snapshot = this.snapshot(),
      notice = snapshot.table('agentChatNotices').get(noticeId);
    if (!notice || conversation(snapshot, notice.sessionId) !== conversation(snapshot, id))
      throw new NotFoundError('Notice not found');
    return this.addEvent(
      notice.sessionId,
      {
        clientEventId: eventId,
        type: 'attention_resolved',
        source: 'portal',
        payload: { notice_id: noticeId, summary: 'Marked resolved by the operator.' },
      },
      {},
      admin,
    );
  }
  /**
   * The operator's "Dismiss" on a terminal-approval alert: an older cxx can keep
   * reporting a wait that ended long ago, and a reply cannot clear it. It
   * approves and denies nothing. A cursor that is no longer the open alert
   * changes nothing, so a late click never hides a newer one.
   */
  async dismissApproval(admin: PortalActor, id: string, cursor: number) {
    if (!Number.isSafeInteger(cursor) || cursor < 1) throw new ValidationError('event_cursor must be a positive integer', { param: 'event_cursor' });
    const snapshot = this.snapshot();
    const [row] = await this.db
      .select({ sessionId: agentEvents.sessionId, eventType: agentEvents.eventType, payloadEnc: agentEvents.payloadEnc })
      .from(agentEvents)
      .where(eq(agentEvents.id, cursor))
      .limit(1);
    if (!row || !snapshot.sessions.has(row.sessionId) || conversation(snapshot, row.sessionId) !== conversation(snapshot, id))
      throw new NotFoundError('Notice not found');
    if (row.eventType !== 'attention' || this.decode<Record<string, unknown>>(row.payloadEnc, {}).wait_reason !== 'approval')
      throw new ValidationError('Only a terminal-approval notice can be dismissed', { param: 'event_cursor' });
    const sessionId = row.sessionId;
    const dismissed = await mutateOwnerState(this.runtime, {
      kind: 'portal.approval-dismissed',
      principal: `admin:${admin.user.id}`,
      payload: json({ id: sessionId, cursor }),
      authorize: (s) => {
        enabled(s);
        actor(s, admin);
        visiblePortalSession(s, sessionId);
      },
      prepare: (ctx) => {
        const current = ctx.snapshot.sessions.get(sessionId);
        if (!current || current.portalAttentionCursor !== cursor || cursor <= current.portalAttentionClosedCursor) return false;
        stagePortalEvent(ctx, {
          sessionId,
          clientEventId: `attention-dismissed:${cursor}`,
          eventType: 'attention_resolved',
          source: 'portal',
          payloadEnc: this.encode({ summary: 'Dismissed by the operator.' }),
          createdAt: nowIso(),
        }, { once: true });
        return true;
      },
    });
    if (dismissed) sessionChanged(sessionId);
    return { dismissed };
  }
  /**
   * The operator's "Got it" on an important message: a receipt event in the
   * message's own session. Its client event ID is derived from the message,
   * so every device and retry lands on the same receipt.
   */
  async acknowledgeImportant(admin: PortalActor, id: string, cursor: number) {
    if (!Number.isSafeInteger(cursor) || cursor < 1) throw new ValidationError('event_cursor must be a positive integer', { param: 'event_cursor' });
    const snapshot = this.snapshot();
    const [row] = await this.db
      .select({ sessionId: agentEvents.sessionId, eventType: agentEvents.eventType, payloadEnc: agentEvents.payloadEnc })
      .from(agentEvents)
      .where(eq(agentEvents.id, cursor))
      .limit(1);
    if (!row || !snapshot.sessions.has(row.sessionId) || conversation(snapshot, row.sessionId) !== conversation(snapshot, id))
      throw new NotFoundError('Message not found');
    const payload = this.decode<Record<string, unknown>>(row.payloadEnc, {});
    if (!['assistant_message', 'waiting_input', 'attention'].includes(row.eventType) || (payload.important !== true && !payload.severity))
      throw new ValidationError('Only an important message can be acknowledged', { param: 'event_cursor' });
    return this.addEvent(
      row.sessionId,
      { clientEventId: `important-ack:${cursor}`, type: 'important_acknowledged', source: 'portal', payload: { event_cursor: cursor } },
      {},
      admin,
    );
  }
  private connection(snapshot: OwnerStateSnapshot, session: Readonly<StateRow<'agentSessions'>>) {
    let hostLive = false;
    try {
      ownedMessagingHost(snapshot, session.hostId);
      hostLive = true;
    } catch {
      /* Revoked hosts remain visible as offline. */
    }
    const connected = hostLive && !session.endedAt &&
      ownerPresence(this.runtime).hasSession(session.id, session.bindingGeneration);
    const listening = connected && (receiverState(session.receiver)
      ? ownedReceiverReady(this.runtime, session, 'portal') : session.relayEnabled === 1);
    const presence = session.endedAt ? 'ended' : !connected ? 'offline' :
      session.activeTurnId ? 'working' : listening ? 'listening' : 'idle';
    const close = snapshot.table('agentMessages').by('sessionId', session.id)
      .filter(message => message.kind === 'close').reduce<Readonly<StateRow<'agentMessages'>> | undefined>(
        (latest, message) => !latest || message.id > latest.id ? message : latest, undefined);
    const taskTitle = session.taskTitleNativeId === session.upstreamSessionId ? session.taskTitle : null;
    return {
      id: session.id, engine: session.engine, host_id: session.hostId, host: snapshot.hosts.get(session.hostId)!.fqdn,
      username: session.username, cwd: session.cwd, launch_name: session.launchName, task_title: taskTitle,
      session_name: namedSessionTitle(session.launchName, taskTitle), invocation_kind: session.invocationKind,
      status: !session.endedAt && !connected ? 'offline' : session.status,
      presence, relay_ready: listening, started_at: session.startedAt, heartbeat_at: session.heartbeatAt,
      ended_at: session.endedAt,
      close: close ? { requested_at: session.closeRequestedAt ?? close.createdAt, state: closeState(close.status) } : null,
    };
  }

  liveConnections() {
    const snapshot = this.snapshot();
    return snapshot.sessions.all()
      .filter(s => !s.endedAt && snapshot.hosts.has(s.hostId) && !snapshot.hosts.get(s.hostId)!.internalRole)
      .map(s => this.connection(snapshot, s));
  }

  /** What one session is doing, as people see it; `unknown` without a trustworthy report. */
  activityOf(id: string): string {
    const session = this.snapshot().sessions.get(id);
    return session ? displayActivityView(session, Date.now(), false, this.activityConnected(session)).state : 'unknown';
  }

  workingSessions(at = Date.now()): Set<string> {
    const snapshot = this.snapshot();
    const ids = new Set<string>();
    for (const session of snapshot.sessions.all()) {
      if (session.endedAt || !session.activity || !snapshot.hosts.has(session.hostId) ||
          snapshot.hosts.get(session.hostId)!.internalRole) continue;
      // An open question changes idle/unknown to waiting, never to or from working.
      if (displayActivityView(session, at, false, this.activityConnected(session)).state === 'working') ids.add(session.id);
    }
    return ids;
  }

  private listInputs(snapshot: OwnerStateSnapshot, now: string, transcript: boolean) {
    const allNotices = snapshot.table('agentChatNotices').all().filter(n => !n.resolvedAt);
    const withNotices = new Set(allNotices.map(n => n.sessionId));
    const sessions = snapshot.sessions.all()
      .filter(s => snapshot.hosts.has(s.hostId) && !snapshot.hosts.get(s.hostId)!.internalRole &&
        (!s.endedAt || (!!s.expiresAt && s.expiresAt > now) || withNotices.has(s.id)))
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
    const ids = new Set(sessions.map(s => s.id));
    const open = snapshot.table('agentPrompts').all()
      .filter(p => ids.has(p.sessionId) && p.status === 'open' && (!p.expiresAt || p.expiresAt > now));
    const notices = allNotices.filter(n => ids.has(n.sessionId));
    const events = new Set([
      ...(transcript ? open.flatMap(p => p.eventId ? [p.eventId] : []) : []),
      ...sessions.flatMap(s => !s.endedAt && attentionOpen(s) ? [s.portalAttentionCursor] : []),
    ]);
    return { sessions, open, notices, events };
  }

  async list(at?: number, transcript = true, attempt = 0): Promise<{ generated_at: string; sessions: Array<Record<string, unknown>> }> {
    const before = this.snapshot(), now = new Date(at ?? Date.now()).toISOString();
    const plan = this.listInputs(before, now, transcript);
    const [promptBodies, noticeBodies, events] = await Promise.all([
      readPortalPromptBodies(this.db, before, transcript ? plan.open.map(p => p.id) : []),
      readPortalNoticeBodies(this.db, before, transcript ? plan.notices.map(n => n.id) : []),
      readPortalEventBodies(this.db, before, plan.events),
    ]);
    const snapshot = this.snapshot();
    const current = before.sessions === snapshot.sessions && before.hosts === snapshot.hosts &&
      before.table('agentChatNotices') === snapshot.table('agentChatNotices') &&
      before.table('agentPrompts') === snapshot.table('agentPrompts') ? plan : this.listInputs(snapshot, now, transcript);
    if (current !== plan) {
      const loadedPrompts = new Map(plan.open.map(p => [p.id, p]));
      const loadedNotices = new Set(plan.notices.map(n => n.id));
      const needsLoad = current.open.some(p => {
        const loaded = loadedPrompts.get(p.id);
        return !loaded || loaded.version !== p.version || loaded.sessionId !== p.sessionId;
      }) || current.notices.some(n => !loadedNotices.has(n.id)) || [...current.events].some(id => !plan.events.has(id));
      if (needsLoad) {
        if (attempt < 2) return this.list(at, transcript, attempt + 1);
        throw new ServiceUnavailableError('Portal content changed during this read. Retry the snapshot.', 'portal_snapshot_changed');
      }
    }
    const { sessions, open, notices } = current;
    const promptBySession = new Map<string, (typeof open)[number]>();
    for (const p of open) if (!promptBySession.has(p.sessionId)) promptBySession.set(p.sessionId, p);
    const promptById = new Map(promptBodies.map(p => [p.id, p]));
    const noticesBySession = new Map<string, typeof notices>();
    for (const notice of notices) {
      const entries = noticesBySession.get(notice.sessionId);
      if (entries) entries.push(notice);
      else noticesBySession.set(notice.sessionId, [notice]);
    }
    const reboots = new Map<string, Readonly<StateRow<'agentRebootHandoffs'>>>();
    for (const reboot of snapshot.table('agentRebootHandoffs').all()) {
      if (!reboots.has(reboot.oldSessionId)) reboots.set(reboot.oldSessionId, reboot);
      if (reboot.newSessionId && !reboots.has(reboot.newSessionId)) reboots.set(reboot.newSessionId, reboot);
    }
    const eventMap = new Map(
        events.map((e) => [e.id, { ...e, payload: this.decode<Record<string, unknown>>(e.payloadEnc, {}) }]),
      ),
      noticeMap = new Map(
        noticeBodies.map((n) => [n.id, this.decode<Record<string, unknown>>(n.payloadEnc, {})]),
      );
    const values = sessions.map((session) => {
      const connection = this.connection(snapshot, session);
      const prompt = promptBySession.get(session.id);
      const body = prompt && promptById.get(prompt.id);
      const attention = eventMap.get(session.portalAttentionCursor),
        rank: Record<string, number> = { important: 1, critical: 2, blocker: 3 };
      const sessionNotices = (noticesBySession.get(session.id) ?? [])
        .sort((a, b) => (rank[b.severity] ?? 0) - (rank[a.severity] ?? 0))
        .map((n) => ({
          id: n.id,
          severity: n.severity,
          since: n.createdAt,
          summary: noticeMap.get(n.id)?.summary ?? null,
        }));
      const reboot = reboots.get(session.id);
      const pendingPrompt = prompt && (body || !transcript)
        ? {
            id: prompt.id,
            question: body ? decrypt(body.questionEnc, this.keyring) : '',
            options: this.decode<string[]>(body?.optionsEnc ?? null, []),
            attachments: transcript && prompt.eventId ? (eventMap.get(prompt.eventId)?.payload.attachments ?? []) : [],
            answer_mode: prompt.answerMode ?? 'both',
            choices: this.decode<Array<{ label: string; value: string }>>(body?.choicesEnc ?? null, []),
            version: prompt.version,
            created_at: prompt.createdAt,
          }
        : null;
      const activity = displayActivityView(session, at ?? Date.now(), !!prompt, this.activityConnected(session));
      const cursorAttention =
          !session.endedAt &&
          attention &&
          attentionOpen(session, attention.payload) &&
          attentionApplies(attention.payload, session.activity, activity, attention.createdAt, at ?? Date.now())
            ? {
                since: attention.createdAt,
                summary: attention.payload.summary ?? null,
                // Decided in the terminal on the host; a reply cannot answer it.
                // The cursor is what "Dismiss" names.
                ...(attention.payload.wait_reason === 'approval'
                  ? { wait_reason: 'approval' as const, cursor: session.portalAttentionCursor }
                  : {}),
              }
            : null,
        attentionView = sessionNotices[0] ?? cursorAttention;
      const messages = snapshot
        .table('agentMessages')
        .by('sessionId', session.id)
        .filter((m) => TRACKED_KINDS.includes(m.kind))
        .sort((a, b) => b.id - a.id);
      const turn = session.activeTurnId
        ? messages.find((m) => m.status === 'accepted' && m.upstreamId === session.activeTurnId)
        : undefined;
      const lastOperator = messages[0];
      return {
        ...connection,
        reboot: reboot
          ? {
              request_id: reboot.id,
              state: reboot.status,
              old_session_id: reboot.oldSessionId,
              new_session_id: reboot.newSessionId,
            }
          : null,
        upstream_session_id: session.upstreamSessionId,
        presence_source: 'connection',
        activity,
        receiver: ownedReceiverView(this.runtime, session),
        relay_enabled: session.relayEnabled === 1,
        relay_heartbeat_at: session.relayHeartbeatAt,
        active_turn_id: session.activeTurnId,
        active_turn_started_at: turn?.acceptedAt ?? null,
        last_event_at: session.portalLastEventAt,
        notices: sessionNotices,
        attention: attentionView,
        expires_at: session.expiresAt,
        close_requested_at: session.closeRequestedAt,
        read_only: !!session.endedAt,
        pending_prompt: pendingPrompt,
        // A daemon conversation's `sleeping` is set by the remote projection merge.
        liveness: session.endedAt ? 'ended' : connection.presence === 'offline' ? 'offline' : 'live',
        needs_operator: needsOperator(pendingPrompt, sessionNotices, cursorAttention),
        last_operator_message: lastOperator
          ? {
              message_id: lastOperator.messageId,
              client_message_id: lastOperator.clientMessageId,
              created_at: lastOperator.createdAt,
              delivery: this.delivery(lastOperator, session),
            }
          : null,
      };
    });
    addOwnerResponseProof('portal-list-bindings', current => {
      if (current.sessions === snapshot.sessions && current.hosts === snapshot.hosts) return;
      for (const session of sessions) {
        const bound = current.sessions.get(session.id);
        const host = current.hosts.get(session.hostId);
        if (!bound || !host || host.internalRole || bound.hostId !== session.hostId ||
            bound.upstreamSessionId !== session.upstreamSessionId || bound.bindingGeneration !== session.bindingGeneration)
          throw new ServiceUnavailableError('Conversation binding changed. Retry the snapshot.', 'portal_snapshot_changed');
      }
    });
    return { generated_at: new Date(at ?? Date.now()).toISOString(), sessions: values };
  }
}
