/**
 * Agents ring the operator's phone and talk (docs/calls.md): `call_start` and
 * `call_say` over MCP on one side, the Android app on the other.
 *
 * A call lives in memory only. It ends with the process; what was said is then
 * still written to the agent's chat. One call at a time for the whole server,
 * because it is one person who is called and one voice that speaks.
 *
 * Slices: `call.ts` (one call), `ring.ts` (the pushes), `words.ts` (texts).
 */
import { randomUUID } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import { z } from 'zod';
import { currentNativePrincipal } from '../../control-plane/state/native-principal.js';
import { ownerRuntimeFor, withOwnerBackgroundScope } from '../../control-plane/state/runtime.js';
import type { OwnerStateSnapshot } from '../../control-plane/state/store.js';
import type { Host } from '../../db/schema.js';
import { ApiError, ConflictError, ForbiddenError, NotFoundError, ServiceUnavailableError, ValidationError } from '../../http/errors.js';
import type { RouteContext } from '../../routes/index.js';
import { AdminEventsService } from '../admin-events.js';
import { createAgentPortalService, type AgentPortalService, type PortalActor } from '../agent-portal.js';
import { VOICE_ENABLED_FLAG } from '../chat/contracts.js';
import { discard, type Browser } from '../chat/line.js';
import { ChatVoice, type VoiceState } from '../chat/voice.js';
import { observeCompanion } from '../companion/presence.js';
import { nativePlanCaller } from '../plans.js';
import { isTruthyFlagValue, SettingsService } from '../settings.js';
import { Call, type CallAgent, type CallOutcome } from './call.js';
import { conversationTarget } from '../companion/push-owner.js';
import { CALLS_ENABLED_FLAG, callsAvailable, callsEnabled, Ring, stillAllowed, type Phone } from './ring.js';
import { missedQuestion, spokenMessage, transcript } from './words.js';

export const CALL_TOOL_PREFIX = 'call_';
const MAX_WAIT_SECONDS = 25;

export interface CallLimits {
  /** How long it rings. */
  ring: number;
  /** How long a phone without network may stay away. */
  lost: number;
  /** How long the agent may say nothing. */
  silent: number;
  longest: number;
  /** Between two calls of the same agent. */
  gap: number;
  tick: number;
  /** Words nobody listens for go to an idle agent as a message after this long. */
  handOver: number;
  /** How long a finished call still answers. */
  keep: number;
}
const LIMITS: CallLimits = { ring: 45_000, lost: 20_000, silent: 180_000, longest: 30 * 60_000, gap: 10 * 60_000, tick: 1000, handOver: 4000, keep: 10 * 60_000 };

const wait = z.number().int().min(0).max(MAX_WAIT_SECONDS).default(MAX_WAIT_SECONDS);
export const callStartInput = z.strictObject({
  reason: z.string().trim().min(1).max(160),
  text: z.string().trim().min(1).max(800),
  request_id: z.guid(),
  wait_seconds: wait,
});
export const callSayInput = z.strictObject({
  text: z.string().trim().min(1).max(2000).optional(),
  hang_up: z.boolean().default(false),
  wait_seconds: wait,
  request_id: z.guid().optional(),
});
function parse<T extends z.ZodType>(schema: T, raw: unknown): z.output<T> {
  const { data, error } = schema.safeParse(raw ?? {});
  if (!error) return data as z.output<T>;
  const issue = error.issues[0];
  throw new ValidationError(`${issue?.path.join('.') || 'input'}: ${issue?.message ?? 'invalid'}`, { param: issue?.path.join('.') || undefined });
}

export interface CallReply extends Record<string, unknown> {
  call_id: string;
  state: Call['state'];
  heard: string | null;
  next: string;
}
/** The app that called, already authenticated. */
export interface Caller {
  deviceId: string;
  user: { id: number; name: string };
}
interface Entry {
  call: Call;
  phones: Phone[];
  answeredBy: Caller | null;
  /** After the end: whether the question went to the portal, once that is settled. */
  settled: Promise<boolean>;
  settle: (asked: boolean) => void;
  replies: Map<string, Promise<CallReply>>;
  /** Not before this time are unread words sent as a message again. */
  handOverAt: number;
}
export interface CallDeps {
  voice?: Pick<ChatVoice, 'open' | 'state'>;
  ring?: Pick<Ring, 'phones' | 'count' | 'send'>;
  portal?: Pick<AgentPortalService, 'addAgentEvent' | 'enqueueMessage' | 'activityOf'>;
  limits?: Partial<CallLimits>;
}

/** Ends after which the agent may call again at once: nobody had enough of it. */
const AGAIN: readonly CallOutcome[] = ['connection_lost', 'voice_failed', 'stopped'];
const HAND_OVER_AGAIN_MS = 15_000;
const ASK_INSTEAD = 'Ask with agent_portal_ask instead.';

export class CallService {
  log: Pick<FastifyBaseLogger, 'warn' | 'error'> | undefined;
  private readonly voice: Pick<ChatVoice, 'open' | 'state'>;
  private readonly ring: Pick<Ring, 'phones' | 'count' | 'send'>;
  private readonly portal: Pick<AgentPortalService, 'addAgentEvent' | 'enqueueMessage' | 'activityOf'>;
  private readonly limits: CallLimits;
  private readonly entries = new Map<string, Entry>();
  private current: Entry | null = null;
  private readonly rang = new Map<string, number>();
  /** Calls by the request that started them, also while they are being started: a repeat gets the first answer. */
  private readonly starts = new Map<string, { addressId: string; reply: Promise<CallReply> }>();
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly ctx: Pick<RouteContext, 'db' | 'env' | 'keyring'>, deps: CallDeps = {}) {
    this.voice = deps.voice ?? new ChatVoice(ctx.env, () => this.voiceOn(this.snapshot()));
    this.ring = deps.ring ?? new Ring(ctx);
    this.portal = deps.portal ?? createAgentPortalService(ctx.db, ctx.env, ctx.keyring);
    this.limits = { ...LIMITS, ...deps.limits };
  }

  private snapshot(): OwnerStateSnapshot {
    const owner = ownerRuntimeFor(this.ctx.db);
    owner.assertOwner();
    return owner.state.snapshot();
  }

  // ── the switch ────────────────────────────────────────────────────────────

  private voiceOn(snapshot: OwnerStateSnapshot): boolean {
    return isTruthyFlagValue(snapshot.setting(VOICE_ENABLED_FLAG), true);
  }
  /** Whether agents see the tools. */
  available(): boolean {
    const snapshot = this.snapshot();
    return callsAvailable(snapshot) && this.ring.count(snapshot) > 0;
  }
  async view(): Promise<{ enabled: boolean; voice: VoiceState['state']; phones: number }> {
    const { state } = await this.voice.state(), snapshot = this.snapshot();
    return { enabled: isTruthyFlagValue(snapshot.setting(CALLS_ENABLED_FLAG), true), voice: state, phones: this.ring.count(snapshot) };
  }
  async setEnabled(enabled: boolean, userId: number): Promise<void> {
    await new SettingsService(this.ctx.db).set(CALLS_ENABLED_FLAG, enabled ? '1' : '0');
    await new AdminEventsService(this.ctx.db).record({ type: 'calls.module', payload: { user_id: userId, enabled } });
    if (!enabled) this.current?.call.finish('stopped');
  }

  // ── the agent ─────────────────────────────────────────────────────────────

  private agent(host: Pick<Host, 'id'>): CallAgent {
    const snapshot = this.snapshot(), native = currentNativePrincipal(), caller = nativePlanCaller(snapshot);
    if (!native || !caller || caller.hostId !== host.id) throw new ForbiddenError('Only a registered agent session can call. ' + ASK_INSTEAD, 'call_agent_required');
    const address = snapshot.addresses.get(caller.addressId);
    return {
      addressId: caller.addressId, sessionId: caller.sessionId, target: caller.sessionId, hostId: caller.hostId, engine: caller.engine,
      name: address?.displayAlias || address?.launchName || snapshot.sessions.get(caller.sessionId)?.launchName || 'Agent', bridgeToken: native.bridgeToken,
    };
  }

  async start(args: unknown, host: Pick<Host, 'id'>): Promise<CallReply> {
    const input = parse(callStartInput, args), agent = this.agent(host);
    const known = this.starts.get(input.request_id);
    if (known) {
      if (known.addressId !== agent.addressId) throw new ConflictError('This request_id belongs to another call', 'call_request_conflict');
      return known.reply;
    }
    const reply = this.begin(input, agent);
    this.starts.set(input.request_id, { addressId: agent.addressId, reply });
    // A call that never came about may be tried again under the same id.
    reply.catch(() => this.starts.delete(input.request_id));
    return reply;
  }
  private async begin(input: z.output<typeof callStartInput>, agent: CallAgent): Promise<CallReply> {
    const snapshot = this.snapshot();
    if (!callsEnabled(snapshot)) throw new ForbiddenError(`Calls are switched off. ${ASK_INSTEAD}`, 'calls_disabled');
    this.assertFree(agent);
    const phones = this.ring.phones(snapshot, agent.sessionId);
    if (!phones.length) throw new ConflictError(`No phone can be called. ${ASK_INSTEAD}`, 'call_no_phone');
    const service = await this.voice.open().catch((error: unknown) => {
      throw error instanceof ApiError ? new ServiceUnavailableError(`The voice service is not ready. ${ASK_INSTEAD}`, error.code) : error;
    });
    try {
      // Somebody else may have been faster while the voice was asked.
      this.assertFree(agent);
    } catch (error) {
      discard(service);
      throw error;
    }
    const call = new Call(input.request_id, agent, input.reason, input.text, (ended) => this.ended(ended));
    let settle = (_asked: boolean) => {};
    const settled = new Promise<boolean>((resolve) => { settle = resolve; });
    const entry: Entry = { call, phones, answeredBy: null, settled, settle, replies: new Map(), handOverAt: 0 };
    this.entries.set(call.id, entry);
    this.current = entry;
    this.rang.set(agent.addressId, Date.now());
    this.watch();
    call.open(service);
    const expires = new Date(call.startedAt + this.limits.ring).toISOString();
    const reached = await this.ring.send(phones, (phone) => ({
      kind: 'call', notification_id: call.id, call_id: call.id, target_id: phone.target, agent_name: agent.name, engine: agent.engine, reason: input.reason, expires_at: expires,
    }), Math.ceil(this.limits.ring / 1000)).catch((error: unknown) => {
      call.finish('stopped');
      throw error;
    });
    if (!reached) {
      call.finish('stopped');
      throw new ServiceUnavailableError(`The call could not be sent to the phone. ${ASK_INSTEAD}`, 'call_push_failed');
    }
    return this.reply(entry, input.wait_seconds);
  }
  private assertFree(agent: CallAgent): void {
    if (this.current) {
      const own = this.current.call.agent.addressId === agent.addressId;
      throw new ConflictError(own ? 'You are already in a call: use call_say.' : `The line is busy: another agent is in a call. ${ASK_INSTEAD}`, 'call_busy');
    }
    const last = this.rang.get(agent.addressId) ?? 0, left = last + this.limits.gap - Date.now();
    if (left > 0) throw new ConflictError(`You called a moment ago. ${ASK_INSTEAD}`, 'call_too_soon', { retry_after_seconds: Math.ceil(left / 1000) });
  }

  async say(args: unknown, host: Pick<Host, 'id'>): Promise<CallReply> {
    const input = parse(callSayInput, args), agent = this.agent(host);
    const entry = [...this.entries.values()].filter(({ call }) => call.agent.addressId === agent.addressId).at(-1);
    if (!entry) throw new NotFoundError('You are in no call. call_start rings the operator.', 'call_not_found');
    const known = input.request_id ? entry.replies.get(input.request_id) : undefined;
    if (known) return known;
    const answer = this.said(entry, input, agent);
    if (input.request_id) entry.replies.set(input.request_id, answer);
    return answer;
  }
  private said(entry: Entry, input: z.output<typeof callSayInput>, agent: CallAgent): Promise<CallReply> {
    const { call } = entry;
    // A resumed agent goes on with its call; the newest proof writes the transcript.
    call.agent = { ...agent, name: call.agent.name };
    call.agentAt = Date.now();
    if (call.state === 'ended') return this.reply(entry, 0);
    const unread = call.hasUnread;
    // A goodbye over words the agent does not know yet is neither said nor done.
    if (input.text && !(input.hang_up && unread)) call.speak(input.text);
    if (input.hang_up) call.hangUp();
    return this.reply(entry, input.wait_seconds);
  }

  private async reply(entry: Entry, seconds: number): Promise<CallReply> {
    const { call } = entry;
    // A wait whose turn was cut off must not swallow words that belong to the next one.
    const mine = await call.wait(seconds * 1000);
    const { heard, notHeard } = mine ? call.take() : { heard: null, notHeard: null };
    const asked = call.state === 'ended' ? await entry.settled : false;
    return {
      call_id: call.id,
      state: call.state,
      heard,
      ...(notHeard ? { not_heard: notHeard } : {}),
      ...(call.talking ? { operator_speaking: true } : {}),
      ...(call.outcome ? { outcome: call.outcome } : {}),
      next: next(call, heard, asked),
    };
  }

  // ── the phone ─────────────────────────────────────────────────────────────

  private entryFor(id: string, caller: Caller): Entry {
    const entry = this.entries.get(id);
    if (!entry || !stillAllowed(this.snapshot(), caller.deviceId, entry.call.agent.sessionId)) throw new NotFoundError('This call is over', 'call_over');
    return entry;
  }
  /** The call that rings now or that this phone is in. */
  ringing(caller: Caller): Record<string, unknown> | null {
    const entry = this.current;
    if (!entry || !stillAllowed(this.snapshot(), caller.deviceId, entry.call.agent.sessionId)) return null;
    const { call, answeredBy } = entry;
    if (call.state === 'open' && answeredBy?.deviceId !== caller.deviceId) return null;
    return {
      call_id: call.id, state: call.state, agent_name: call.agent.name, engine: call.agent.engine, reason: call.reason,
      target_id: conversationTarget(this.snapshot(), call.agent.sessionId, caller.user.id),
      expires_at: new Date(call.startedAt + this.limits.ring).toISOString(),
    };
  }
  /** Declines while it rings. For the phone that has the call it hangs up, also without its socket. */
  decline(id: string, caller: Caller): void {
    const { call, answeredBy } = this.entryFor(id, caller);
    if (call.state === 'ringing') call.finish('declined');
    else if (answeredBy?.deviceId === caller.deviceId) call.finish('operator_hung_up');
  }
  /** Connecting is answering. The first phone gets the call, and gets it back after it lost its network. */
  answer(id: string, caller: Caller, phone: Browser): Call {
    const entry = this.entryFor(id, caller), { call } = entry;
    if (call.state === 'ended') throw new NotFoundError('This call is over', 'call_over');
    if (entry.answeredBy && entry.answeredBy.deviceId !== caller.deviceId) throw new ConflictError('Another phone took this call', 'call_taken');
    const first = !entry.answeredBy;
    entry.answeredBy = caller;
    call.answer(phone);
    this.seen(entry);
    if (first) this.silence(entry.phones.filter((other) => other.id !== caller.deviceId), call, 'answered_elsewhere');
    return call;
  }
  private silence(phones: Phone[], call: Call, reason: string): void {
    if (!phones.length) return;
    void this.ring.send(phones, (phone) => ({ kind: 'call_ended', notification_id: randomUUID(), call_id: call.id, target_id: phone.target, reason }), 60)
      .catch((error: unknown) => this.log?.warn({ err: error }, 'call end push failed'));
  }
  /** Who is on the phone with an agent needs no push about its chat. */
  private seen({ call, answeredBy }: Entry): void {
    if (answeredBy) observeCompanion(ownerRuntimeFor(this.ctx.db), answeredBy.deviceId, conversationTarget(this.snapshot(), call.agent.sessionId, answeredBy.user.id));
  }

  // ── time ──────────────────────────────────────────────────────────────────

  private watch(): void {
    if (this.timer) return;
    this.timer = setInterval(() => withOwnerBackgroundScope(() => {
      try {
        this.tick();
      } catch (error) {
        this.log?.error({ err: error }, 'call supervision failed');
        this.current?.call.finish('stopped');
      }
    }), this.limits.tick);
    this.timer.unref();
  }
  private tick(): void {
    const now = Date.now(), { current, limits } = this;
    if (current) {
      const { call, answeredBy } = current, snapshot = this.snapshot();
      if (call.listening) call.agentAt = now;
      if (!callsEnabled(snapshot) || (answeredBy && !stillAllowed(snapshot, answeredBy.deviceId, call.agent.sessionId))) call.finish('stopped');
      else if (snapshot.sessions.get(call.agent.sessionId)?.endedAt) call.finish('agent_silent');
      else if (call.state === 'ringing') {
        if (now - call.startedAt > limits.ring) call.finish('missed');
      } else if (call.lostAt && now - call.lostAt > limits.lost) call.finish('connection_lost');
      else if (now - call.agentAt > limits.silent) call.finish('agent_silent');
      else if (now - (call.answeredAt ?? now) > limits.longest) call.finish('too_long');
      else this.seen(current);
    }
    for (const [id, entry] of this.entries) {
      const over = entry.call.endedAt !== null && now - entry.call.endedAt > limits.keep;
      this.handOver(entry, over);
      if (over) {
        this.entries.delete(id);
        this.starts.delete(id);
      }
    }
    for (const [id, at] of this.rang) if (now - at > limits.gap) this.rang.delete(id);
    if (!this.entries.size) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }
  /**
   * What the operator says while the agent works is returned by its next
   * `call_say`. An agent that has ended its turn makes none, so it gets a message.
   */
  private handOver(entry: Entry, anyway: boolean): void {
    const { call, answeredBy } = entry;
    if (!answeredBy || !call.hasUnread) return;
    if (!anyway && (call.listening || call.talking || Date.now() < entry.handOverAt || Date.now() - call.agentAt < this.limits.handOver || !['idle', 'waiting'].includes(this.portal.activityOf(call.agent.sessionId)))) return;
    const { heard } = call.take();
    if (!heard) return;
    const actor: PortalActor = { kind: 'admin', user: { id: answeredBy.user.id, displayName: answeredBy.user.name } };
    void this.portal.enqueueMessage(actor, { sessionId: call.agent.sessionId, clientMessageId: randomUUID(), content: spokenMessage(call, heard), standalone: true })
      .catch((error: unknown) => {
        // An agent that is away right now may come back while the call is remembered.
        call.putBack(heard);
        entry.handOverAt = Date.now() + HAND_OVER_AGAIN_MS;
        this.log?.warn({ err: error }, 'words of a call could not be handed to the agent');
      });
  }

  // ── the end ───────────────────────────────────────────────────────────────

  private ended(call: Call): void {
    const entry = this.entries.get(call.id)!;
    if (this.current === entry) this.current = null;
    if (AGAIN.includes(call.outcome!)) this.rang.delete(call.agent.addressId);
    withOwnerBackgroundScope(() => {
      if (!entry.answeredBy) this.silence(entry.phones, call, call.outcome!);
      else this.seen(entry);
      void this.keep(entry).then(entry.settle, (error: unknown) => {
        this.log?.warn({ err: error }, 'the record of a call could not be written');
        entry.settle(false);
      });
    });
  }
  /** What stays of a call: its words or its question in the agent's chat, and one line in the log without either. */
  private async keep({ call, answeredBy }: Entry): Promise<boolean> {
    const { agent, outcome } = call;
    const seconds = call.answeredAt ? Math.round((call.endedAt! - call.answeredAt) / 1000) : 0;
    await new AdminEventsService(this.ctx.db)
      .record({ type: 'calls.ended', hostId: agent.hostId, payload: { agent: agent.name, engine: agent.engine, outcome, seconds, user_id: answeredBy?.user.id ?? null } })
      .catch((error: unknown) => this.log?.warn({ err: error }, 'a call could not be logged'));
    if (answeredBy) {
      if (call.lines.some((line) => line.who === 'operator'))
        await this.write(agent, 'assistant_message', { ...transcript(call, answeredBy.user.name) });
      return false;
    }
    if (!['missed', 'declined', 'voice_failed'].includes(outcome!)) return false;
    const now = new Date().toISOString();
    // The portal keeps one open question per session; the agent's own goes first.
    const open = this.snapshot().table('agentPrompts').by('sessionId', agent.sessionId).some((prompt) => prompt.status === 'open' && (!prompt.expiresAt || prompt.expiresAt > now));
    if (open) return false;
    await this.write(agent, 'waiting_input', { ...missedQuestion(call), prompt_id: randomUUID(), answer_mode: 'text' });
    return true;
  }
  private write(agent: CallAgent, type: 'assistant_message' | 'waiting_input', payload: Record<string, unknown>): Promise<unknown> {
    return this.portal.addAgentEvent(agent.sessionId, agent.bridgeToken, { clientEventId: randomUUID(), type, source: 'bridge', payload }, agent.hostId, type === 'assistant_message');
  }

  /** The server goes down: the call ends in order, and its words are kept. */
  async close(): Promise<void> {
    this.current?.call.finish('stopped');
    for (const entry of this.entries.values()) this.handOver(entry, true);
    clearInterval(this.timer);
    this.timer = undefined;
    await Promise.all([...this.entries.values()].map((entry) => entry.settled));
  }
}

/** What the agent does now, said where it reads it. */
function next(call: Call, heard: string | null, asked: boolean): string {
  if (call.state === 'ended') {
    if (call.outcome === 'agent_hung_up') return call.answeredAt ? 'You hung up. What was said is in your portal chat.' : 'The phone stopped ringing.';
    if (call.outcome === 'operator_hung_up') return `The operator hung up.${heard ? ' Act on what was said.' : ''} Do not call back about the same thing.`;
    if (call.outcome === 'connection_lost') return 'The connection broke off. Call again if it still burns, or ask with agent_portal_ask.';
    if (asked) return 'Nobody answered. Your question now stands in the portal, sent as yours: do not ask it again. The answer reaches you like any portal answer.';
    return `The call is over. ${ASK_INSTEAD}`;
  }
  if (call.state === 'ringing') return 'It is still ringing. Wait on with call_say without text.';
  if (heard) return 'Answer with call_say. If you have to look something up, say so first with wait_seconds 0, then work, then speak.';
  return 'The line is open. Wait on with call_say without text.';
}

let shared: { db: unknown; service: CallService } | null = null;
/** One instance per database handle: the MCP tools and the app talk about the same call. */
export function callService(ctx: Pick<RouteContext, 'db' | 'env' | 'keyring'>): CallService {
  if (!shared || shared.db !== ctx.db) shared = { db: ctx.db, service: new CallService(ctx) };
  return shared.service;
}
