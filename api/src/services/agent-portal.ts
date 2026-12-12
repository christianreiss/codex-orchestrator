import { isDeepStrictEqual } from 'node:util';
import { historyRetentionHours } from './server-retention/policy.js';
import { OwnedPortal, visiblePortalSession } from './agent-portal/owned.js';
import { ownerRuntimeFor } from '../control-plane/state/runtime.js';
import { runOwnerPortalRetention } from './server-retention/portal-owner.js';
import { protectedSession } from './server-retention/guards.js';
import { visibleHost } from './internal-hosts.js';
import { acceptActivity, activityView, attentionApplies, notifyActivityObservation, type ActivityInput } from './agent-activity.js';
import { ChatAttachments } from './agent-chat/attachments.js';
import { normalizeWorkspace, type WorkspaceInput } from './agent-messaging/workspace.js';
import { chatMetadataSchema, promptChoices, severitySchema, validAnswer, type ChatMetadata } from './agent-chat/contracts.js';
import { plannedRebootForSession } from './reboot-handoffs.js';
import { assertHousekeepingAvailable } from './session-housekeeping.js';
import { namedSessionTitle } from './agent-messaging/names.js';
import { receiverView, receiverReady, receiverState, RECEIVER_FRESH_MS } from './agent-receiver-state.js';
import { StringDecoder } from 'node:string_decoder';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  and,
  asc,
  count,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  not,
  or,
  sql,
} from 'drizzle-orm';
import type { Database } from '../db/client.js';
import {
  agentChatNotices,
  agentRebootHandoffs,
  agentEvents,
  agentMessages,
  agentPrompts,
  agentSessions,
  hostDaemonPortalBindings,
  adminUsers,
  hosts,
  versions,
  type AgentMessage,
  type AgentSession,
  type Host,
} from '../db/schema.js';
import type { Env } from '../env.js';
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ServiceUnavailableError,
  UnauthorizedError,
  ValidationError,
} from '../http/errors.js';
import { decrypt, encrypt } from '../security/secret-box.js';
import { sha256 } from '../security/hash.js';
import type { Keyring } from '../security/keyring.js';
import { isTruthyFlagValue, SettingsService } from './settings.js';
import { isFreshPresenceTimestamp } from './agent-presence.js';
import { isoOffsetSeconds, nowIso, parseIso, parseRfc3339Millis } from '../util/timestamp.js';
import { isEngine, type Engine } from '../util/engine.js';
import { wsPublisher } from '../ws/publisher.js';
import { activeHostEngines, assertHostEngineEnabled, type FleetEngineState } from './host-engine-policy.js';
import { readFleetEngineState } from './engine-switch.js';
import { releaseAgentMessagingBindingsLocked } from './agent-messaging.js';
import { ABANDONED_SESSION_EVENT_ID, agentSessionFinishedError } from './agent-session-finished.js';
import { finishSessionWatchdogsLocked, WATCHDOG_FAILURES, type WatchdogFailure } from './watchdog-lifecycle.js';
import { hostContactWriteDue } from './host-contact.js';

export const AGENT_PORTAL_ENABLED_KEY = 'agent_portal_enabled';
export const AGENT_PORTAL_MESSAGE_MAX_BYTES = 32 * 1024;
export const AGENT_PORTAL_EVENT_TEXT_MAX_BYTES = 128 * 1024;
export const AGENT_PORTAL_MAX_DELIVERY_ATTEMPTS = 12;
/**
 * `undelivered`: the receiver could not hand the instruction to the model. An
 * accepted one ends as not delivered and is never repeated by itself; a lease
 * the server never saw accepted goes back to the queue.
 */
export const PORTAL_ACK_OUTCOMES = ['accepted', 'retry', 'failed', 'undelivered'] as const;
export type PortalAckOutcome = (typeof PORTAL_ACK_OUTCOMES)[number];
/**
 * Operator messages accepted while the agent's receiver is connected but not
 * ready wait in `queued`. At most this many undelivered (`queued`/`leased`)
 * messages may stand per session while it is not ready; the next is refused
 * with `agent_queue_full`.
 */
export const AGENT_PORTAL_MAX_WAITING_MESSAGES = 20;
/** A never-leased queued message older than this is reported undelivered instead of delivered. */
export const AGENT_PORTAL_QUEUED_MESSAGE_TTL_SECONDS = 24 * 3600;
/** True for a queued operator message that was never offered and has outlived its TTL. */
export function queuedMessageExpired(
  row: { kind: string; status: string; attempts: number; createdAt: string },
  nowMs = Date.now(),
): boolean {
  const created = Date.parse(row.createdAt);
  return (
    row.kind === 'message' &&
    row.status === 'queued' &&
    row.attempts === 0 &&
    Number.isFinite(created) &&
    created <= nowMs - AGENT_PORTAL_QUEUED_MESSAGE_TTL_SECONDS * 1000
  );
}
export const queueFullError = () =>
  new ConflictError(
    `The agent already has ${AGENT_PORTAL_MAX_WAITING_MESSAGES} messages waiting. Wait for it to pick them up or cancel one.`,
    'agent_queue_full',
    { limit: AGENT_PORTAL_MAX_WAITING_MESSAGES },
  );
/**
 * How long an `active_turn_id` may stand before the session stops counting as
 * `working`, expressed as a multiple of the relay window so there is one knob
 * to reason about rather than a third constant.
 *
 * The ceiling exists because `active_turn_id` is sticky: it is stamped by
 * `cxx portal accept` and cleared by `say`/`wait`/`leave`, so a model turn that
 * dies mid-instruction leaves it set while the wrapper's 15s ticker keeps the
 * heartbeat fresh. Without a bound that reads as "Working" -- and stays
 * writable -- until the bridge TTL lapses, which is a worse lie than the one
 * the relay window was tightened to remove.
 */
export const AGENT_PORTAL_WORKING_RELAY_MULTIPLE = 10;
export const AGENT_PORTAL_CLOSE_NOTE_MAX_BYTES = 1000;
export const AGENT_PORTAL_DEFAULT_CLOSE_NOTE = 'The operator closed this session.';

export const AGENT_EVENT_TYPES = [
  'session_named',
  'started',
  'resumed',
  'user_message',
  'assistant_message',
  'progress',
  'waiting_input',
  'terminal_block',
  'message_accepted',
  'message_read',
  'message_processing',
  'attention',
  'attention_resolved',
  'close_requested',
  // The operator's instruction was accepted into the queue and then discarded
  // without any agent ever claiming it. Server-written only: an agent that is
  // in a position to report this is by definition still polling.
  'message_canceled',
  'failed',
  'completed',
] as const;
export type AgentEventType = (typeof AGENT_EVENT_TYPES)[number];

export const AGENT_BRIDGE_EVENT_TYPES = [
  'session_named',
  'assistant_message',
  'progress',
  'message_read',
  'message_processing',
  'waiting_input',
  'terminal_block',
  'attention',
  'attention_resolved',
] as const satisfies readonly AgentEventType[];

const AGENT_EVENT_TYPE_SET = new Set<string>(AGENT_EVENT_TYPES);
const LIVE_SESSION_STATES = ['starting', 'active', 'waiting', 'offline'] as const;
const LIVE_SESSION_STATE_SET = new Set<string>(LIVE_SESSION_STATES);

/**
 * How the portal describes a session to the browser.
 *
 * `agent_sessions.status` cannot answer this. `registerAgent` writes 'active'
 * once and the wrapper's heartbeat ticker posts an empty status every 15s, which
 * `heartbeatAgent` deliberately treats as "keep what you had" -- so `status`
 * reads 'active' for the entire life of the wrapper process whether or not the
 * agent is reachable. `presence` is the honest signal and is what the UI shows.
 *
 * `idle` is the state that was previously invisible: the wrapper is alive and
 * heartbeating, but no `#afk` relay is open, so instructions would be refused.
 *
 * `working` splits the case `idle` used to swallow. The relay loop is
 * wait -> accept -> execute -> say -> wait, and nothing polls during execute,
 * so a busy agent's relay heartbeat goes stale and it used to read "Not
 * listening -- run #afk to open the relay" while it was doing exactly what it
 * was asked. It is derived from `active_turn_id` and is bounded: see
 * AGENT_PORTAL_WORKING_RELAY_MULTIPLE.
 */
export const AGENT_PRESENCE_STATES = ['ended', 'offline', 'idle', 'listening', 'working'] as const;
export type AgentPresence = (typeof AGENT_PRESENCE_STATES)[number];

/**
 * An outstanding attention notice is one the operator has not acted on yet. It
 * is derived from event cursors rather than stored, so there is no read state to
 * keep in sync: a notice counts as outstanding while its cursor is newer than
 * every acknowledging event.
 *
 * `insertPortalMessageEvent` writes `user_message` for plain messages *and* for
 * prompt answers, so answering a prompt clears the notice -- intended, and
 * pinned by a test. Requesting a close is a stronger acknowledgement still.
 * Agents may withdraw their own notice with `attention_resolved`; its cursor
 * clears only earlier attention and leaves answerable prompts untouched.
 */
const AGENT_ATTENTION_CLEARING_EVENT_TYPES = ['user_message', 'close_requested', 'attention_resolved'] as const;

/** Lifecycle of the operator's close note, read off the queued message row. */
export const AGENT_CLOSE_STATES = ['pending', 'acknowledged', 'undeliverable'] as const;
export type AgentCloseState = (typeof AGENT_CLOSE_STATES)[number];

/** Authenticated dashboard or companion user acting on a session. */
export type PortalActor = { kind: 'admin'; user: { id: number; displayName: string } };

interface ResolvedActor {
  kind: 'admin';
  id: number;
  displayName: string;
}

function actorColumns(actor: ResolvedActor): { adminUserId: number } {
  return { adminUserId: actor.id };
}

export interface RegisterAgentInput {
  engine: Engine;
  username: string;
  cwd: string;
  workspace?: WorkspaceInput;
  upstreamSessionId?: string | null;
  invocationKind: 'interactive' | 'execute' | 'peer_delivery';
  resumed?: boolean;
  sessionId?: string;
  bridgeToken?: string;
}

export interface AgentEventInput {
  clientEventId: string;
  type: AgentEventType;
  source: 'engine' | 'terminal' | 'bridge' | 'portal';
  payload?: Record<string, unknown>;
}

export interface ClaimedMessage {
  message_id: string;
  sequence: number;
  kind: 'message' | 'answer' | 'close';
  prompt_id: string | null;
  content: string;
  metadata?: ChatMetadata;
  attempts: number;
  lease_owner: string;
  created_at: string;
}

interface NormalizedEvent {
  payload: Record<string, unknown>;
  prompt?: {
    id: string;
    question: string;
    options: string[];
    answerMode: string;
    choices: Array<{ label: string; value: string }>;
    expiresAt: string | null;
  };
}

export interface EventTransactionOptions {
  bridge?: {
    token: string;
    hostId: number;
    allowEnded?: boolean;
  };
  terminal?: {
    status: 'completed' | 'failed';
    expiresAt: string;
    watchdogFailure?: WatchdogFailure;
  };
}

// MySqlTransaction implements this query surface but intentionally lacks the
// driver's `$client`, so it is not directly assignable to Database.
type AgentPortalDb = Pick<Database, 'insert' | 'update' | 'select' | 'delete'>;

export class AgentPortalService {
  private readonly settings: SettingsService;

  constructor(
    private readonly db: Database,
    private readonly env: Env,
    private readonly keyring: Keyring,
  ) {
    this.settings = new SettingsService(db);
  }

  private owned(): OwnedPortal | null {
    const owner = ownerRuntimeFor(this.db);
    return owner ? new OwnedPortal(owner,this.db,this.env,this.keyring) : null;
  }

  async isEnabled(): Promise<boolean> {
    return await this.settings.getFlag(AGENT_PORTAL_ENABLED_KEY, false);
  }

  /** Ceiling on how long an `active_turn_id` may stand. See the constant. */
  private workingMaxSeconds(): number {
    return this.env.AGENT_PORTAL_RELAY_FRESH_SECONDS * AGENT_PORTAL_WORKING_RELAY_MULTIPLE;
  }

  /**
   * The freshness windows the browser needs to age presence between polls
   * without duplicating the numbers. They used to be literals on both sides.
   */
  timings(): { heartbeat_fresh_seconds: number; relay_fresh_seconds: number; working_fresh_seconds: number; retention_hours: number } {
    return {
      heartbeat_fresh_seconds: this.env.AGENT_PORTAL_HEARTBEAT_FRESH_SECONDS,
      relay_fresh_seconds: this.env.AGENT_PORTAL_RELAY_FRESH_SECONDS,
      working_fresh_seconds: this.workingMaxSeconds(),
      retention_hours: historyRetentionHours(ownerRuntimeFor(this.db)?.state.snapshot(), this.env.AGENT_PORTAL_RETENTION_HOURS),
    };
  }

  async state(): Promise<Record<string, unknown>> {
    const enabled = await this.isEnabled();
    const health = await this.health();
    return { enabled, initial_default: false, configured: true, ...health };
  }

  async setEnabled(enabled: boolean): Promise<{ enabled: boolean; canceled: number; revoked_sessions: number }> {
    const owner = this.owned(); if (owner) { return await owner.setEnabled(enabled) as { enabled: boolean; canceled: number; revoked_sessions: number }; }
    const now = nowIso();
    const result = await this.db.transaction(async (tx) => {
      const setting = await tx
        .select({ version: versions.version })
        .from(versions)
        .where(eq(versions.name, AGENT_PORTAL_ENABLED_KEY))
        .limit(1)
        .for('update');
      if (setting.length === 0) {
        await tx.insert(versions).values({
          name: AGENT_PORTAL_ENABLED_KEY,
          version: enabled ? '1' : '0',
          updatedAt: now,
        });
      } else {
        await tx
          .update(versions)
          .set({ version: enabled ? '1' : '0', updatedAt: now })
          .where(eq(versions.name, AGENT_PORTAL_ENABLED_KEY));
      }
      if (enabled) return { enabled: true as const, canceled: 0, revoked_sessions: 0 };

      const pending = await tx
        .select({ value: count() })
        .from(agentMessages)
        .where(inArray(agentMessages.status, ['queued', 'leased']));
      const pendingAnswers = await tx
        .select({ messageId: agentMessages.messageId })
        .from(agentMessages)
        .where(and(eq(agentMessages.kind, 'answer'), inArray(agentMessages.status, ['queued', 'leased'])));
      await tx
        .update(agentMessages)
        .set({ status: 'canceled', canceledAt: now, leaseOwner: null, leaseUntil: null, updatedAt: now })
        .where(inArray(agentMessages.status, ['queued', 'leased']));
      await tx
        .update(agentPrompts)
        .set({ status: 'expired', expiresAt: now, version: sql`${agentPrompts.version} + 1` })
        .where(eq(agentPrompts.status, 'open'));
      await this.expirePromptsForAnswerMessages(
        pendingAnswers.map((row) => row.messageId),
        now,
        tx,
      );
      await tx
        .update(agentSessions)
        .set({ relayEnabled: 0, relayHeartbeatAt: null, updatedAt: now })
        .where(inArray(agentSessions.status, [...LIVE_SESSION_STATES]));
      return {
        enabled: false as const,
        canceled: Number(pending[0]?.value ?? 0),
        revoked_sessions: 0,
      };
    });
    wsPublisher.publish('settings.changed', { key: AGENT_PORTAL_ENABLED_KEY });
    return result;
  }

  async registerAgent(host: Host, input: RegisterAgentInput): Promise<{ enabled: true; session_id: string; bridge_token: string; expires_at: string } | { enabled: false }> {
    const owner = this.owned(); if (owner) { return await owner.register(host,input) as { enabled: true; session_id: string; bridge_token: string; expires_at: string } | { enabled: false }; }
    const username = normalizeRequiredText(input.username, 'username', 255);
    const cwd = normalizeRequiredText(input.cwd, 'cwd', 1024);
    const workspace = normalizeWorkspace(input.workspace);
    if (!isEngine(input.engine)) {
      throw new ValidationError('engine must be codex, claude, grok or kimi', { param: 'engine' });
    }
    const sessionId = input.sessionId ? normalizeUuid(input.sessionId, 'session_id') : randomUUID();
    const bridgeToken = input.bridgeToken ? normalizeBridgeToken(input.bridgeToken) : randomBytes(32).toString('base64url');
    const now = nowIso();
    const expiresAt = isoOffsetSeconds(this.env.AGENT_PORTAL_BRIDGE_TTL_SECONDS);
    const fingerprint = hostAuthFingerprint(host);
    const registered = await this.db.transaction(async (tx) => {
      if (!(await this.portalEnabledLocked(tx))) return false;
      // Authentication preceded this transaction. A delayed registration must
      // not cross host revocation while it waits for the coordinator lock.
      const hostRows = await tx.select().from(hosts).where(eq(hosts.id, host.id)).limit(1).for('update');
      const currentHost = hostRows[0];
      if (!currentHost || currentHost.status !== 'active') {
        throw new ForbiddenError('Agent bridge host is inactive', 'agent_bridge_host_inactive');
      }
      assertHostEngineEnabled(currentHost, input.engine, await readFleetEngineState(tx));
      await assertHousekeepingAvailable(tx, host.id, input.engine);
      if (!safeHashEqual(hostAuthFingerprint(currentHost), fingerprint)) {
        throw new UnauthorizedError('Host credential changed during registration', 'agent_bridge_host_auth_changed');
      }
      const existing = await tx
        .select()
        .from(agentSessions)
        .where(eq(agentSessions.id, sessionId))
        .limit(1)
        .for('update');
      if (existing[0]) {
        const session = existing[0];
        if (
          session.hostId !== host.id ||
          session.engine !== input.engine ||
          session.username !== username ||
          session.cwd !== cwd ||
          session.invocationKind !== input.invocationKind ||
          !safeHashEqual(sha256(bridgeToken), session.bridgeTokenHash)
        ) {
          throw new ConflictError('Agent session registration conflicts with an existing session', 'agent_session_conflict');
        }
        if (session.endedAt) throw await agentSessionFinishedError(tx, session);
        await tx
          .update(agentSessions)
          .set({
            hostAuthFingerprint: fingerprint,
            ...(input.workspace && !session.workspace ? { workspace } : {}),
            bridgeExpiresAt: expiresAt,
            heartbeatAt: now,
            updatedAt: now,
          })
          .where(eq(agentSessions.id, sessionId));
        return true;
      }
      await tx.insert(agentSessions).values({
        id: sessionId,
        hostId: host.id,
        engine: input.engine,
        username,
        cwd,
        workspace,
        upstreamSessionId: normalizeOptionalText(input.upstreamSessionId, 255),
        invocationKind: input.invocationKind,
        status: 'active',
        relayEnabled: 0,
        relayHeartbeatAt: null,
        activeTurnId: null,
        hostAuthFingerprint: fingerprint,
        bridgeTokenHash: sha256(bridgeToken),
        bridgeExpiresAt: expiresAt,
        startedAt: now,
        heartbeatAt: now,
        endedAt: null,
        expiresAt: null,
        createdAt: now,
        updatedAt: now,
      });
      return true;
    });
    if (!registered) return { enabled: false };
    await this.addEventInternal(sessionId, {
      clientEventId: 'server:started',
      type: input.resumed ? 'resumed' : 'started',
      source: 'bridge',
      payload: { summary: input.resumed ? 'Agent resumed' : 'Agent started' },
    });
    wsPublisher.publish('agent_portal.sessions.changed', { session_id: sessionId });
    return { enabled: true, session_id: sessionId, bridge_token: bridgeToken, expires_at: expiresAt };
  }

  async heartbeatAgent(sessionId: string, bridgeToken: string, input: { status?: string; activeTurnId?: string | null; relayAction?: 'poll' | 'close' }, hostId?: number): Promise<Record<string, unknown>> {
    const owner = this.owned(); if (owner) { return await owner.heartbeat(sessionId,bridgeToken,input,hostId); }
    const session = await this.authenticateBridge(sessionId, bridgeToken, hostId);
    const now = nowIso();
    const expiresAt = isoOffsetSeconds(this.env.AGENT_PORTAL_BRIDGE_TTL_SECONDS);
    const requested = input.status?.trim().toLowerCase();
    const result = await this.db.transaction(async (tx) => {
      await this.requirePortalEnabledLocked(tx);
      const locked = await this.requireBridgeSessionLocked(
        tx,
        sessionId,
        bridgeToken,
        session.hostId,
      );
      if (hostContactWriteDue(locked.hostId)) await tx.update(hosts).set({ lastContactAt: now }).where(eq(hosts.id, locked.hostId));
      const status = requested && LIVE_SESSION_STATE_SET.has(requested) ? requested : locked.status;
      const patch: Partial<typeof agentSessions.$inferInsert> = {
        heartbeatAt: now,
        bridgeExpiresAt: expiresAt,
        status,
        updatedAt: now,
      };
      if (input.activeTurnId !== undefined) patch.activeTurnId = normalizeOptionalText(input.activeTurnId, 255);
      const automatic = receiverState(locked.receiver);
      if (automatic && input.relayAction === 'poll' && automatic.portal_closed) {
        automatic.portal_closed = false;
        automatic.probes.portal = {};
        automatic.failure = 'portal_reopened'; // reconnect to pick up the source
        patch.receiver = automatic;
      }
      if (input.relayAction === 'poll' && !receiverState(locked.receiver)) {
        patch.relayEnabled = 1;
        patch.relayHeartbeatAt = now;
      } else if (input.relayAction === 'close') {
        if (automatic) {
          automatic.portal_closed = true;
          delete automatic.probes.portal;
          patch.receiver = automatic;
        }
        patch.relayEnabled = 0;
        patch.relayHeartbeatAt = null;
        // `cxx portal leave` is how an agent acts *on* a close note, so a close
        // it has already claimed must survive its own leave.
        await this.cancelSessionPending(sessionId, now, tx, { keepLeasedClose: true });
      }
      await tx.update(agentSessions).set(patch).where(eq(agentSessions.id, sessionId));
      return {
        changed: (patch.relayEnabled !== undefined && patch.relayEnabled !== locked.relayEnabled) ||
          (patch.activeTurnId !== undefined && patch.activeTurnId !== locked.activeTurnId) ||
          !isFreshPresenceTimestamp(locked.heartbeatAt, Date.now() - this.env.AGENT_PORTAL_HEARTBEAT_FRESH_SECONDS * 1000, Date.now()) ||
          (input.relayAction === 'poll' && !isFreshPresenceTimestamp(locked.relayHeartbeatAt, Date.now() - this.env.AGENT_PORTAL_RELAY_FRESH_SECONDS * 1000, Date.now())),
        status,
        relay_active: input.relayAction === 'close' ? false : input.relayAction === 'poll' || locked.relayEnabled === 1,
      };
    });
    const { changed, ...response } = result;
    if (changed) wsPublisher.publish('agent_portal.sessions.changed', { session_id: sessionId });
    return { enabled: true, expires_at: expiresAt, ...response };
  }

  async reportActivity(sessionId: string, bridgeToken: string, input: ActivityInput) {
    const owner = this.owned(); if (owner) { return await owner.activity(sessionId,bridgeToken,input); }
    const session = await this.authenticateBridge(sessionId, bridgeToken);
    const result = await this.db.transaction(async (tx) => {
      await this.requirePortalEnabledLocked(tx);
      const locked = await this.requireBridgeSessionLocked(tx, sessionId, bridgeToken, session.hostId);
      const now = Date.now();
      const next = acceptActivity(locked, input, now);
      if (!next) return { accepted: false, changed: false };
      const before = activityView(locked, now);
      const after = activityView({ ...locked, activity: next }, now);
      await tx.update(agentSessions).set({ activity: next }).where(eq(agentSessions.id, sessionId));
      return { accepted: true, changed: before.state !== after.state || before.wait_reason !== after.wait_reason || before.source !== after.source };
    });
    if (result.changed) wsPublisher.publish('agent_portal.sessions.changed', { session_id: sessionId });
    if (result.accepted) notifyActivityObservation(this.db);
    return { accepted: result.accepted };
  }

  async addAgentEvent(sessionId: string, bridgeToken: string, input: AgentEventInput, hostId?: number): Promise<Record<string, unknown>> {
    const session = await this.authenticateBridge(sessionId, bridgeToken, hostId);
    return await this.addEventInternal(sessionId, input, {
      bridge: { token: bridgeToken, hostId: session.hostId },
    });
  }

  async finishAgent(sessionId: string, bridgeToken: string, input: { status: 'completed' | 'failed'; summary?: string; watchdog_failure?: WatchdogFailure }, hostId?: number): Promise<Record<string, unknown>> {
    const session = await this.authenticateBridge(sessionId, bridgeToken, hostId, true);
    const expiresAt = isoOffsetSeconds(historyRetentionHours(ownerRuntimeFor(this.db)?.state.snapshot(), this.env.AGENT_PORTAL_RETENTION_HOURS) * 3600);
    const event = await this.addEventInternal(session.id, {
      clientEventId: `server:${input.status}`,
      type: input.status,
      source: 'bridge',
      payload: { summary: normalizeOptionalText(input.summary, 1000) ?? (input.status === 'failed' ? 'Agent failed' : 'Agent completed'), ...(input.watchdog_failure ? { watchdog_failure: input.watchdog_failure } : {}) },
    }, {
      bridge: { token: bridgeToken, hostId: session.hostId, allowEnded: true },
      terminal: { status: input.status, expiresAt, watchdogFailure: input.watchdog_failure },
    });
    return { ...event, status: input.status, expires_at: expiresAt };
  }

  async listAgents(snapshotTime?: number): Promise<Array<Record<string, unknown>>> {
    return (await this.listAgentsSnapshot(snapshotTime)).sessions;
  }

  async listLiveConnections(): Promise<Array<Record<string, unknown>>> {
    const owned = this.owned();
    return owned ? owned.liveConnections() : (await this.listAgents()).filter(session => !session.ended_at);
  }

  async workingSessions(): Promise<Set<string>> {
    const owned = this.owned();
    if (owned) return owned.workingSessions();
    const rows = await this.listAgents();
    return new Set(rows.filter(s => (s.activity as { state?: string } | null)?.state === 'working').map(s => String(s.id)));
  }

  async listAgentsSnapshot(at?: number, transcript = true): Promise<{ generated_at: string; sessions: Array<Record<string, unknown>> }> {
    const owner = this.owned(); if (owner) { return await owner.list(at, transcript); }
    const now = new Date(at ?? Date.now()).toISOString();
    const rows = await this.db
      .select({ session: agentSessions, host: hosts })
      .from(agentSessions)
      .innerJoin(hosts, eq(hosts.id, agentSessions.hostId))
      .where(and(visibleHost, or(isNull(agentSessions.endedAt), gt(agentSessions.expiresAt, now), sql`EXISTS (SELECT 1 FROM agent_chat_notices n WHERE n.session_id = ${agentSessions.id} COLLATE utf8mb4_unicode_ci AND n.resolved_at IS NULL)`)))
      .orderBy(desc(agentSessions.startedAt));
    const sessionIds = rows.map((row) => row.session.id);
    const reboots = sessionIds.length ? await this.db.select().from(agentRebootHandoffs).where(or(inArray(agentRebootHandoffs.oldSessionId, sessionIds), inArray(agentRebootHandoffs.newSessionId, sessionIds))) : [];
    const rebootBySession = new Map<string, Record<string, unknown>>();
    for (const r of reboots) {
      const view = { request_id: r.id, state: r.status, old_session_id: r.oldSessionId, new_session_id: r.newSessionId };
      rebootBySession.set(r.oldSessionId, view);
      if (r.newSessionId) rebootBySession.set(r.newSessionId, view);
    }

    const prompts = sessionIds.length
      ? await this.db
          .select({ id: agentPrompts.id, sessionId: agentPrompts.sessionId, questionEnc: agentPrompts.questionEnc, optionsEnc: agentPrompts.optionsEnc, eventId: agentPrompts.eventId, answerMode: agentPrompts.answerMode, choicesEnc: agentPrompts.choicesEnc, version: agentPrompts.version, createdAt: agentPrompts.createdAt })
          .from(agentPrompts)
          .where(and(inArray(agentPrompts.sessionId, sessionIds), eq(agentPrompts.status, 'open')))
          .orderBy(desc(agentPrompts.createdAt))
      : [];
    const promptEvents = prompts.length ? await this.db.select({id:agentEvents.id,payload:agentEvents.payloadEnc}).from(agentEvents).where(inArray(agentEvents.id,prompts.flatMap(p => p.eventId ? [p.eventId] : []))) : [];
    const promptAttachments = new Map(promptEvents.map(e => [e.id, this.decodeJson<Record<string, unknown>>(e.payload, {}).attachments ?? []]));
    const promptBySession = new Map<string, Record<string, unknown>>();
    for (const prompt of prompts) {
      if (promptBySession.has(prompt.sessionId)) continue;
      promptBySession.set(prompt.sessionId, {
        id: prompt.id,
        question: this.decodeText(prompt.questionEnc),
        options: prompt.optionsEnc ? this.decodeJson<string[]>(prompt.optionsEnc, []) : [],
        attachments: prompt.eventId ? promptAttachments.get(prompt.eventId) ?? [] : [],
        answer_mode: prompt.answerMode ?? 'both',
        choices: prompt.choicesEnc ? this.decodeJson(prompt.choicesEnc, []) : [],
        version: prompt.version,
        created_at: prompt.createdAt,
      });
    }
    // One grouped aggregate over every visible session, served by
    // idx_agent_events_session_cursor. Ordering is by `id`, never `created_at`:
    // nowIso() strips milliseconds while other writers keep them, so a
    // lexicographic compare mis-orders the two forms inside the same second.
    const eventStats = sessionIds.length
      ? await this.db
          .select({
            sessionId: agentEvents.sessionId,
            lastId: sql<number>`MAX(${agentEvents.id})`,
            namedId: sql<number | null>`MAX(CASE WHEN ${agentEvents.eventType} = 'session_named' THEN ${agentEvents.id} END)`,
            attentionId: sql<
              number | null
            >`MAX(CASE WHEN ${agentEvents.eventType} = 'attention' THEN ${agentEvents.id} END)`,
            clearedId: sql<number | null>`MAX(CASE WHEN ${agentEvents.eventType} IN (${sql.join(
              AGENT_ATTENTION_CLEARING_EVENT_TYPES.map((type) => sql`${type}`),
              sql`, `,
            )}) THEN ${agentEvents.id} END)`,
            // When the current turn began. `agent_sessions` records which turn
            // is active but not when it started, and the acceptance event
            // already carries that timestamp -- so the working ceiling needs no
            // migration.
            turnStartedId: sql<
              number | null
            >`MAX(CASE WHEN ${agentEvents.eventType} = 'message_accepted' THEN ${agentEvents.id} END)`,
          })
          .from(agentEvents)
          .where(inArray(agentEvents.sessionId, sessionIds))
          .groupBy(agentEvents.sessionId)
      : [];

    // Only fetch the rows actually rendered: the newest event of every session
    // (for last_event_at) plus the specific attention notice that is still
    // outstanding. Payloads are secretbox-encrypted, so the summary has to be
    // decoded in JS -- doing that for every event would be needless work.
    const statsBySession = new Map<string, (typeof eventStats)[number]>();
    const detailIds = new Set<number>();
    const turnSessions = new Set(rows.filter((row) => row.session.activeTurnId).map((row) => row.session.id));
    for (const stat of eventStats) {
      statsBySession.set(stat.sessionId, stat);
      detailIds.add(Number(stat.lastId));
      if (stat.namedId) detailIds.add(Number(stat.namedId));
      const attentionId = Number(stat.attentionId ?? 0);
      if (attentionId > Number(stat.clearedId ?? 0)) detailIds.add(attentionId);
      const turnStartedId = Number(stat.turnStartedId ?? 0);
      if (turnStartedId && turnSessions.has(stat.sessionId)) detailIds.add(turnStartedId);
    }
    const detailRows = detailIds.size
      ? await this.db
          .select({ id: agentEvents.id, createdAt: agentEvents.createdAt, payloadEnc: agentEvents.payloadEnc })
          .from(agentEvents)
          .where(inArray(agentEvents.id, [...detailIds]))
      : [];
    const detailById = new Map(detailRows.map((row) => [Number(row.id), row]));

    // The close note's own row is what distinguishes "asked, not claimed yet"
    // from "the agent honoured it and left" -- both leave presence at 'idle',
    // and close_requested_at is never cleared, so it cannot tell them apart.
    const closeRows = sessionIds.length
      ? await this.db
          .select({
            id: agentMessages.id,
            sessionId: agentMessages.sessionId,
            status: agentMessages.status,
            createdAt: agentMessages.createdAt,
          })
          .from(agentMessages)
          .where(and(inArray(agentMessages.sessionId, sessionIds), eq(agentMessages.kind, 'close')))
          .orderBy(desc(agentMessages.id))
      : [];
    const closeBySession = new Map<string, (typeof closeRows)[number]>();
    for (const row of closeRows) {
      if (!closeBySession.has(row.sessionId)) closeBySession.set(row.sessionId, row);
    }

    // A heartbeat can commit while the reads await MySQL. Observe after those
    // reads so valid new contact is not mistaken for a future timestamp. Tests
    // may supply a fixed observation instant to exercise exact boundaries.
    const snapshotTime = at ?? Date.now();
    const offlineBefore = snapshotTime - this.env.AGENT_PORTAL_HEARTBEAT_FRESH_SECONDS * 1000;
    const relayBefore = snapshotTime - this.env.AGENT_PORTAL_RELAY_FRESH_SECONDS * 1000;
    const workingBefore = snapshotTime - this.workingMaxSeconds() * 1000;
    const fleet = await readFleetEngineState(this.db);
    const notices = sessionIds.length ? await this.db.select().from(agentChatNotices).where(and(inArray(agentChatNotices.sessionId, sessionIds), isNull(agentChatNotices.resolvedAt))).orderBy(desc(agentChatNotices.eventId)) : [];
    const severityRank: Record<string,number> = {important:1,critical:2,blocker:3};
    notices.sort((a,b) => (severityRank[b.severity] ?? 0) - (severityRank[a.severity] ?? 0));
    const sessions = rows.map(({ session, host }) => {
      const heartbeatFresh = bridgeHostAvailable(session, host, snapshotTime, fleet) &&
        isFreshPresenceTimestamp(session.heartbeatAt, offlineBefore, snapshotTime);
      const effectiveStatus = LIVE_SESSION_STATE_SET.has(session.status) && !heartbeatFresh ? 'offline' : session.status;
      const relayReady = !session.endedAt && heartbeatFresh && (session.receiver ? receiverReady(session.receiver, 'portal', snapshotTime) : session.relayEnabled === 1 &&
        isFreshPresenceTimestamp(session.relayHeartbeatAt, relayBefore, snapshotTime));

      // A session with no events yet (registered, `server:started` not committed)
      // produces no aggregate row at all.
      const stats = statsBySession.get(session.id);
      const lastEvent = stats ? detailById.get(Number(stats.lastId)) : undefined;

      // `working` is deliberately independent of relay freshness. The `#afk`
      // loop is wait -> accept -> execute -> say -> wait, and nothing polls
      // during execute -- so gating this on relayReady would report a genuinely
      // busy agent as "Not listening", which is the ambiguity the state exists
      // to remove. The ceiling is what keeps that honest: past it the turn is
      // presumed dead and the session falls back through the normal ladder.
      const turnStartedEvent = session.activeTurnId
        ? detailById.get(Number(stats?.turnStartedId ?? 0))
        : undefined;
      const turnStartedAt = turnStartedEvent?.createdAt ?? null;
      // An unknown start time cannot be aged out, so treat it as expired rather
      // than as a turn that has been running forever.
      const working =
        !session.endedAt && heartbeatFresh && Boolean(session.activeTurnId) &&
        isFreshPresenceTimestamp(turnStartedAt, workingBefore, snapshotTime);

      const presence: AgentPresence = session.endedAt
        ? 'ended'
        : !heartbeatFresh
          ? 'offline'
          : working
            ? 'working'
            : relayReady
              ? 'listening'
              : 'idle';

      // An ended session cannot be answered, so its notice must stop counting
      // as outstanding -- otherwise a crashed agent sits in "Needs you" for the
      // whole retention window with no action that clears it. There is no
      // cursor to write here: attention is derived from `attentionId >
      // clearedId`, and manufacturing a `close_requested` event would invent an
      // operator action that never happened. Gating the projection is the fix.
      // The notice stays in the timeline; only the badge is released.
      const attentionId = Number(stats?.attentionId ?? 0);
      const attentionRow =
        !session.endedAt && attentionId > Number(stats?.clearedId ?? 0)
          ? detailById.get(attentionId)
          : undefined;
      const activity = activityView(session, snapshotTime, Boolean(promptBySession.get(session.id)));
      const attentionPayload = attentionRow ? this.decodeJson<Record<string, unknown>>(attentionRow.payloadEnc, {}) : null;
      const closeRow = closeBySession.get(session.id);
      const named = detailById.get(Number(stats?.namedId ?? 0));
      const naming = named ? this.decodeJson<Record<string, unknown>>(named.payloadEnc, {}) : null;
      const taskTitle = naming?.native_session_id === (session.upstreamSessionId ?? null) && typeof naming?.name === 'string' ? naming.name : null;

      return {
        id: session.id,
        reboot: rebootBySession.get(session.id) ?? null,
        engine: session.engine,
        host: host.fqdn,
        host_id: session.hostId,
        username: session.username,
        cwd: session.cwd,
        launch_name: session.launchName ?? null,
        task_title: taskTitle,
        session_name: namedSessionTitle(session.launchName, taskTitle),
        invocation_kind: session.invocationKind,
        upstream_session_id: session.upstreamSessionId,
        // Retained for compatibility only. See AGENT_PRESENCE_STATES: this field
        // is not a liveness signal. Read `presence`.
        status: effectiveStatus,
        presence,
        activity,
        relay_ready: relayReady,
        receiver: receiverView(session.receiver, snapshotTime),
        relay_enabled: session.relayEnabled === 1,
        relay_heartbeat_at: session.relayHeartbeatAt,
        active_turn_id: session.activeTurnId,
        active_turn_started_at: working ? turnStartedAt : null,
        started_at: session.startedAt,
        heartbeat_at: session.heartbeatAt,
        last_event_at: lastEvent?.createdAt ?? null,
        notices: notices.filter(n => n.sessionId === session.id).map(n => ({ summary: this.decodeJson<Record<string, unknown>>(n.payloadEnc, {}).summary ?? null, id: n.id, severity: n.severity, since: n.createdAt })),
        attention: notices.some(n => n.sessionId === session.id)
          ? (() => { const n = notices.find(n => n.sessionId === session.id)!; return { summary: this.decodeJson<Record<string, unknown>>(n.payloadEnc, {}).summary ?? null, id: n.id, severity: n.severity, since: n.createdAt }; })()
          : attentionRow && attentionPayload && attentionApplies(attentionPayload, session.activity, activity)
          ? {
              since: attentionRow.createdAt,
              summary: (attentionPayload.summary as string | undefined) ?? null,
            }
          : null,
        ended_at: session.endedAt,
        expires_at: session.expiresAt,
        close_requested_at: session.closeRequestedAt,
        close: closeRow
          ? { requested_at: session.closeRequestedAt ?? closeRow.createdAt, state: closeState(closeRow.status) }
          : null,
        read_only: Boolean(session.endedAt),
        pending_prompt: promptBySession.get(session.id) ?? null,
      };
    });
    return { generated_at: new Date(snapshotTime).toISOString(), sessions };
  }

  /**
   * Owner mode adds `deliveries` (S6) and decorates `user_message` events with
   * `client_message_id` and `delivery`, both from owner RAM; the legacy path omits them.
   */
  async listEvents(sessionId: string, after = 0, limit = 250, tail = false): Promise<{ events: Array<Record<string, unknown>>; next_cursor: number; deliveries?: Array<Record<string, unknown>> }> {
    const owned = this.owned();
    if (!owned) return await this.listEventsRows(sessionId, after, limit, tail);
    const page = await this.listEventsRows(sessionId, after, limit, tail);
    return { events: owned.decorateEvents(sessionId, page.events as Array<{ type?: unknown; payload: Record<string, unknown> }>), next_cursor: page.next_cursor, deliveries: owned.deliveries(sessionId) };
  }

  private async listEventsRows(sessionId: string, after: number, limit: number, tail: boolean): Promise<{ events: Array<Record<string, unknown>>; next_cursor: number }> {
    const owner = ownerRuntimeFor(this.db);
    if (owner) { owner.assertOwner(); const session = visiblePortalSession(owner.state.snapshot(),sessionId); if (!tail && session.portalEventCursor <= after) return {events:[],next_cursor:Math.max(0,Math.trunc(after))}; }
    await this.requireVisibleSession(sessionId);
    const bounded = Math.max(1, Math.min(500, Math.trunc(limit)));
    if (tail) {
      const rows = await this.db
        .select()
        .from(agentEvents)
        .where(eq(agentEvents.sessionId, sessionId))
        .orderBy(desc(agentEvents.id))
        .limit(bounded);
      rows.reverse();
      const events = rows.map((event) => ({
        cursor: event.id,
        session_id: event.sessionId,
        type: event.eventType,
        source: event.source,
        payload: this.decodeJson<Record<string, unknown>>(event.payloadEnc, {}),
        created_at: event.createdAt,
      }));
      return { events, next_cursor: rows.at(-1)?.id ?? 0 };
    }
    const rows = await this.db
      .select()
      .from(agentEvents)
      .where(and(eq(agentEvents.sessionId, sessionId), gt(agentEvents.id, Math.max(0, Math.trunc(after)))))
      .orderBy(asc(agentEvents.id))
      .limit(bounded);
    const events = rows.map((event) => ({
      cursor: event.id,
      session_id: event.sessionId,
      type: event.eventType,
      source: event.source,
      payload: this.decodeJson<Record<string, unknown>>(event.payloadEnc, {}),
      created_at: event.createdAt,
    }));
    return { events, next_cursor: rows.at(-1)?.id ?? Math.max(0, Math.trunc(after)) };
  }

  async listEventsAfter(after = 0, limit = 250, sessionId?: string): Promise<{ events: Array<Record<string, unknown>>; next_cursor: number }> {
    const owner = ownerRuntimeFor(this.db); if (owner) { owner.assertOwner(); const snapshot=owner.state.snapshot(); const head=sessionId?visiblePortalSession(snapshot,sessionId).portalEventCursor:Number(snapshot.setting('owner_portal_event_id')??0); if(head<=after)return{events:[],next_cursor:Math.max(0,Math.trunc(after))}; }
    const bounded = Math.max(1, Math.min(500, Math.trunc(limit)));
    const rows = await this.db
      .select()
      .from(agentEvents)
      .where(and(
        gt(agentEvents.id, Math.max(0, Math.trunc(after))),
        sessionId ? eq(agentEvents.sessionId, sessionId) : undefined,
      ))
      .orderBy(asc(agentEvents.id))
      .limit(bounded);
    const events = rows.map((event) => ({
      cursor: event.id,
      session_id: event.sessionId,
      type: event.eventType,
      source: event.source,
      payload: this.decodeJson<Record<string, unknown>>(event.payloadEnc, {}),
      created_at: event.createdAt,
    }));
    return { events, next_cursor: rows.at(-1)?.id ?? Math.max(0, Math.trunc(after)) };
  }

  async latestEventCursor(): Promise<number> {
    const owner=ownerRuntimeFor(this.db);if(owner){owner.assertOwner();return Number(owner.state.snapshot().setting('owner_portal_event_id')??0);}
    const rows = await this.db.select({ id: agentEvents.id }).from(agentEvents).orderBy(desc(agentEvents.id)).limit(1);
    return rows[0]?.id ?? 0;
  }

  async enqueueMessage(actor: PortalActor, input: { sessionId: string; clientMessageId: string; content: string; metadata?: ChatMetadata }): Promise<Record<string, unknown>> {
    const owner = this.owned(); if (owner) { return await owner.enqueue(actor,input,'message') as Record<string,unknown>; }
    const metadata = chatMetadataSchema.parse(input.metadata ?? {});
    const content = metadata.attachments?.length && !input.content.trim() ? '' : normalizeMessage(input.content);
    const clientMessageId = normalizeUuid(input.clientMessageId, 'client_message_id');
    const messageId = randomUUID();
    const now = nowIso();
    const { inserted, ready } = await this.db.transaction(async (tx) => {
      await this.requirePortalEnabledLocked(tx);
      const user = await this.requireActorLocked(tx, actor, now);
      const session = await this.requireVisibleSessionLocked(tx, input.sessionId, now);
      const raced = await this.findMessageByClientId(input.sessionId, clientMessageId, tx, true);
      if (raced) {
        this.assertMessageIdempotency(raced, user, 'message', null, content);
        this.assertMetadata(raced, metadata);
        return { inserted: raced, ready: await this.assertRelayReady(session, tx, { holdMessage: true }).catch(() => false) };
      }
      this.assertLiveSession(session);
      const ready = await this.assertRelayReady(session, tx, { holdMessage: true });
      await this.expireQueuedLocked(tx, input.sessionId, now);
      if (!ready) {
        const [waiting] = await tx
          .select({ value: count() })
          .from(agentMessages)
          .where(and(eq(agentMessages.sessionId, input.sessionId), eq(agentMessages.kind, 'message'), inArray(agentMessages.status, ['queued', 'leased'])));
        if (Number(waiting?.value ?? 0) >= AGENT_PORTAL_MAX_WAITING_MESSAGES) throw queueFullError();
      }
      await new ChatAttachments(this.db, this.keyring, this.env.DATA_ROOT ?? 'storage').link(tx, input.sessionId, metadata, `admin:${user.id}`);
      await tx.insert(agentMessages).values({
        messageId,
        sessionId: input.sessionId,
        ...actorColumns(user),
        kind: 'message',
        promptId: null,
        clientMessageId,
        contentEnc: this.encodeText(content),
        metadataEnc: this.encodeJson(metadata),
        status: 'queued',
        attempts: 0,
        nextAttemptAt: now,
        leaseOwner: null,
        leaseUntil: null,
        upstreamId: null,
        lastError: null,
        acceptedAt: null,
        canceledAt: null,
        createdAt: now,
        updatedAt: now,
      });
      await this.insertPortalMessageEvent(tx, input.sessionId, messageId, {
        message_id: messageId,
        text: content,
        ...metadata,
        author: user.displayName,
        delivery_status: 'queued',
      }, now);
      const rows = await tx.select().from(agentMessages).where(eq(agentMessages.messageId, messageId)).limit(1);
      if (!rows[0]) throw new ServiceUnavailableError('Message queue insert was not readable', 'agent_message_write_failed');
      return { inserted: rows[0], ready };
    });
    wsPublisher.publish('agent_portal.sessions.changed', { session_id: input.sessionId });
    return { ...messageView(inserted), waiting_for_receiver: inserted.status === 'queued' && !ready };
  }

  /** Operator withdrawal of a queued message; leased or finished rows are not cancelable. */
  async cancelMessage(actor: PortalActor, input: { sessionId: string; messageId: string }): Promise<Record<string, unknown>> {
    const owner = this.owned(); if (owner) { return await owner.cancelMessage(actor, input) as Record<string, unknown>; }
    const messageId = normalizeUuid(input.messageId, 'message_id');
    const now = nowIso();
    const result = await this.db.transaction(async (tx) => {
      await this.requirePortalEnabledLocked(tx);
      const user = await this.requireActorLocked(tx, actor, now);
      await this.requireVisibleSessionLocked(tx, input.sessionId, now);
      const [row] = await tx.select().from(agentMessages).where(eq(agentMessages.messageId, messageId)).limit(1).for('update');
      if (!row || row.sessionId !== input.sessionId) throw new NotFoundError('Message not found', 'agent_message_not_found');
      if (row.status === 'canceled') return { ...messageView(row), already_canceled: true };
      if (row.status !== 'queued' || row.kind !== 'message')
        throw new ConflictError('Message can no longer be canceled', 'agent_message_not_cancelable', { status: row.status, kind: row.kind });
      await tx.update(agentMessages)
        .set({ status: 'canceled', canceledAt: now, leaseOwner: null, leaseUntil: null, updatedAt: now })
        .where(eq(agentMessages.id, row.id));
      const payload = normalizeEvent('message_canceled', {
        message_id: row.messageId,
        summary: `Canceled by ${user.displayName} before delivery.`,
        delivery_status: 'canceled',
        author: user.displayName,
        canceled_by: 'operator',
      }).payload;
      await tx.insert(agentEvents).values({
        sessionId: row.sessionId,
        clientEventId: `portal:message-cancel:${row.messageId}`,
        eventType: 'message_canceled',
        source: 'portal',
        payloadEnc: this.encodeJson(payload),
        createdAt: now,
      });
      return { ...messageView({ ...row, status: 'canceled', canceledAt: now, leaseOwner: null, leaseUntil: null, updatedAt: now }), already_canceled: false };
    });
    if (!result.already_canceled) wsPublisher.publish('agent_portal.sessions.changed', { session_id: input.sessionId });
    return result;
  }

  /** Lazy TTL sweep for one session; claim applies the same rule while delivering. */
  private async expireQueuedLocked(tx: AgentPortalDb, sessionId: string, now: string): Promise<void> {
    const cutoff = isoOffsetSeconds(-AGENT_PORTAL_QUEUED_MESSAGE_TTL_SECONDS, new Date(now));
    const rows = await tx.select().from(agentMessages)
      .where(and(eq(agentMessages.sessionId, sessionId), eq(agentMessages.kind, 'message'), eq(agentMessages.status, 'queued'), eq(agentMessages.attempts, 0), lte(agentMessages.createdAt, cutoff)))
      .for('update');
    for (const row of rows) {
      await tx.update(agentMessages)
        .set({ status: 'canceled', canceledAt: now, leaseOwner: null, leaseUntil: null, updatedAt: now })
        .where(eq(agentMessages.id, row.id));
      await this.announceUndelivered(row, now, tx);
    }
  }

  async answerPrompt(actor: PortalActor, input: { sessionId: string; promptId: string; clientMessageId: string; answer: string; version?: number; metadata?: ChatMetadata }): Promise<Record<string, unknown>> {
    const owner = this.owned(); if (owner) { return await owner.enqueue(actor,input,'answer') as Record<string,unknown>; }
    const metadata = chatMetadataSchema.parse(input.metadata ?? {});
    const answer = metadata.attachments?.length && !input.answer.trim() ? '' : normalizeMessage(input.answer);
    const clientMessageId = normalizeUuid(input.clientMessageId, 'client_message_id');
    const messageId = randomUUID();
    const now = nowIso();
    const inserted = await this.db.transaction(async (tx) => {
      await this.requirePortalEnabledLocked(tx);
      const user = await this.requireActorLocked(tx, actor, now);
      const session = await this.requireVisibleSessionLocked(tx, input.sessionId, now);
      const raced = await this.findMessageByClientId(input.sessionId, clientMessageId, tx, true);
      if (raced) {
        this.assertMessageIdempotency(raced, user, 'answer', input.promptId, answer);
        this.assertMetadata(raced, metadata);
        return raced;
      }
      this.assertLiveSession(session);
      await this.assertRelayReady(session, tx);
      const prompts = await tx
        .select()
        .from(agentPrompts)
        .where(and(eq(agentPrompts.id, input.promptId), eq(agentPrompts.sessionId, input.sessionId)))
        .limit(1)
        .for('update');
      const prompt = prompts[0];
      if (!prompt) throw new NotFoundError('Prompt not found', 'agent_prompt_not_found');
      if (prompt.status !== 'open') {
        throw new ConflictError('Prompt was already answered', 'already_answered', {
          answered_by_user_id: prompt.answeredByUserId,
          answered_at: prompt.answeredAt,
        });
      }
      if (input.version !== undefined && input.version !== prompt.version) {
        throw new ConflictError('Prompt version changed', 'prompt_version_conflict', { current_version: prompt.version });
      }
      const choices = prompt.choicesEnc ? this.decodeJson<Array<{ label: string; value: string }>>(prompt.choicesEnc, []) : (prompt.optionsEnc ? this.decodeJson<string[]>(prompt.optionsEnc, []) : []).map(value => ({ label: value, value }));
      if (!validAnswer(prompt.answerMode ?? 'both', choices, answer, metadata.choice_value)) throw new ValidationError('Answer is not allowed for this question');
      if (prompt.expiresAt && prompt.expiresAt <= now) throw new ConflictError('Question expired');
      await new ChatAttachments(this.db, this.keyring, this.env.DATA_ROOT ?? 'storage').link(tx, input.sessionId, metadata, `admin:${user.id}`);
      await tx.insert(agentMessages).values({
        messageId,
        sessionId: input.sessionId,
        ...actorColumns(user),
        kind: 'answer',
        promptId: input.promptId,
        clientMessageId,
        contentEnc: this.encodeText(answer),
        metadataEnc: this.encodeJson(metadata),
        status: 'queued',
        attempts: 0,
        nextAttemptAt: now,
        leaseOwner: null,
        leaseUntil: null,
        upstreamId: null,
        lastError: null,
        acceptedAt: null,
        canceledAt: null,
        createdAt: now,
        updatedAt: now,
      });
      await tx
        .update(agentPrompts)
        .set({
          status: 'answered',
          answeredByUserId: user.id,
          answerMessageId: messageId,
          answeredAt: now,
          version: prompt.version + 1,
        })
        .where(eq(agentPrompts.id, prompt.id));
      await this.insertPortalMessageEvent(tx, input.sessionId, messageId, {
        message_id: messageId,
        prompt_id: input.promptId,
        text: answer,
        ...metadata,
        author: user.displayName,
        delivery_status: 'queued',
      }, now);
      const rows = await tx.select().from(agentMessages).where(eq(agentMessages.messageId, messageId)).limit(1);
      if (!rows[0]) throw new ServiceUnavailableError('Answer queue insert was not readable', 'agent_message_write_failed');
      return rows[0];
    });
    wsPublisher.publish('agent_portal.sessions.changed', { session_id: input.sessionId });
    return messageView(inserted);
  }

  /**
   * Asks the running agent to wind down, delivering the operator's note through
   * the normal instruction queue so the agent can finish cleanly. Requires an
   * open relay: an undeliverable note is worse than none, because the operator
   * would believe the channel is closing when nothing received the request.
   * `forceClose` is the escalation when the relay is shut or the agent is gone.
   */
  async requestClose(
    actor: PortalActor,
    input: { sessionId: string; clientMessageId: string; note?: string },
  ): Promise<Record<string, unknown>> {
    const owner = this.owned(); if (owner) { return await owner.enqueue(actor,input,'close') as Record<string,unknown>; }
    const note = normalizeCloseNote(input.note);
    const clientMessageId = normalizeUuid(input.clientMessageId, 'client_message_id');
    const messageId = randomUUID();
    const now = nowIso();
    const result = await this.db.transaction(async (tx) => {
      await this.requirePortalEnabledLocked(tx);
      const user = await this.requireActorLocked(tx, actor, now);
      const session = await this.requireVisibleSessionLocked(tx, input.sessionId, now);
      const raced = await this.findMessageByClientId(input.sessionId, clientMessageId, tx, true);
      if (raced) {
        this.assertMessageIdempotency(raced, user, 'close', null, note);
        return { row: raced, requestedAt: session.closeRequestedAt ?? raced.createdAt };
      }
      this.assertLiveSession(session);
      await this.assertRelayReady(session, tx);
      await tx.insert(agentMessages).values({
        messageId,
        sessionId: input.sessionId,
        ...actorColumns(user),
        kind: 'close',
        promptId: null,
        clientMessageId,
        contentEnc: this.encodeText(note),
        status: 'queued',
        attempts: 0,
        nextAttemptAt: now,
        leaseOwner: null,
        leaseUntil: null,
        upstreamId: null,
        lastError: null,
        acceptedAt: null,
        canceledAt: null,
        createdAt: now,
        updatedAt: now,
      });
      // First close wins, and the value is never cleared: `cxx portal wait`
      // re-asserts relay_action=poll every iteration, so a rule that cleared it
      // on the agent's return would erase the request within a second.
      const requestedAt = session.closeRequestedAt ?? now;
      await tx
        .update(agentSessions)
        .set({ closeRequestedAt: requestedAt, updatedAt: now })
        .where(eq(agentSessions.id, input.sessionId));
      await this.insertPortalCloseEvent(tx, input.sessionId, `portal:close:${messageId}`, {
        message_id: messageId,
        summary: note,
        author: user.displayName,
        delivery_status: 'queued',
      }, now);
      const rows = await tx.select().from(agentMessages).where(eq(agentMessages.messageId, messageId)).limit(1);
      if (!rows[0]) throw new ServiceUnavailableError('Close request insert was not readable', 'agent_message_write_failed');
      return { row: rows[0], requestedAt };
    });
    wsPublisher.publish('agent_portal.sessions.changed', { session_id: input.sessionId });
    return {
      ...messageView(result.row),
      close_requested_at: result.requestedAt,
      close: { requested_at: result.requestedAt, state: closeState(result.row.status) },
    };
  }

  /**
   * Ends the session outright. Deliberately asserts neither liveness nor relay
   * readiness -- working against an agent that is offline or has closed its
   * relay is the entire point of the fallback.
   */
  async forceClose(
    actor: PortalActor,
    input: { sessionId: string; clientMessageId: string; note?: string },
  ): Promise<Record<string, unknown>> {
    const owner = this.owned(); if (owner) { return await owner.forceClose(actor,input) as Record<string,unknown>; }
    const note = normalizeCloseNote(input.note);
    const clientMessageId = normalizeUuid(input.clientMessageId, 'client_message_id');
    const eventId = `portal:close-force:${clientMessageId}`;
    const now = nowIso();
    const expiresAt = isoOffsetSeconds(historyRetentionHours(ownerRuntimeFor(this.db)?.state.snapshot(), this.env.AGENT_PORTAL_RETENTION_HOURS) * 3600);
    const result = await this.db.transaction(async (tx) => {
      await this.requirePortalEnabledLocked(tx);
      const user = await this.requireActorLocked(tx, actor, now);
      const session = await this.requireVisibleSessionLocked(tx, input.sessionId, now);
      const existing = await tx
        .select({ id: agentEvents.id })
        .from(agentEvents)
        .where(and(eq(agentEvents.sessionId, input.sessionId), eq(agentEvents.clientEventId, eventId)))
        .limit(1)
        .for('update');
      if (!existing[0]) {
        await this.insertPortalCloseEvent(tx, input.sessionId, eventId, {
          summary: note,
          author: user.displayName,
          delivery_status: 'forced',
        }, now);
      }
      // Must precede any liveness assertion: LIVE_SESSION_STATES excludes
      // completed/failed, so a second Force tap on an ended session would throw
      // instead of being the harmless no-op the UI expects.
      if (session.endedAt) {
        return {
          forced: false,
          already_ended: true,
          status: session.status,
          ended_at: session.endedAt,
          expires_at: session.expiresAt,
        };
      }
      await tx
        .update(agentSessions)
        .set({ closeRequestedAt: session.closeRequestedAt ?? now, updatedAt: now })
        .where(eq(agentSessions.id, input.sessionId));
      await this.applyTerminalState(tx, input.sessionId, 'completed', expiresAt, now);
      return {
        forced: true,
        already_ended: false,
        status: 'completed',
        ended_at: now,
        expires_at: expiresAt,
      };
    });
    wsPublisher.publish('agent_portal.sessions.changed', { session_id: input.sessionId });
    return result;
  }

  async claimMessage(sessionId: string, bridgeToken: string, claimId: string, hostId?: number, receiverGeneration?: string): Promise<ClaimedMessage | null> {
    const owner = this.owned(); if (owner) { return await owner.claim(sessionId,bridgeToken,claimId,hostId,receiverGeneration); }
    const leaseClaimId = normalizeUuid(claimId, 'claim_id');
    const authenticated = await this.authenticateBridge(sessionId, bridgeToken, hostId);
    for (;;) {
      const candidateRows = await this.db
        .select({
          id: agentMessages.id,
          adminUserId: agentMessages.adminUserId,
        })
        .from(agentMessages)
        .where(and(eq(agentMessages.sessionId, sessionId), inArray(agentMessages.status, ['queued', 'leased'])))
        .orderBy(asc(agentMessages.id))
        .limit(1);
      const candidate = candidateRows[0];
      const result = await this.db.transaction(async (tx): Promise<ClaimedMessage | null | 'retry'> => {
        await this.requirePortalEnabledLocked(tx);
        const authorLive = candidate ? await this.authorDeliverableLocked(tx, candidate) : false;
        const session = await this.requireBridgeSessionLocked(
          tx,
          sessionId,
          bridgeToken,
          authenticated.hostId,
        );
        if (await plannedRebootForSession(tx, sessionId)) return null;
        if (receiverState(session.receiver) && receiverState(session.receiver)?.generation !== receiverGeneration) {
          throw new ConflictError('Receiver generation changed', 'receiver_generation_changed');
        }
        await this.assertRelayReady(session, tx);
        const now = nowIso();
        await tx
          .update(agentSessions)
          .set({ heartbeatAt: now, relayHeartbeatAt: now, updatedAt: now })
          .where(eq(agentSessions.id, sessionId));
        if (!candidate) return null;
        const rows = await tx
          .select()
          .from(agentMessages)
          .where(eq(agentMessages.id, candidate.id))
          .limit(1)
          .for('update');
        const row = rows[0];
        if (!row || row.sessionId !== sessionId || (row.status !== 'queued' && row.status !== 'leased')) return 'retry';
        if (!authorLive) {
          await tx
            .update(agentMessages)
            .set({ status: 'canceled', canceledAt: now, leaseOwner: null, leaseUntil: null, updatedAt: now })
            .where(eq(agentMessages.id, row.id));
          await this.releaseUndeliveredAnswerPrompt(row, session, now, tx);
          await this.announceUndelivered(row, now, tx);
          return 'retry';
        }
        if (
          row.status === 'leased' &&
          row.leaseOwner === leaseClaimId &&
          row.leaseUntil &&
          row.leaseUntil > now
        ) {
          return {
            message_id: row.messageId,
            sequence: row.id,
            kind: normalizeClaimKind(row.kind),
            prompt_id: row.promptId,
            content: this.decodeText(row.contentEnc),
            metadata: row.metadataEnc ? this.decodeJson<ChatMetadata>(row.metadataEnc, {}) : {},
            attempts: row.attempts,
            lease_owner: leaseClaimId,
            created_at: row.createdAt,
          };
        }
        if (row.status === 'leased' && row.leaseUntil && row.leaseUntil > now) return null;
        if (row.status === 'queued' && row.nextAttemptAt > now) return null;
        if (queuedMessageExpired(row, Date.parse(now))) {
          await tx
            .update(agentMessages)
            .set({ status: 'canceled', canceledAt: now, leaseOwner: null, leaseUntil: null, updatedAt: now })
            .where(eq(agentMessages.id, row.id));
          await this.announceUndelivered(row, now, tx);
          return 'retry';
        }
        if (row.attempts >= AGENT_PORTAL_MAX_DELIVERY_ATTEMPTS) {
          await tx
            .update(agentMessages)
            .set({ status: 'dead', lastError: 'maximum delivery attempts reached', leaseOwner: null, leaseUntil: null, updatedAt: now })
            .where(eq(agentMessages.id, row.id));
          await this.releaseUndeliveredAnswerPrompt(row, session, now, tx);
          await this.announceUndelivered(row, now, tx);
          return 'retry';
        }
        const leaseUntil = isoOffsetSeconds(30);
        await tx
          .update(agentMessages)
          .set({ status: 'leased', attempts: row.attempts + 1, leaseOwner: leaseClaimId, leaseUntil, updatedAt: now })
          .where(eq(agentMessages.id, row.id));
        return {
          message_id: row.messageId,
          sequence: row.id,
          kind: normalizeClaimKind(row.kind),
          prompt_id: row.promptId,
          content: this.decodeText(row.contentEnc),
            metadata: row.metadataEnc ? this.decodeJson<ChatMetadata>(row.metadataEnc, {}) : {},
          attempts: row.attempts + 1,
          lease_owner: leaseClaimId,
          created_at: row.createdAt,
        };
      });
      if (result !== 'retry') return result;
    }
  }

  async acknowledgeMessage(sessionId: string, bridgeToken: string, input: { messageId: string; leaseOwner: string; outcome: PortalAckOutcome; upstreamId?: string | null; error?: string | null }, hostId?: number): Promise<Record<string, unknown>> {
    const owner = this.owned(); if (owner) { return await owner.ack(sessionId,bridgeToken,input,hostId) as Record<string,unknown>; }
    const authenticated = await this.authenticateBridge(sessionId, bridgeToken, hostId);
    const updated = await this.db.transaction(async (tx) => {
      await this.requirePortalEnabledLocked(tx);
      const session = await this.requireBridgeSessionLocked(
        tx,
        sessionId,
        bridgeToken,
        authenticated.hostId,
      );
      const rows = await tx
        .select()
        .from(agentMessages)
        .where(and(eq(agentMessages.sessionId, sessionId), eq(agentMessages.messageId, input.messageId)))
        .limit(1)
        .for('update');
      const row = rows[0];
      if (!row) throw new NotFoundError('Message not found', 'agent_message_not_found');
      if (row.status === 'accepted' && row.leaseOwner === input.leaseOwner && input.outcome === 'undelivered') {
        const now = nowIso(),
          change = { status: 'dead', lastError: normalizeOptionalText(input.error, 2000) ?? 'not delivered', leaseUntil: null, terminalReason: 'not_delivered', updatedAt: now };
        await tx.update(agentMessages).set(change).where(eq(agentMessages.id, row.id));
        if (row.upstreamId)
          await tx.update(agentSessions).set({ activeTurnId: null, updatedAt: now })
            .where(and(eq(agentSessions.id, sessionId), eq(agentSessions.activeTurnId, row.upstreamId), isNull(agentSessions.endedAt)));
        await this.releaseUndeliveredAnswerPrompt(row, session, now, tx);
        return { ...row, ...change };
      }
      if (row.status === 'accepted') {
        if (row.leaseOwner !== input.leaseOwner || input.outcome !== 'accepted' || row.upstreamId !== normalizeOptionalText(input.upstreamId, 255)) {
          throw new ConflictError('Acceptance receipt belongs to a different claim or payload', 'agent_message_lease_lost');
        }
        return row;
      }
      if (row.status !== 'leased' || row.leaseOwner !== input.leaseOwner) {
        throw new ConflictError('Message lease is no longer owned by this bridge', 'agent_message_lease_lost');
      }
      const now = nowIso();
      if (input.outcome === 'accepted') {
        if (!row.leaseUntil || row.leaseUntil <= now) {
          throw new ConflictError('Message lease expired before acceptance', 'agent_message_lease_lost');
        }
        const upstreamId = normalizeOptionalText(input.upstreamId, 255);
        await tx
          .update(agentMessages)
          // Retain the claim as receipt correlation, not as an active lease.
          .set({ status: 'accepted', acceptedAt: now, upstreamId, lastError: null, leaseUntil: null, updatedAt: now })
          .where(eq(agentMessages.id, row.id));
        const acceptedPayload = normalizeEvent('message_accepted', {
          message_id: row.messageId,
          upstream_id: upstreamId,
          delivery_status: 'accepted',
        }).payload;
        await tx.insert(agentEvents).values({
          sessionId,
          clientEventId: `server:accepted:${row.messageId}`,
          eventType: 'message_accepted',
          source: 'bridge',
          payloadEnc: this.encodeJson(acceptedPayload),
          createdAt: now,
        });
        await tx
          .update(agentSessions)
          .set({ status: 'active', ...(upstreamId ? { activeTurnId: upstreamId } : {}), updatedAt: now })
          .where(and(eq(agentSessions.id, sessionId), isNull(agentSessions.endedAt)));
      } else if (input.outcome !== 'failed' && row.attempts < AGENT_PORTAL_MAX_DELIVERY_ATTEMPTS) {
        await tx
          .update(agentMessages)
          .set({
            status: 'queued',
            nextAttemptAt: isoOffsetSeconds(backoffSeconds(row.attempts)),
            lastError: normalizeOptionalText(input.error, 2000),
            leaseOwner: null,
            leaseUntil: null,
            updatedAt: now,
          })
          .where(eq(agentMessages.id, row.id));
      } else {
        await tx
          .update(agentMessages)
          .set({ status: 'dead', lastError: normalizeOptionalText(input.error, 2000) ?? 'delivery failed', leaseOwner: null, leaseUntil: null, updatedAt: now })
          .where(eq(agentMessages.id, row.id));
        await this.releaseUndeliveredAnswerPrompt(row, session, now, tx);
      }
      const refreshed = await tx.select().from(agentMessages).where(eq(agentMessages.id, row.id)).limit(1);
      return refreshed[0]!;
    });
    wsPublisher.publish('agent_portal.sessions.changed', { session_id: sessionId });
    return messageView(updated);
  }

  /**
   * `abandonedGraceUntil` holds the abandonment sweep back after an API start.
   * A bridge lapses after AGENT_PORTAL_BRIDGE_TTL_SECONDS without a heartbeat,
   * and while the API was down nobody could heartbeat. Sweeping on the first
   * tick ended every live lifecycle the outage had outlasted before its wrapper
   * could reconnect and renew through the recoverable `agent_bridge_expired`
   * path; the ended session then answered `agent_session_finished` for good.
   */
  async purgeExpired(options: { abandonedGraceUntil?: string } = {}): Promise<{
    sessions: number;
    browser_sessions: number;
    abandoned_sessions: number;
    stale_turns: number;
  }> {
    const owner = ownerRuntimeFor(this.db);
    if (owner) {
      const before = owner.state.snapshot();
      for (const family of ['turns', 'portal'] as const) await runOwnerPortalRetention(this.db, owner, this.env, { key: `history:${family}`, revision: 'manual', dueAt: 0 });
      for (const session of before.sessions.all()) if (!session.endedAt && session.receiver) await runOwnerPortalRetention(this.db, owner, this.env, { key: `receiver:${session.id}`, revision: 'manual', dueAt: 0 });
      const after = owner.state.snapshot();
      return { sessions: Math.max(0, before.sessions.size - after.sessions.size), browser_sessions: 0, abandoned_sessions: 0,
        stale_turns: before.sessions.all().filter(row => row.activeTurnId && !after.sessions.get(row.id)?.activeTurnId).length };
    }
    const now = nowIso();
    const staleTurns = await this.clearStaleTurns(now);
    await this.expireDisconnectedReceiverPrompts(now);
    const abandonedSessions = options.abandonedGraceUntil && now < options.abandonedGraceUntil
      ? 0
      : await this.expireAbandonedSessions(now);
    const ids = await this.db.transaction(async tx => {
      const cutoff = isoOffsetSeconds(-86400);
      const expired = await tx.select({ id: agentSessions.id }).from(agentSessions)
        .where(and(lte(agentSessions.expiresAt, now), isNotNull(agentSessions.endedAt),
          sql`NOT ${protectedSession(sql`${agentSessions.id}`, sql`${agentSessions.agentBusAddressId}`)}`,
          sql`NOT EXISTS (SELECT 1 FROM agent_chat_notices n WHERE n.session_id = ${agentSessions.id} COLLATE utf8mb4_unicode_ci AND n.resolved_at IS NULL AND n.created_at > ${cutoff})`))
        .orderBy(asc(agentSessions.expiresAt)).limit(100).for('update');
      const ids = expired.map(row => row.id);
      if (!ids.length) return ids;
      await releaseAgentMessagingBindingsLocked(tx, ids, now);
      const list = sql.join(ids.map(id => sql`${id}`), sql`,`);
      await tx.execute(sql`UPDATE agent_chat_attachments SET status = 'retired' WHERE session_id IN (${list})`);
      await tx.execute(sql`DELETE FROM companion_follows WHERE session_id IN (${list})`);
      await tx.execute(sql`DELETE FROM host_daemon_portal_bindings WHERE portal_session_id IN (${list})`);
      await tx.execute(sql`DELETE FROM agent_native_controls WHERE session_id IN (${list})`);
      await tx.execute(sql`DELETE FROM agent_scope_members WHERE session_id IN (${list})`);
      await tx.execute(sql`DELETE FROM agent_resource_claims WHERE session_id IN (${list})`);
      await tx.delete(agentMessages).where(inArray(agentMessages.sessionId, ids));
      await tx.delete(agentPrompts).where(inArray(agentPrompts.sessionId, ids));
      await tx.delete(agentEvents).where(inArray(agentEvents.sessionId, ids));
      await tx.delete(agentChatNotices).where(inArray(agentChatNotices.sessionId, ids));
      await tx.delete(agentSessions).where(inArray(agentSessions.id, ids));
      return ids;
    });
    if (ids.length) wsPublisher.publish('agent_portal.sessions.changed', { purged: ids.length });
    return {
      sessions: ids.length,
      browser_sessions: 0,
      abandoned_sessions: abandonedSessions,
      stale_turns: staleTurns,
    };
  }

  async health(): Promise<Record<string, unknown>> {
    const owner = this.owned(); if (owner) { return owner.health(); }
    const [sessions, queued, dead] = await Promise.all([
      this.db.select({ value: count() }).from(agentSessions).where(inArray(agentSessions.status, [...LIVE_SESSION_STATES])),
      this.db.select({ value: count() }).from(agentMessages).where(inArray(agentMessages.status, ['queued', 'leased'])),
      this.db.select({ value: count() }).from(agentMessages).where(eq(agentMessages.status, 'dead')),
    ]);
    return {
      active_sessions: Number(sessions[0]?.value ?? 0),
      queued_messages: Number(queued[0]?.value ?? 0),
      dead_messages: Number(dead[0]?.value ?? 0),
    };
  }

  private async addEventInternal(
    sessionId: string,
    input: AgentEventInput,
    options: EventTransactionOptions = {},
  ): Promise<Record<string, unknown>> {
    const owner = this.owned();
    if (owner) return await owner.addEvent(sessionId, input, options) as Record<string, unknown>;
    input = inlineChatEvent(input);
    if (!AGENT_EVENT_TYPE_SET.has(input.type)) throw new ValidationError('Unsupported agent event type', { param: 'type' });
    const clientEventId = normalizeEventId(input.clientEventId);
    const normalized = normalizeEvent(input.type, input.payload ?? {});
    if (normalized.prompt) {
      normalized.payload.prompt_id = normalized.prompt.id;
      normalized.payload.prompt_version = 1;
    }
    const result = await this.db.transaction(async (tx) => {
      await this.requirePortalEnabledLocked(tx);
      const session = options.bridge
        ? await this.requireBridgeSessionLocked(
            tx,
            sessionId,
            options.bridge.token,
            options.bridge.hostId,
            options.bridge.allowEnded,
          )
        : await this.requireVisibleSessionLocked(tx, sessionId, nowIso());
      if (options.terminal && session.endedAt && session.status !== options.terminal.status) {
        throw new ConflictError('Agent session already ended with a different status', 'agent_session_finished');
      }
      if (input.type === 'session_named') {
        const expectedNative = normalized.payload.native_session_id;
        if (expectedNative !== undefined && expectedNative !== session.upstreamSessionId) {
          throw new ConflictError('Native session changed before naming', 'agent_session_name_stale');
        }
        normalized.payload.native_session_id = session.upstreamSessionId;
      }
      const existing = await tx
        .select()
        .from(agentEvents)
        .where(and(eq(agentEvents.sessionId, sessionId), eq(agentEvents.clientEventId, clientEventId)))
        .limit(1)
        .for('update');
      if (existing[0]) {
        const payload = this.decodeJson<Record<string, unknown>>(existing[0].payloadEnc, {});
        this.assertEventIdempotency(existing[0], input, normalized.payload, payload);
        if (options.terminal && !session.endedAt) {
          await this.applyTerminalState(tx, sessionId, options.terminal.status, options.terminal.expiresAt, nowIso(), options.terminal.watchdogFailure);
        }
        return { row: existing[0], payload };
      }
      if (input.type === 'attention' && normalized.payload.wait_reason === 'approval' &&
        !attentionApplies(normalized.payload, session.activity, activityView(session)))
        throw new ConflictError('Terminal approval is no longer pending', 'approval_wait_changed');
      if (input.type === 'message_read' || input.type === 'message_processing') {
        const messageId = normalizeUuid(normalized.payload.message_id, 'message_id');
        const [message] = await tx.select().from(agentMessages)
          .where(and(eq(agentMessages.sessionId, sessionId), eq(agentMessages.messageId, messageId)))
          .limit(1).for('update');
        if (!message || message.status !== 'accepted' || !message.upstreamId || session.activeTurnId !== message.upstreamId) {
          throw new ConflictError('Message is not the current accepted instruction', 'agent_message_not_active');
        }
      }
      if (input.type === 'session_named' && normalized.payload.only_if_missing === true) {
        const [named] = await tx
          .select()
          .from(agentEvents)
          .where(and(eq(agentEvents.sessionId, sessionId), eq(agentEvents.eventType, 'session_named')))
          .orderBy(desc(agentEvents.id))
          .limit(1);
        if (named) {
          const payload = this.decodeJson<Record<string, unknown>>(named.payloadEnc, {});
          if (payload.native_session_id === session.upstreamSessionId) return { row: named, payload };
        }
      }
      const now = nowIso();
      if (normalized.prompt) {
        await tx
          .update(agentPrompts)
          .set({ status: 'expired', expiresAt: now })
          .where(and(eq(agentPrompts.sessionId, sessionId), eq(agentPrompts.status, 'open')));
        await tx.insert(agentPrompts).values({
          id: normalized.prompt.id,
          sessionId,
          eventId: null,
          questionEnc: this.encodeText(normalized.prompt.question),
          optionsEnc: normalized.prompt.options.length ? this.encodeJson(normalized.prompt.options) : null,
          answerMode: normalized.prompt.answerMode,
          choicesEnc: this.encodeJson(normalized.prompt.choices),
          status: 'open',
          answeredByUserId: null,
          answerMessageId: null,
          version: 1,
          createdAt: now,
          answeredAt: null,
          expiresAt: normalized.prompt.expiresAt,
        });
      }
      if (input.type === 'assistant_message' || input.type === 'waiting_input') await new ChatAttachments(this.db, this.keyring, this.env.DATA_ROOT ?? 'storage').link(tx, sessionId, chatMetadataSchema.parse({ attachments: normalized.payload.attachments, reply_to: normalized.payload.reply_to }), `agent:${sessionId}`);
      await tx.insert(agentEvents).values({
        sessionId,
        clientEventId,
        eventType: input.type,
        source: input.source,
        payloadEnc: this.encodeJson(normalized.payload),
        createdAt: now,
      });
      const inserted = await tx
        .select()
        .from(agentEvents)
        .where(and(eq(agentEvents.sessionId, sessionId), eq(agentEvents.clientEventId, clientEventId)))
        .limit(1);
      const row = inserted[0];
      if (!row) throw new ServiceUnavailableError('Agent event insert was not readable', 'agent_event_write_failed');
      if (input.type === 'attention_resolved' && normalized.payload.notice_id) {
        const [target] = await tx.select().from(agentChatNotices).where(eq(agentChatNotices.id, String(normalized.payload.notice_id))).for('update');
        const files = new ChatAttachments(this.db, this.keyring, this.env.DATA_ROOT ?? 'storage');
        if (!target || await files.conversationKey(target.sessionId, tx) !== await files.conversationKey(sessionId, tx)) throw new NotFoundError('Notice not found');
        await tx.update(agentChatNotices).set({ resolvedAt: now }).where(eq(agentChatNotices.id,target.id));
        await tx.update(agentSessions).set({ expiresAt: isoOffsetSeconds(historyRetentionHours(ownerRuntimeFor(this.db)?.state.snapshot(), this.env.AGENT_PORTAL_RETENTION_HOURS) * 3600, new Date(now)) }).where(and(eq(agentSessions.id,target.sessionId),lt(agentSessions.expiresAt,now)));
        // Start the existing retention window after resolving a retained notice.
        // This also keeps an acknowledgement retry visible after the last notice closes.
        if (session.expiresAt && session.expiresAt <= now) await tx.update(agentSessions).set({ expiresAt: isoOffsetSeconds(historyRetentionHours(ownerRuntimeFor(this.db)?.state.snapshot(), this.env.AGENT_PORTAL_RETENTION_HOURS) * 3600, new Date(now)) }).where(eq(agentSessions.id, sessionId));
      }
      if (normalized.prompt) {
        await tx.update(agentPrompts).set({ eventId: row.id }).where(eq(agentPrompts.id, normalized.prompt.id));
      }
      if (options.terminal) {
        await this.applyTerminalState(tx, sessionId, options.terminal.status, options.terminal.expiresAt, now, options.terminal.watchdogFailure);
      } else if (input.type === 'waiting_input') {
        await tx
          .update(agentSessions)
          .set({ status: 'waiting', updatedAt: now })
          .where(and(eq(agentSessions.id, sessionId), isNull(agentSessions.endedAt)));
      }
      if (!options.terminal && (input.type === 'assistant_message' || input.type === 'message_accepted')) {
        await tx
          .update(agentSessions)
          .set({ status: 'active', updatedAt: now })
          .where(and(eq(agentSessions.id, sessionId), isNull(agentSessions.endedAt)));
      }
      return { row, payload: normalized.payload };
    });
    wsPublisher.publish('agent_portal.sessions.changed', { session_id: sessionId });
    return eventView(result.row, result.payload);
  }

  /**
   * Clears `active_turn_id` on live sessions whose turn has outlived the
   * working ceiling. Presence already ignores a stale turn, but leaving the
   * column set makes every later read re-derive the same answer and leaves the
   * field lying in API output.
   */
  private async clearStaleTurns(now: string): Promise<number> {
    const cutoff = isoOffsetSeconds(-this.workingMaxSeconds());
    const candidates = await this.db
      .select({ id: agentSessions.id })
      .from(agentSessions)
      .where(and(isNull(agentSessions.endedAt), isNotNull(agentSessions.activeTurnId)))
      // Each candidate costs a lookup and possibly an update, so this is
      // bounded per tick at the same 100 as expireAbandonedSessions below.
      // Anything left over is picked up on the next sweep.
      .limit(100);
    let cleared = 0;
    for (const candidate of candidates) {
      if (await plannedRebootForSession(this.db, candidate.id)) continue;
      const rows = await this.db
        .select({ createdAt: agentEvents.createdAt })
        .from(agentEvents)
        .where(and(eq(agentEvents.sessionId, candidate.id), eq(agentEvents.eventType, 'message_accepted')))
        .orderBy(desc(agentEvents.id))
        .limit(1);
      const startedAt = rows[0]?.createdAt ?? '';
      if (startedAt && startedAt > cutoff) continue;
      await this.db
        .update(agentSessions)
        .set({ activeTurnId: null, updatedAt: now })
        .where(and(eq(agentSessions.id, candidate.id), isNull(agentSessions.endedAt)));
      cleared += 1;
    }
    return cleared;
  }

  private async expireDisconnectedReceiverPrompts(now: string): Promise<void> {
    // A wrapper can keep its bridge alive after its native receiver dies. Its
    // unanswered questions no longer have a delivery path, even though the
    // overall session must remain available for a reconnect.
    const cutoff = new Date(Date.parse(now) - RECEIVER_FRESH_MS).toISOString();
    const candidates = await this.db.select({ id: agentPrompts.id, sessionId: agentPrompts.sessionId })
      .from(agentPrompts)
      .innerJoin(agentSessions, eq(agentSessions.id, agentPrompts.sessionId))
      .where(and(eq(agentPrompts.status, 'open'), isNull(agentSessions.endedAt), isNotNull(agentSessions.receiver),
        sql`(JSON_UNQUOTE(JSON_EXTRACT(${agentSessions.receiver}, '$.heartbeat_at')) <= ${cutoff}
          OR JSON_UNQUOTE(JSON_EXTRACT(${agentSessions.receiver}, '$.failure')) NOT IN ('', 'null')
          OR JSON_EXTRACT(${agentSessions.receiver}, '$.portal_closed') = true)`,
        sql`NOT EXISTS (SELECT 1 FROM host_daemon_portal_bindings b WHERE b.portal_session_id = ${agentSessions.id})`,
      ))
      .limit(100);
    for (const candidate of candidates) {
      const changed = await this.db.transaction(async (tx) => {
        const [session] = await tx.select().from(agentSessions).where(eq(agentSessions.id, candidate.sessionId)).for('update');
        if (!session || session.endedAt || !receiverState(session.receiver) || receiverReady(session.receiver, 'portal', Date.parse(now))) return false;
        if (await plannedRebootForSession(tx, session.id)) return false;
        // Companion Remote can resume a headless answer after native exit;
        // those prompts have a separate durable delivery owner.
        const [remote] = await tx.select().from(hostDaemonPortalBindings).where(eq(hostDaemonPortalBindings.portalSessionId, session.id)).limit(1);
        if (remote) return false;
        const [prompt] = await tx.select().from(agentPrompts).where(eq(agentPrompts.id, candidate.id)).for('update');
        if (!prompt || prompt.status !== 'open') return false;
        await tx.update(agentPrompts).set({ status: 'expired', expiresAt: now, version: sql`${agentPrompts.version} + 1` }).where(eq(agentPrompts.id, prompt.id));
        if (session.status === 'waiting') await tx.update(agentSessions).set({ status: 'active', updatedAt: now }).where(eq(agentSessions.id, session.id));
        return true;
      });
      if (changed) wsPublisher.publish('agent_portal.sessions.changed', { session_id: candidate.sessionId });
    }
  }

  private async expireAbandonedSessions(now: string): Promise<number> {
    const candidates = await this.db
      .select({ id: agentSessions.id })
      .from(agentSessions)
      .where(and(isNull(agentSessions.endedAt), lte(agentSessions.bridgeExpiresAt, now),
        // An interactive native wrapper may be asleep with an intact process.
        // Its expired bridge grants no authority; allow one day to re-register
        // before finalizing. Explicit finishes and unadvertised clients retain
        // the existing terminal contract.
        sql`NOT (COALESCE(JSON_EXTRACT(${agentSessions.adapterCapabilities}, '$.suspend_recovery_version'), 0) = 1
          AND ${agentSessions.invocationKind} = 'interactive'
          AND ${agentSessions.heartbeatAt} > ${isoOffsetSeconds(-86400, new Date(now))})`))
      .orderBy(asc(agentSessions.bridgeExpiresAt))
      .limit(100);
    let expired = 0;
    for (const candidate of candidates) {
      const changed = await this.db.transaction(async (tx) => {
        const rows = await tx
          .select()
          .from(agentSessions)
          .where(eq(agentSessions.id, candidate.id))
          .limit(1)
          .for('update');
        const session = rows[0];
        if (!session || session.endedAt || session.bridgeExpiresAt > now) return false;
        if ((session.adapterCapabilities as Record<string, unknown> | null)?.suspend_recovery_version === 1 &&
          session.invocationKind === 'interactive' && Date.parse(session.heartbeatAt) > Date.parse(now) - 86400_000) return false;
        const payload = { summary: 'Agent disconnected before finalization' };
        const existing = await tx
          .select()
          .from(agentEvents)
          .where(and(eq(agentEvents.sessionId, session.id), eq(agentEvents.clientEventId, ABANDONED_SESSION_EVENT_ID)))
          .limit(1)
          .for('update');
        let eventId = existing[0]?.id;
        if (!eventId) {
          await tx.insert(agentEvents).values({
            sessionId: session.id,
            clientEventId: ABANDONED_SESSION_EVENT_ID,
            eventType: 'failed',
            source: 'bridge',
            payloadEnc: this.encodeJson(payload),
            createdAt: now,
          });
          const inserted = await tx
            .select({ id: agentEvents.id })
            .from(agentEvents)
            .where(and(eq(agentEvents.sessionId, session.id), eq(agentEvents.clientEventId, ABANDONED_SESSION_EVENT_ID)))
            .limit(1);
          eventId = inserted[0]?.id;
        }
        if (!eventId) throw new ServiceUnavailableError('Abandoned event insert was not readable', 'agent_event_write_failed');
        await this.applyTerminalState(
          tx,
          session.id,
          'failed',
          isoOffsetSeconds(historyRetentionHours(ownerRuntimeFor(this.db)?.state.snapshot(), this.env.AGENT_PORTAL_RETENTION_HOURS) * 3600, new Date(session.heartbeatAt)),
          now,
        );
        return true;
      });
      if (changed) expired += 1;
    }
    return expired;
  }

  async authenticateBridge(
    sessionId: string,
    rawToken: string,
    hostId?: number,
    allowEnded = false,
  ): Promise<AgentSession> {
    const owner = this.owned(); if (owner) { return owner.authenticate(sessionId,rawToken,hostId,allowEnded); }
    await this.requireEnabled();
    const rows = await this.db
      .select({ session: agentSessions, host: hosts })
      .from(agentSessions)
      .innerJoin(hosts, eq(hosts.id, agentSessions.hostId))
      .where(eq(agentSessions.id, sessionId))
      .limit(1);
    const row = rows[0];
    const session = row?.session;
    if (!session || !safeHashEqual(sha256(rawToken ?? ''), session.bridgeTokenHash)) {
      throw new UnauthorizedError('Invalid agent bridge credential', 'agent_bridge_unauthorized');
    }
    if (hostId !== undefined && session.hostId !== hostId) {
      throw new ForbiddenError('Agent bridge belongs to a different host', 'agent_bridge_host_mismatch');
    }
    if (row.host.status !== 'active') {
      throw new ForbiddenError('Agent bridge host is inactive', 'agent_bridge_host_inactive');
    }
    assertHostEngineEnabled(row.host, session.engine as Engine, await readFleetEngineState(this.db));
    if (!safeHashEqual(hostAuthFingerprint(row.host), session.hostAuthFingerprint)) {
      throw new UnauthorizedError('Agent bridge host credential changed', 'agent_bridge_host_auth_changed');
    }
    if (session.endedAt && !allowEnded) throw await agentSessionFinishedError(this.db, session);
    if (!session.endedAt && session.bridgeExpiresAt <= nowIso()) {
      throw new UnauthorizedError('Agent bridge credential expired', 'agent_bridge_expired');
    }
    return session;
  }

  private async requireEnabled(): Promise<void> {
    if (!(await this.isEnabled())) throw new ServiceUnavailableError('Agent sessions are disabled', 'agent_portal_disabled');
  }

  private async portalEnabledLocked(db: AgentPortalDb): Promise<boolean> {
    const rows = await db
      .select({ version: versions.version })
      .from(versions)
      .where(eq(versions.name, AGENT_PORTAL_ENABLED_KEY))
      .limit(1)
      .for('update');
    return isTruthyFlagValue(rows[0]?.version);
  }

  private async requirePortalEnabledLocked(db: AgentPortalDb): Promise<void> {
    if (!(await this.portalEnabledLocked(db))) {
      throw new ServiceUnavailableError('Agent sessions are disabled', 'agent_portal_disabled');
    }
  }

  private async hasOpenNotice(db: AgentPortalDb, id: string) {
    return (await db.select({ id: agentChatNotices.id }).from(agentChatNotices).where(and(eq(agentChatNotices.sessionId, id), isNull(agentChatNotices.resolvedAt))).limit(1)).length > 0;
  }

  private async requireVisibleSession(id: string): Promise<AgentSession> {
    const owner=ownerRuntimeFor(this.db);if(owner){owner.assertOwner();return visiblePortalSession(owner.state.snapshot(),id);}
    const rows = await this.db.select().from(agentSessions).where(eq(agentSessions.id, id)).limit(1);
    const session = rows[0];
    if (!session) throw new NotFoundError('Agent session not found', 'agent_session_not_found');
    if (session.expiresAt && session.expiresAt <= nowIso() && !(await this.hasOpenNotice(this.db, id))) throw new NotFoundError('Agent session not found', 'agent_session_not_found');
    return session;
  }

  private async requireLiveSession(id: string): Promise<AgentSession> {
    const session = await this.requireVisibleSession(id);
    if (session.endedAt || !LIVE_SESSION_STATE_SET.has(session.status)) throw new ConflictError('Agent session is read-only', 'agent_session_finished');
    return session;
  }

  /** Delivery rechecks the authenticated author's active account under lock. */
  private async authorDeliverableLocked(
    db: AgentPortalDb,
    row: { adminUserId: number | null },
  ): Promise<boolean> {
    if (row.adminUserId != null) {
      const rows = await db
        .select({ active: adminUsers.active })
        .from(adminUsers)
        .where(eq(adminUsers.id, row.adminUserId))
        .limit(1)
        .for('update');
      return rows[0]?.active === 1;
    }
    return false;
  }

  private async requireActorLocked(
    db: AgentPortalDb,
    actor: PortalActor,
    _now: string,
  ): Promise<ResolvedActor> {
    // Re-read under the write's lock rather than trusting the request's
    // `requireAdmin`, which resolved the session before this transaction
    // opened. An account deactivated in between must not get one last
    // instruction through.
    const rows = await db
      .select({ id: adminUsers.id, name: adminUsers.name, username: adminUsers.username, active: adminUsers.active })
      .from(adminUsers)
      .where(eq(adminUsers.id, actor.user.id))
      .limit(1)
      .for('update');
    const admin = rows[0];
    if (!admin) throw new NotFoundError('Admin user not found', 'admin_user_not_found');
    if (admin.active !== 1) throw new ForbiddenError('Admin account is disabled', 'admin_disabled');
    return { kind: 'admin', id: admin.id, displayName: admin.name || admin.username };
  }

  private async requireVisibleSessionLocked(db: AgentPortalDb, id: string, now: string): Promise<AgentSession> {
    const rows = await db
      .select()
      .from(agentSessions)
      .where(eq(agentSessions.id, id))
      .limit(1)
      .for('update');
    const session = rows[0];
    if (!session || (session.expiresAt && session.expiresAt <= now && !(await this.hasOpenNotice(db, id)))) {
      throw new NotFoundError('Agent session not found', 'agent_session_not_found');
    }
    return session;
  }

  private assertLiveSession(session: AgentSession): void {
    if (session.endedAt || !LIVE_SESSION_STATE_SET.has(session.status)) {
      throw new ConflictError('Agent session is read-only', 'agent_session_finished');
    }
  }

  /**
   * Whether the session is inside a turn it accepted and has not reported back
   * from. Read from the acceptance event because `agent_sessions` records which
   * turn is active but not when it began, and an unbounded `active_turn_id`
   * would hold the channel writable long after a dead turn stopped polling.
   */
  private async isWorking(session: AgentSession, db: AgentPortalDb = this.db): Promise<boolean> {
    if (!session.activeTurnId || session.endedAt) return false;
    const rows = await db
      .select({ createdAt: agentEvents.createdAt })
      .from(agentEvents)
      .where(and(eq(agentEvents.sessionId, session.id), eq(agentEvents.eventType, 'message_accepted')))
      .orderBy(desc(agentEvents.id))
      .limit(1);
    const now = Date.now();
    return isFreshPresenceTimestamp(rows[0]?.createdAt, now - this.workingMaxSeconds() * 1000, now);
  }

  /**
   * Resolves `true` when the agent is ready now. With `holdMessage` (operator
   * messages only) a fresh session whose receiver is merely not ready resolves
   * `false` instead of refusing, so the message waits for the next claim.
   */
  private async assertRelayReady(session: AgentSession, db: AgentPortalDb = this.db, options: { holdMessage?: boolean } = {}): Promise<boolean> {
    const now = Date.now();
    const hostRows = await db.select().from(hosts).where(eq(hosts.id, session.hostId)).limit(1);
    const heartbeatFresh = bridgeHostAvailable(session, hostRows[0], now, await readFleetEngineState(db)) &&
      isFreshPresenceTimestamp(session.heartbeatAt, now - this.env.AGENT_PORTAL_HEARTBEAT_FRESH_SECONDS * 1000, now);
    const relayFresh = session.relayEnabled === 1 &&
      isFreshPresenceTimestamp(session.relayHeartbeatAt, now - this.env.AGENT_PORTAL_RELAY_FRESH_SECONDS * 1000, now);
    if (session.receiver) {
      if (heartbeatFresh && receiverReady(session.receiver, 'portal', now)) return true;
      const state = receiverState(session.receiver);
      if (options.holdMessage && heartbeatFresh && state && !state.failure && !state.portal_closed) return false;
      throw new ConflictError('Automatic receiver is not verified', 'agent_relay_unavailable');
    }
    if (heartbeatFresh && relayFresh) return true;
    // An agent mid-turn stops polling while it executes, so a strict relay check
    // would refuse an instruction the agent is about to come back and claim.
    // Holding it is safe in both directions: the `#afk` loop always returns to
    // `wait`, and if it never does the message is reported undelivered rather
    // than discarded.
    if (heartbeatFresh && (await this.isWorking(session, db))) return false;
    throw new ConflictError(
      heartbeatFresh
        ? 'Agent is visible but is not currently accepting portal instructions'
        : 'Agent has stopped reporting and cannot be reached. End the session to close this channel.',
      'agent_relay_unavailable',
    );
  }

  private async requireBridgeSessionLocked(
    db: AgentPortalDb,
    sessionId: string,
    rawToken: string,
    expectedHostId: number,
    allowEnded = false,
  ): Promise<AgentSession> {
    const hostRows = await db
      .select()
      .from(hosts)
      .where(eq(hosts.id, expectedHostId))
      .limit(1)
      .for('update');
    const host = hostRows[0];
    const sessions = await db
      .select()
      .from(agentSessions)
      .where(eq(agentSessions.id, sessionId))
      .limit(1)
      .for('update');
    const session = sessions[0];
    if (!session) throw new NotFoundError('Agent session not found', 'agent_session_not_found');
    if (!safeHashEqual(sha256(rawToken ?? ''), session.bridgeTokenHash)) {
      throw new UnauthorizedError('Invalid agent bridge credential', 'agent_bridge_unauthorized');
    }
    if (session.hostId !== expectedHostId) {
      throw new ForbiddenError('Agent bridge belongs to a different host', 'agent_bridge_host_mismatch');
    }
    if (!host || host.status !== 'active') {
      throw new ForbiddenError('Agent bridge host is inactive', 'agent_bridge_host_inactive');
    }
    assertHostEngineEnabled(host, session.engine as Engine, await readFleetEngineState(db));
    if (!safeHashEqual(hostAuthFingerprint(host), session.hostAuthFingerprint)) {
      throw new UnauthorizedError('Agent bridge host credential changed', 'agent_bridge_host_auth_changed');
    }
    if (session.endedAt && !allowEnded) {
      throw await agentSessionFinishedError(db, session);
    }
    if (!session.endedAt && session.bridgeExpiresAt <= nowIso()) {
      throw new UnauthorizedError('Agent bridge credential expired', 'agent_bridge_expired');
    }
    return session;
  }

  private async applyTerminalState(
    db: AgentPortalDb,
    sessionId: string,
    status: 'completed' | 'failed',
    expiresAt: string,
    now = nowIso(),
    watchdogFailure?: WatchdogFailure,
  ): Promise<void> {
    const [session] = await db.select().from(agentSessions).where(eq(agentSessions.id, sessionId)).for('update');
    if (session && !session.closeRequestedAt && await plannedRebootForSession(db, sessionId)) return;
    if (session) await finishSessionWatchdogsLocked(db, session, status, watchdogFailure, now);
    await releaseAgentMessagingBindingsLocked(db, [sessionId], now, status === 'completed' && !session?.closeRequestedAt);
    await db
      .update(agentSessions)
      .set({
        status,
        relayEnabled: 0,
        relayHeartbeatAt: null,
        endedAt: now,
        expiresAt,
        activeTurnId: null,
        updatedAt: now,
      })
      .where(eq(agentSessions.id, sessionId));
    const [remoteBinding] = status === 'completed' ? await db.select().from(hostDaemonPortalBindings).where(eq(hostDaemonPortalBindings.portalSessionId, sessionId)).limit(1) : [];
    await this.cancelSessionPending(sessionId, now, db, { keepOpenPrompts: !!remoteBinding });
  }

  private async findMessageByClientId(
    sessionId: string,
    clientMessageId: string,
    db: AgentPortalDb = this.db,
    forUpdate = false,
  ): Promise<AgentMessage | null> {
    const query = db
      .select()
      .from(agentMessages)
      .where(and(eq(agentMessages.sessionId, sessionId), eq(agentMessages.clientMessageId, clientMessageId)))
      .limit(1);
    const rows = forUpdate ? await query.for('update') : await query;
    return rows[0] ?? null;
  }

  /** A retry must match the authenticated author, operation and content. */
  private assertMetadata(message: AgentMessage, requested: ChatMetadata) {
    const stored = message.metadataEnc ? this.decodeJson(message.metadataEnc, {}) : {};
    if (JSON.stringify(stored) !== JSON.stringify(requested)) throw new ConflictError('Message retry metadata differs', 'agent_message_idempotency_conflict');
  }

  async resolveNotice(actor: PortalActor, sessionId: string, noticeId: string, clientEventId: string) {
    const owner = this.owned(); if (owner) { return await owner.resolve(actor,sessionId,noticeId,clientEventId); }
    const now = nowIso();
    const [notice] = await this.db.select().from(agentChatNotices).where(eq(agentChatNotices.id, noticeId));
    const files = new ChatAttachments(this.db, this.keyring, this.env.DATA_ROOT ?? 'storage');
    if (!notice || await files.conversationKey(notice.sessionId) !== await files.conversationKey(sessionId)) throw new NotFoundError('Notice not found');
    sessionId = notice.sessionId;
    await this.db.transaction(tx => this.requireActorLocked(tx, actor, now));
    return this.addEventInternal(sessionId, { clientEventId, type: 'attention_resolved', source: 'portal', payload: { notice_id: noticeId, summary: 'Marked resolved by the operator.' } });
  }

  private assertMessageIdempotency(
    row: AgentMessage,
    actor: ResolvedActor,
    kind: 'message' | 'answer' | 'close',
    promptId: string | null,
    content: string,
  ): void {
    const expected = actorColumns(actor);
    if (
      row.adminUserId !== expected.adminUserId ||
      row.kind !== kind ||
      row.promptId !== promptId ||
      this.decodeText(row.contentEnc) !== content
    ) {
      throw new ConflictError(
        'client_message_id was already used for different content',
        'client_message_id_conflict',
      );
    }
  }

  private assertEventIdempotency(
    row: typeof agentEvents.$inferSelect,
    input: AgentEventInput,
    requestedPayload: Record<string, unknown>,
    storedPayload: Record<string, unknown>,
  ): void {
    const comparable = comparableChatEvent(row.eventType, storedPayload, input);
    if (
      comparable.type !== input.type ||
      row.source !== input.source ||
      !isDeepStrictEqual(comparable.payload, requestedPayload)
    ) {
      throw new ConflictError(
        'client_event_id was already used for a different event',
        'client_event_id_conflict',
      );
    }
  }

  private async insertPortalMessageEvent(
    db: AgentPortalDb,
    sessionId: string,
    messageId: string,
    payload: Record<string, unknown>,
    now: string,
  ): Promise<void> {
    const normalized = normalizeEvent('user_message', payload);
    await db.insert(agentEvents).values({
      sessionId,
      clientEventId: `portal:${messageId}`,
      eventType: 'user_message',
      source: 'portal',
      payloadEnc: this.encodeJson(normalized.payload),
      createdAt: now,
    });
  }

  /**
   * `close_requested` is its own event type rather than a `user_message`.
   * A user_message bubble asserts "this text was queued for delivery"; that is
   * true of a cooperative close but false of a force close, which records the
   * note without delivering anything. The note travels in `summary` and the mode
   * in `delivery_status`, both already whitelisted by normalizeEvent.
   */
  private async insertPortalCloseEvent(
    db: AgentPortalDb,
    sessionId: string,
    clientEventId: string,
    payload: Record<string, unknown>,
    now: string,
  ): Promise<void> {
    const normalized = normalizeEvent('close_requested', payload);
    await db.insert(agentEvents).values({
      sessionId,
      clientEventId,
      eventType: 'close_requested',
      source: 'portal',
      payloadEnc: this.encodeJson(normalized.payload),
      createdAt: now,
    });
  }

  /**
   * Cancels everything still in flight for a session.
   *
   * `keepLeasedClose` exempts a close note the agent has already claimed. The
   * agent's own `cxx portal leave` runs through here, and without the exemption
   * that call would cancel the very instruction it is obeying -- the follow-up
   * `cxx portal accept` would then fail with agent_message_lease_lost.
   *
   * A *queued* close note is deliberately not exempt. It can never be delivered
   * once the relay is down (claimMessage asserts relay readiness) and nothing
   * ages it out, so it would sit at the head of the strict-FIFO queue and fire
   * hours later on the next unrelated `#afk`. close_requested_at and the force
   * close carry the operator's intent forward instead.
   *
   * Only a terminal session or an administrative shutdown may cancel a claimed
   * close note; the agent cannot cancel a close it is already acting on.
   */
  private async cancelSessionPending(
    sessionId: string,
    now: string,
    db: AgentPortalDb = this.db,
    options: { keepLeasedClose?: boolean; keepOpenPrompts?: boolean } = {},
  ): Promise<void> {
    const cancelable = and(
      eq(agentMessages.sessionId, sessionId),
      inArray(agentMessages.status, ['queued', 'leased']),
      ...(options.keepLeasedClose
        ? [not(and(eq(agentMessages.kind, 'close'), eq(agentMessages.status, 'leased'))!)]
        : []),
    );
    const pendingAnswers = await db
      .select({ messageId: agentMessages.messageId })
      .from(agentMessages)
      .where(and(
        eq(agentMessages.sessionId, sessionId),
        eq(agentMessages.kind, 'answer'),
        inArray(agentMessages.status, ['queued', 'leased']),
      ));
    // Read before the bulk cancel: afterwards these rows no longer match, and
    // each one owes the operator an explanation that it was thrown away.
    const doomed = await db
      .select()
      .from(agentMessages)
      .where(and(cancelable, inArray(agentMessages.kind, ['message', 'close'])));
    await db
      .update(agentMessages)
      .set({ status: 'canceled', canceledAt: now, leaseOwner: null, leaseUntil: null, updatedAt: now })
      .where(cancelable);
    for (const row of doomed) await this.announceUndelivered(row, now, db);
    if (!options.keepOpenPrompts) await db
      .update(agentPrompts)
      .set({ status: 'expired', expiresAt: now, version: sql`${agentPrompts.version} + 1` })
      .where(and(eq(agentPrompts.sessionId, sessionId), eq(agentPrompts.status, 'open')));
    await this.expirePromptsForAnswerMessages(
      pendingAnswers.map((row) => row.messageId),
      now,
      db,
    );
  }

  private async expirePromptsForAnswerMessages(
    messageIds: string[],
    now: string,
    db: AgentPortalDb,
  ): Promise<void> {
    if (messageIds.length === 0) return;
    await db
      .update(agentPrompts)
      .set({
        status: 'expired',
        answeredByUserId: null,
        answerMessageId: null,
        answeredAt: null,
        expiresAt: now,
        version: sql`${agentPrompts.version} + 1`,
      })
      .where(and(
        eq(agentPrompts.status, 'answered'),
        inArray(agentPrompts.answerMessageId, messageIds),
      ));
  }

  /**
   * A close note that exhausts delivery leaves the operator believing the
   * channel is winding down when nothing received the request. Raise an
   * attention notice: listAgents derives the badge from event cursors, so this
   * lights the session up in the portal with no new state and no client work.
   */
  /**
   * Tells the operator that a queued message died undelivered.
   *
   * `close` and `answer` have always announced themselves; a plain `message`
   * announced nothing, so an instruction that no agent ever claimed was
   * discarded in silence with the timeline still rendering "Queued" against it
   * forever. `answer` stays with releaseUndeliveredAnswerPrompt, which reopens
   * the prompt rather than writing an event.
   */
  private async announceUndelivered(
    message: AgentMessage,
    now: string,
    db: AgentPortalDb,
  ): Promise<void> {
    if (message.kind === 'close') {
      const payload = normalizeEvent('attention', {
        summary: 'The close request could not be delivered to this agent. Use Force end to close the channel.',
      }).payload;
      await db.insert(agentEvents).values({
        sessionId: message.sessionId,
        clientEventId: `server:close-dead:${message.messageId}`,
        eventType: 'attention',
        source: 'portal',
        payloadEnc: this.encodeJson(payload),
        createdAt: now,
      });
      return;
    }
    if (message.kind !== 'message') return;
    const payload = normalizeEvent('message_canceled', {
      message_id: message.messageId,
      summary: 'The agent never picked this up. It was not delivered.',
      delivery_status: 'canceled',
    }).payload;
    await db.insert(agentEvents).values({
      sessionId: message.sessionId,
      clientEventId: `server:message-dead:${message.messageId}`,
      eventType: 'message_canceled',
      source: 'portal',
      payloadEnc: this.encodeJson(payload),
      createdAt: now,
    });
  }

  private async releaseUndeliveredAnswerPrompt(
    message: AgentMessage,
    session: AgentSession,
    now: string,
    db: AgentPortalDb,
  ): Promise<void> {
    if (message.kind !== 'answer' || !message.promptId) return;
    const rows = await db
      .select()
      .from(agentPrompts)
      .where(eq(agentPrompts.id, message.promptId))
      .limit(1)
      .for('update');
    const prompt = rows[0];
    if (
      !prompt ||
      prompt.status !== 'answered' ||
      prompt.answerMessageId !== message.messageId
    ) return;
    const canReopen = !session.endedAt &&
      LIVE_SESSION_STATE_SET.has(session.status) &&
      (!prompt.expiresAt || prompt.expiresAt > now);
    await db
      .update(agentPrompts)
      .set({
        status: canReopen ? 'open' : 'expired',
        answeredByUserId: null,
        answerMessageId: null,
        answeredAt: null,
        expiresAt: canReopen ? prompt.expiresAt : now,
        version: sql`${agentPrompts.version} + 1`,
      })
      .where(eq(agentPrompts.id, prompt.id));
  }

  private async countPendingMessages(): Promise<number> {
    const rows = await this.db.select({ value: count() }).from(agentMessages).where(inArray(agentMessages.status, ['queued', 'leased']));
    return Number(rows[0]?.value ?? 0);
  }

  private encodeText(value: string): string {
    return encrypt(value, this.keyring);
  }

  private decodeText(value: string): string {
    return decrypt(value, this.keyring);
  }

  private encodeJson(value: unknown): string {
    return encrypt(JSON.stringify(value), this.keyring);
  }

  private decodeJson<T>(value: string, fallback: T): T {
    try {
      return JSON.parse(decrypt(value, this.keyring)) as T;
    } catch {
      return fallback;
    }
  }
}

export function createAgentPortalService(db: Database, env: Env, keyring: Keyring): AgentPortalService {
  return new AgentPortalService(db, env, keyring);
}

export function normalizeRequiredText(value: unknown, param: string, max: number): string {
  if (typeof value !== 'string' || !value.trim()) throw new ValidationError(`${param} is required`, { param });
  const normalized = value.trim();
  if (Buffer.byteLength(normalized, 'utf8') > max) throw new ValidationError(`${param} is too long`, { param });
  return normalized;
}

export function normalizeOptionalText(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim();
  if (!normalized) return null;
  // write() keeps an incomplete trailing UTF-8 sequence buffered rather than
  // replacing it with a character that can exceed the byte limit.
  return Buffer.byteLength(normalized, 'utf8') > max ? new StringDecoder('utf8').write(Buffer.from(normalized).subarray(0, max)) : normalized;
}

export function normalizeMessage(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new ValidationError('message text is required', { param: 'content' });
  const text = value.trim();
  if (Buffer.byteLength(text, 'utf8') > AGENT_PORTAL_MESSAGE_MAX_BYTES) {
    throw new ValidationError(`message exceeds ${AGENT_PORTAL_MESSAGE_MAX_BYTES} bytes`, { param: 'content' });
  }
  return text;
}

export function normalizeCloseNote(value: unknown): string {
  if (value === undefined || value === null || !String(value).trim()) {
    return AGENT_PORTAL_DEFAULT_CLOSE_NOTE;
  }
  return normalizeRequiredText(value, 'note', AGENT_PORTAL_CLOSE_NOTE_MAX_BYTES);
}

/**
 * The close note's message row carries the whole lifecycle, so the portal needs
 * no extra column to tell a pending close from an honoured one.
 */
export function closeState(status: string): AgentCloseState {
  if (status === 'accepted') return 'acknowledged';
  if (status === 'canceled' || status === 'dead') return 'undeliverable';
  return 'pending';
}

/** Keeps the two claim paths from drifting when a new message kind is added. */
export function normalizeClaimKind(value: string): 'message' | 'answer' | 'close' {
  if (value === 'answer') return 'answer';
  if (value === 'close') return 'close';
  return 'message';
}

export function normalizeUuid(value: unknown, param: string): string {
  const text = String(value ?? '').trim().toLowerCase();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(text)) {
    throw new ValidationError(`${param} must be a UUID`, { param });
  }
  return text;
}

export function normalizeBridgeToken(value: unknown): string {
  const token = String(value ?? '').trim();
  if (token.length < 43 || token.length > 128 || !/^[A-Za-z0-9_-]+$/.test(token)) {
    throw new ValidationError('bridge_token must be a 43-128 character base64url value', { param: 'bridge_token' });
  }
  return token;
}

export function normalizeEventId(value: unknown): string {
  const text = String(value ?? '').trim();
  if (!text || text.length > 64 || !/^[A-Za-z0-9._:-]+$/.test(text)) {
    throw new ValidationError('client_event_id must contain only letters, digits, dot, underscore, colon or dash', { param: 'client_event_id' });
  }
  return text;
}

/** Older wrappers deliver highlighted messages as attention events. */
export function inlineChatEvent(input: AgentEventInput): AgentEventInput {
  if (input.type !== 'attention' || !input.payload?.severity) return input;
  return { ...input, type: 'assistant_message', payload: { ...input.payload, text: input.payload.summary } };
}

/** Compare a pre-inline event with a retry from the same older wrapper. */
export function comparableChatEvent(type: string, stored: Record<string, unknown>, input: AgentEventInput) {
  if (!stored.severity || stored.severity !== input.payload?.severity || stored.notice_id !== input.payload?.notice_id ||
      !['attention', 'assistant_message', 'waiting_input'].includes(type)) return { type, payload: stored };
  const equivalentType = type === 'attention' ? 'assistant_message' : type as AgentEventType;
  const { payload } = normalizeEvent(equivalentType, { ...stored, text: stored.text ?? stored.summary });
  if (stored.prompt_id) payload.prompt_id = stored.prompt_id;
  if (stored.prompt_version) payload.prompt_version = stored.prompt_version;
  return { type: equivalentType, payload };
}

export function normalizeEvent(type: AgentEventType, input: Record<string, unknown>): NormalizedEvent {
  const payload: Record<string, unknown> = {};
  if (type === 'session_named') {
    payload.name = normalizeRequiredText(input.name, 'name', 1000);
    if (input.only_if_missing === true) payload.only_if_missing = true;
    if (typeof input.native_session_id === 'string') payload.native_session_id = normalizeRequiredText(input.native_session_id, 'native_session_id', 255);
    return { payload };
  }
  if (type === 'user_message' || type === 'assistant_message') {
    const text = Array.isArray(input.attachments) && input.attachments.length && input.text === '' ? '' : normalizeRequiredText(input.text, 'text', AGENT_PORTAL_EVENT_TEXT_MAX_BYTES);
    payload.text = text;
  }
  const summary = normalizeOptionalText(input.summary, 1000);
  if (summary) payload.summary = summary;
  if ((type === 'completed' || type === 'failed') && WATCHDOG_FAILURES.includes(input.watchdog_failure as WatchdogFailure)) payload.watchdog_failure = input.watchdog_failure;
  if (type === 'attention' && input.wait_reason === 'approval') {
    payload.wait_reason = 'approval';
    payload.approval_id = normalizeUuid(input.approval_id, 'approval_id');
  }
  // Resolution is self-authored timeline evidence, never a prompt answer or
  // an operator message. Ignore unrelated payload fields on this event.
  if (type === 'attention_resolved' && input.notice_id !== undefined) payload.notice_id = normalizeUuid(input.notice_id, 'notice_id');
  if (type === 'attention_resolved') return { payload };
  if (type === 'assistant_message' || type === 'waiting_input') {
    if (input.severity !== undefined) severitySchema.parse(input.severity);
    if (input.important === true || input.severity !== undefined) payload.important = true;
  }
  if (type === 'user_message' || type === 'assistant_message' || type === 'waiting_input') {
    const metadata = chatMetadataSchema.parse({ attachments: input.attachments, reply_to: input.reply_to, choice_value: input.choice_value });
    for (const [key, value] of Object.entries(metadata)) {
      if (value !== undefined) payload[key] = value;
    }
  }
  const messageId = normalizeOptionalText(input.message_id, 64);
  if (messageId) payload.message_id = messageId;
  const promptId = normalizeOptionalText(input.prompt_id, 36);
  if (promptId && /^[0-9a-f-]{36}$/i.test(promptId)) payload.prompt_id = promptId;
  const upstreamId = normalizeOptionalText(input.upstream_id, 255);
  if (upstreamId) payload.upstream_id = upstreamId;
  const author = normalizeOptionalText(input.author, 255);
  if (author) payload.author = author;
  const deliveryStatus = normalizeOptionalText(input.delivery_status, 32);
  if (deliveryStatus) payload.delivery_status = deliveryStatus;
  // Operator withdrawal, as opposed to the server's undelivered notice.
  if (type === 'message_canceled' && input.canceled_by === 'operator') payload.canceled_by = 'operator';

  if (type === 'waiting_input') {
    const question = normalizeRequiredText(input.question, 'question', 16 * 1024);
    payload.question = question;
    const allowAnswer = input.allow_answer !== false;
    payload.allow_answer = allowAnswer;
    let config: ReturnType<typeof promptChoices>;
    try { config = promptChoices(input); } catch { throw new ValidationError('Invalid question choices or answer mode'); }
    const options = config.choices.map(c => c.label);
    if (options.length) payload.options = options;
    if (input.answer_mode !== undefined || input.choices !== undefined) { payload.answer_mode = config.mode; payload.choices = config.choices; }
    if (allowAnswer) {
      const promptId = normalizeUuid(input.prompt_id, 'prompt_id');
      return {
        payload,
        prompt: {
          id: promptId,
          question,
          options,
          answerMode: config.mode,
          choices: config.choices,
          expiresAt: typeof input.expires_at === 'string' && parseIso(input.expires_at) ? input.expires_at : null,
        },
      };
    }
  }
  return { payload };
}

function safeHashEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'hex');
  const right = Buffer.from(b, 'hex');
  return left.length === right.length && left.length > 0 && timingSafeEqual(left, right);
}

function hostAuthFingerprint(host: Pick<Host, 'apiKey' | 'apiKeyHash'>): string {
  return sha256(host.apiKeyHash || host.apiKey);
}

export function messageView(row: typeof agentMessages.$inferSelect): Record<string, unknown> {
  return {
    message_id: row.messageId,
    sequence: row.id,
    session_id: row.sessionId,
    kind: row.kind,
    prompt_id: row.promptId,
    client_message_id: row.clientMessageId,
    status: row.status,
    attempts: row.attempts,
    upstream_id: row.upstreamId,
    last_error: row.lastError,
    accepted_at: row.acceptedAt,
    canceled_at: row.canceledAt,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  };
}

export function eventView(row: typeof agentEvents.$inferSelect, payload: Record<string, unknown>): Record<string, unknown> {
  return { cursor: row.id, session_id: row.sessionId, type: row.eventType, source: row.source, payload, created_at: row.createdAt };
}

export function backoffSeconds(attempts: number): number {
  return Math.min(300, Math.max(2, 2 ** Math.min(8, Math.max(1, attempts))));
}

/** The same host/bridge gates used by delivery, without exposing credential material. */
function bridgeHostAvailable(session: AgentSession, host: Host | undefined, nowMs: number, fleet: FleetEngineState): boolean {
  const expiresAt = parseRfc3339Millis(session.bridgeExpiresAt);
  return Boolean(host && host.status === 'active' &&
    activeHostEngines(host.engines, fleet).includes(session.engine as Engine) &&
    safeHashEqual(hostAuthFingerprint(host), session.hostAuthFingerprint) &&
    expiresAt != null && expiresAt > nowMs);
}
