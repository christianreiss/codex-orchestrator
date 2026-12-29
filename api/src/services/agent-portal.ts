import { historyRetentionHours } from './server-retention/policy.js';
import { OwnedPortal, visiblePortalSession } from './agent-portal/owned.js';
import { ownerRuntimeFor } from '../control-plane/state/runtime.js';
import { type ActivityInput } from './agent-activity.js';
import { type WorkspaceInput } from './agent-messaging/workspace.js';
import { chatMetadataSchema, promptChoices, severitySchema, type ChatMetadata } from './agent-chat/contracts.js';
import { StringDecoder } from 'node:string_decoder';
import {
  and,
  asc,
  desc,
  eq,
  gt,
} from 'drizzle-orm';
import type { Database } from '../db/client.js';
import { agentEvents, agentMessages, type AgentSession, type Host } from '../db/schema.js';
import type { Env } from '../env.js';
import { ConflictError, ValidationError } from '../http/errors.js';
import { decrypt } from '../security/secret-box.js';
import type { Keyring } from '../security/keyring.js';
import { SettingsService } from './settings.js';
import { isoOffsetSeconds, parseIso } from '../util/timestamp.js';
import { type Engine } from '../util/engine.js';
import { WATCHDOG_FAILURES, type WatchdogFailure } from './watchdog-lifecycle.js';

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
/**
 * A never-leased queued message older than this is reported undelivered instead of delivered.
 * An answer counts too: a plain message that answered the open question is stored as one.
 */
export const AGENT_PORTAL_QUEUED_MESSAGE_TTL_SECONDS = 24 * 3600;
/** True for a queued operator message or answer that was never offered and has outlived its TTL. */
export function queuedMessageExpired(
  row: { kind: string; status: string; attempts: number; createdAt: string },
  nowMs = Date.now(),
): boolean {
  const created = Date.parse(row.createdAt);
  return (
    (row.kind === 'message' || row.kind === 'answer') &&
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
  // The operator acknowledged an important message (`payload.event_cursor`).
  // A receipt: it keeps neither the conversation's last-event time nor a push.
  'important_acknowledged',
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

/** Lifecycle of the operator's close note, read off the queued message row. */
export const AGENT_CLOSE_STATES = ['pending', 'acknowledged', 'undeliverable'] as const;
export type AgentCloseState = (typeof AGENT_CLOSE_STATES)[number];

/** Authenticated dashboard or companion user acting on a session. */
export type PortalActor = { kind: 'admin'; user: { id: number; displayName: string } };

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

export class AgentPortalService {
  private readonly settings: SettingsService;

  constructor(
    private readonly db: Database,
    private readonly env: Env,
    private readonly keyring: Keyring,
  ) {
    this.settings = new SettingsService(db);
  }

  private owned(): OwnedPortal {
    const owner = ownerRuntimeFor(this.db);
    return new OwnedPortal(owner,this.db,this.env,this.keyring);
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
      retention_hours: historyRetentionHours(ownerRuntimeFor(this.db).state.snapshot(), this.env.AGENT_PORTAL_RETENTION_HOURS),
    };
  }

  async state(): Promise<Record<string, unknown>> {
    const enabled = await this.isEnabled();
    const health = await this.health();
    return { enabled, initial_default: false, configured: true, ...health };
  }

  async setEnabled(enabled: boolean): Promise<{ enabled: boolean; canceled: number; revoked_sessions: number }> {
    const owner = this.owned(); return await owner.setEnabled(enabled) as { enabled: boolean; canceled: number; revoked_sessions: number };
  }

  async registerAgent(host: Host, input: RegisterAgentInput): Promise<{ enabled: true; session_id: string; bridge_token: string; expires_at: string } | { enabled: false }> {
    const owner = this.owned(); return await owner.register(host,input) as { enabled: true; session_id: string; bridge_token: string; expires_at: string } | { enabled: false };
  }

  async heartbeatAgent(sessionId: string, bridgeToken: string, input: { status?: string; activeTurnId?: string | null; relayAction?: 'poll' | 'close' }, hostId?: number): Promise<Record<string, unknown>> {
    const owner = this.owned(); return await owner.heartbeat(sessionId,bridgeToken,input,hostId);
  }

  async reportActivity(sessionId: string, bridgeToken: string, input: ActivityInput) {
    const owner = this.owned(); return await owner.activity(sessionId,bridgeToken,input);
  }

  async addAgentEvent(sessionId: string, bridgeToken: string, input: AgentEventInput, hostId?: number, allowEnded = false): Promise<Record<string, unknown>> {
    const session = await this.authenticateBridge(sessionId, bridgeToken, hostId, allowEnded);
    return await this.addEventInternal(sessionId, input, {
      bridge: { token: bridgeToken, hostId: session.hostId, ...(allowEnded ? { allowEnded } : {}) },
    });
  }

  async finishAgent(sessionId: string, bridgeToken: string, input: { status: 'completed' | 'failed'; summary?: string; watchdog_failure?: WatchdogFailure }, hostId?: number): Promise<Record<string, unknown>> {
    const session = await this.authenticateBridge(sessionId, bridgeToken, hostId, true);
    const expiresAt = isoOffsetSeconds(historyRetentionHours(ownerRuntimeFor(this.db).state.snapshot(), this.env.AGENT_PORTAL_RETENTION_HOURS) * 3600);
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

  async listLiveConnections(): Promise<Array<Record<string, unknown>>> {
    const owned = this.owned();
    return owned.liveConnections();
  }

  async workingSessions(): Promise<Set<string>> {
    const owned = this.owned();
    return owned.workingSessions();
  }

  /** What one session is doing (`working`, `idle`, …); `unknown` without a trustworthy report. */
  activityOf(sessionId: string): string {
    return this.owned().activityOf(sessionId);
  }

  async listAgentsSnapshot(at?: number, transcript = true): Promise<{ generated_at: string; sessions: Array<Record<string, unknown>> }> {
    const owner = this.owned(); return await owner.list(at, transcript);
  }

  /**
   * Owner mode adds `deliveries` (S6) and decorates `user_message` events with
   * `client_message_id` and `delivery`, both from owner RAM; the legacy path omits them.
   */
  async listEvents(sessionId: string, after = 0, limit = 250, tail = false): Promise<{ events: Array<Record<string, unknown>>; next_cursor: number; deliveries?: Array<Record<string, unknown>> }> {
    const owned = this.owned();
    const page = await this.listEventsRows(sessionId, after, limit, tail);
    return { events: owned.decorateEvents(sessionId, page.events as Array<{ type?: unknown; payload: Record<string, unknown> }>), next_cursor: page.next_cursor, deliveries: owned.deliveries(sessionId) };
  }

  private async listEventsRows(sessionId: string, after: number, limit: number, tail: boolean): Promise<{ events: Array<Record<string, unknown>>; next_cursor: number }> {
    const owner = ownerRuntimeFor(this.db);
    owner.assertOwner(); const session = visiblePortalSession(owner.state.snapshot(),sessionId); if (!tail && session.portalEventCursor <= after) return {events:[],next_cursor:Math.max(0,Math.trunc(after))};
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
    const owner = ownerRuntimeFor(this.db); owner.assertOwner(); const snapshot=owner.state.snapshot(); const head=sessionId?visiblePortalSession(snapshot,sessionId).portalEventCursor:Number(snapshot.setting('owner_portal_event_id')??0); if(head<=after)return{events:[],next_cursor:Math.max(0,Math.trunc(after))};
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
    const owner=ownerRuntimeFor(this.db);owner.assertOwner();return Number(owner.state.snapshot().setting('owner_portal_event_id')??0);
  }

  /** `standalone`: words from elsewhere that must not become the answer to a question that happens to be open. */
  async enqueueMessage(actor: PortalActor, input: { sessionId: string; clientMessageId: string; content: string; metadata?: ChatMetadata; standalone?: boolean }): Promise<Record<string, unknown>> {
    const owner = this.owned(); return await owner.enqueue(actor,input,'message') as Record<string,unknown>;
  }

  /** Operator withdrawal of a queued message; leased or finished rows are not cancelable. */
  async cancelMessage(actor: PortalActor, input: { sessionId: string; messageId: string }): Promise<Record<string, unknown>> {
    const owner = this.owned(); return await owner.cancelMessage(actor, input) as Record<string, unknown>;
  }

  async answerPrompt(actor: PortalActor, input: { sessionId: string; promptId: string; clientMessageId: string; answer: string; version?: number; metadata?: ChatMetadata }): Promise<Record<string, unknown>> {
    const owner = this.owned(); return await owner.enqueue(actor,input,'answer') as Record<string,unknown>;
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
    const owner = this.owned(); return await owner.enqueue(actor,input,'close') as Record<string,unknown>;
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
    const owner = this.owned(); return await owner.forceClose(actor,input) as Record<string,unknown>;
  }

  async claimMessage(sessionId: string, bridgeToken: string, claimId: string, hostId?: number, receiverGeneration?: string, answersOnly = false): Promise<ClaimedMessage | null> {
    const owner = this.owned(); return await owner.claim(sessionId,bridgeToken,claimId,hostId,receiverGeneration,answersOnly);
  }

  async acknowledgeMessage(sessionId: string, bridgeToken: string, input: { messageId: string; leaseOwner: string; outcome: PortalAckOutcome; upstreamId?: string | null; error?: string | null }, hostId?: number): Promise<Record<string, unknown>> {
    const owner = this.owned(); return await owner.ack(sessionId,bridgeToken,input,hostId) as Record<string,unknown>;
  }

  async health(): Promise<Record<string, unknown>> {
    const owner = this.owned(); return owner.health();
  }

  private async addEventInternal(
    sessionId: string,
    input: AgentEventInput,
    options: EventTransactionOptions = {},
  ): Promise<Record<string, unknown>> {
    const owner = this.owned();
    return await owner.addEvent(sessionId, input, options) as Record<string, unknown>;
  }

  async authenticateBridge(
    sessionId: string,
    rawToken: string,
    hostId?: number,
    allowEnded = false,
  ): Promise<AgentSession> {
    const owner = this.owned(); return owner.authenticate(sessionId,rawToken,hostId,allowEnded);
  }

  private async requireVisibleSession(id: string): Promise<AgentSession> {
    const owner=ownerRuntimeFor(this.db);owner.assertOwner();return visiblePortalSession(owner.state.snapshot(),id);
  }

  async resolveNotice(actor: PortalActor, sessionId: string, noticeId: string, clientEventId: string) {
    const owner = this.owned(); return await owner.resolve(actor,sessionId,noticeId,clientEventId);
  }

  /** The operator's "Dismiss" on a terminal-approval alert; approves and denies nothing. */
  async dismissApproval(actor: PortalActor, sessionId: string, eventCursor: number) {
    const owner = this.owned(); return await owner.dismissApproval(actor, sessionId, eventCursor);
  }

  /** The operator's "Got it" on an important message; idempotent across devices. */
  async acknowledgeImportant(actor: PortalActor, sessionId: string, eventCursor: number) {
    const owner = this.owned(); return await owner.acknowledgeImportant(actor, sessionId, eventCursor);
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
  if (type === 'important_acknowledged') {
    const cursor = input.event_cursor;
    if (typeof cursor !== 'number' || !Number.isSafeInteger(cursor) || cursor < 1)
      throw new ValidationError('event_cursor must be a positive integer', { param: 'event_cursor' });
    return { payload: { event_cursor: cursor } };
  }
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

export function backoffSeconds(attempts: number): number {
  return Math.min(300, Math.max(2, 2 ** Math.min(8, Math.max(1, attempts))));
}

