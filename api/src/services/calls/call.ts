/**
 * One call of an agent to the operator's phone (docs/calls.md). The agent's side
 * are tool calls: it says something and gets back what was said to it. The other
 * side is a phone that rings, answers, may lose its network and come back.
 *
 * The voice line opens while the phone still rings, so that the models are
 * loaded and the first sentence is ready when somebody answers.
 */
import type { WebSocket } from 'ws';
import { discard, VoiceLine, type Browser } from '../chat/line.js';
import { languageOf, Sentences } from '../chat/spoken.js';

export type CallState = 'ringing' | 'open' | 'ended';
export type CallOutcome =
  /** The agent or the operator hung up. */
  | 'agent_hung_up'
  | 'operator_hung_up'
  | 'declined'
  | 'missed'
  /** The agent said nothing for too long. */
  | 'agent_silent'
  /** The phone lost its network and did not come back. */
  | 'connection_lost'
  | 'too_long'
  /** The voice service broke off. */
  | 'voice_failed'
  /** Switched off, signed out, or the server restarted. */
  | 'stopped';

export interface CallLine {
  who: 'agent' | 'operator';
  text: string;
}
export interface CallAgent {
  addressId: string;
  sessionId: string;
  /** What the app calls the conversation: the daemon session, if there is one. */
  target: string;
  hostId: number;
  name: string;
  engine: string;
  bridgeToken: string;
}

const MANNER = { voice: 'F2', speed: 1.05, patience: 1 };
/** How long the last sentence may take to be understood after somebody hung up. */
const LAST_WORDS_MS = 4000;

/** The phone on the other end. While there is none, what it has to hear is kept for it. */
class Handset implements Browser {
  private phone: Browser | null = null;
  private readonly pieces = new Map<number, { event: object; sound?: Buffer }>();
  private latest: { event: object; sound?: Buffer } | undefined;

  get connected(): boolean {
    return this.phone !== null;
  }
  json(event: object): void {
    const { type, id } = event as { type: string; id: number };
    if (type === 'audio') this.pieces.set(id, (this.latest = { event }));
    if (type === 'hush') this.pieces.clear();
    this.phone?.json(event);
  }
  sound(bytes: Buffer): void {
    if (this.latest) this.latest.sound = bytes;
    this.latest = undefined;
    this.phone?.sound(bytes);
  }
  played(id: number): void {
    this.pieces.delete(id);
  }
  attach(phone: Browser, greeting: object): void {
    const before = this.phone;
    this.phone = phone;
    before?.close(4003, 'replaced');
    phone.json(greeting);
    // Also what was playing when the network broke: from the start of that sentence.
    for (const { event, sound } of this.pieces.values()) {
      if (!sound) continue;
      phone.json(event);
      phone.sound(sound);
    }
  }
  detach(phone: Browser): boolean {
    if (this.phone !== phone) return false;
    this.phone = null;
    return true;
  }
  close(code: number, reason: string): void {
    this.phone?.close(code, reason);
    this.phone = null;
    this.pieces.clear();
  }
}

export class Call extends VoiceLine {
  state: CallState = 'ringing';
  outcome: CallOutcome | null = null;
  readonly startedAt = Date.now();
  answeredAt: number | null = null;
  endedAt: number | null = null;
  /** Since when the phone is away. */
  lostAt: number | null = null;
  /** The last tool call of the agent; a waiting one counts as now. */
  agentAt = Date.now();
  /** What both said, in order. */
  readonly lines: CallLine[] = [];
  private readonly handset: Handset;
  /** What the operator said and no tool call has returned yet. */
  private unread: string[] = [];
  private unheard = '';
  private operatorSpeaking = false;
  private hangingUp = false;
  /** It is over, and only the last sentence is still being understood. */
  private leaving: CallOutcome | null = null;
  private leavingTimer: ReturnType<typeof setTimeout> | undefined;
  /** Counts the waits of the agent: a new one takes the place of one whose turn was cut off. */
  private listener = 0;
  private readonly waiting = new Set<() => void>();

  constructor(readonly id: string, public agent: CallAgent, readonly reason: string, readonly opening: string, private readonly onEnd: (call: Call) => void) {
    const handset = new Handset();
    super(handset, MANNER);
    this.handset = handset;
    this.language = languageOf(`${opening} ${reason}`);
  }

  open(service: WebSocket): void {
    if (this.closed) return discard(service);
    this.connect(service);
    this.speak(this.opening);
  }

  // --- the phone

  get connected(): boolean {
    return this.handset.connected;
  }
  answer(phone: Browser): void {
    if (this.state === 'ended') return;
    this.state = 'open';
    this.answeredAt ??= Date.now();
    this.lostAt = null;
    this.handset.attach(phone, {
      type: 'call', call_id: this.id, agent: this.agent.name, engine: this.agent.engine, reason: this.reason, seconds: Math.round((Date.now() - this.answeredAt) / 1000), agent_listens: this.listening,
    });
    this.changed();
  }
  /** The socket of this phone is gone without a goodbye. */
  lost(phone: Browser): void {
    if (this.handset.detach(phone) && this.state === 'open') this.lostAt = Date.now();
  }
  override microphone(sound: Buffer): void {
    if (this.state === 'open') super.microphone(sound);
  }
  override order(value: unknown): void {
    const { type, id } = (value ?? {}) as { type?: unknown; id?: unknown };
    if (type === 'hangup') return this.finish('operator_hung_up');
    if (type === 'played' && typeof id === 'number') this.handset.played(id);
    super.order(value);
    if (type === 'hush' && this.hangingUp) this.finish('agent_hung_up');
  }

  // --- the agent

  /** Speaks a text after what is still being said. */
  speak(text: string): void {
    const sentences = new Sentences();
    this.language = languageOf(text, this.language);
    const pieces = [...sentences.feed(text), ...sentences.end()];
    if (!pieces.length) return;
    this.lines.push({ who: 'agent', text: text.trim() });
    this.awaited = true;
    this.say(pieces);
  }
  /** Hangs up once everything was heard. Words the agent does not know yet come first, also those being said now. */
  hangUp(): void {
    if (this.unread.length) return;
    if (this.state === 'open' && (this.speaking || this.operatorSpeaking)) this.hangingUp = true;
    else this.finish('agent_hung_up');
  }
  /** Until the operator has said something, the call is over, or the time is up. False: a later wait took over. */
  async wait(milliseconds: number): Promise<boolean> {
    const until = Date.now() + milliseconds, mine = ++this.listener;
    this.agentAt = Date.now();
    this.changed();
    while (mine === this.listener && this.state !== 'ended' && !(this.unread.length && !this.operatorSpeaking) && Date.now() < until) {
      let wake = () => {};
      const news = new Promise<void>((resolve) => { wake = resolve; });
      const timer = setTimeout(wake, until - Date.now());
      this.waiting.add(wake);
      this.tellListening();
      await news;
      clearTimeout(timer);
      this.waiting.delete(wake);
    }
    this.agentAt = Date.now();
    this.tellListening();
    return mine === this.listener;
  }
  get listening(): boolean {
    return this.waiting.size > 0;
  }
  get talking(): boolean {
    return this.operatorSpeaking;
  }
  get hasUnread(): boolean {
    return this.unread.length > 0;
  }
  /** What the agent has not been told yet; afterwards it has. */
  take(): { heard: string | null; notHeard: string | null } {
    const heard = this.unread.join(' ') || null, notHeard = this.unheard || null;
    this.unread = [];
    this.unheard = '';
    return { heard, notHeard };
  }

  /** Words that could not be handed on after all. */
  putBack(heard: string): void {
    this.unread.unshift(heard);
  }

  // --- the end

  /** Somebody who hangs up in the middle of a sentence has still said it: it is understood first. */
  finish(outcome: CallOutcome): void {
    if (this.state === 'ended' || (this.leaving && outcome !== 'stopped' && outcome !== 'voice_failed')) return;
    if (this.operatorSpeaking && !this.leaving && outcome !== 'stopped' && outcome !== 'voice_failed') {
      this.leaving = outcome;
      this.leavingTimer = setTimeout(() => this.over(outcome), LAST_WORDS_MS);
      return this.send({ type: 'finish' });
    }
    this.over(this.leaving ?? outcome);
  }
  protected override finished(): void {
    if (this.leaving) this.over(this.leaving);
  }
  private over(outcome: CallOutcome): void {
    if (this.state === 'ended') return;
    clearTimeout(this.leavingTimer);
    this.operatorSpeaking = false;
    this.state = 'ended';
    this.outcome = outcome;
    this.endedAt = Date.now();
    if (this.speaking) this.unheard ||= this.remaining.join(' ');
    this.handset.json({ type: 'ended', reason: outcome });
    super.end(1000, outcome);
    this.changed();
    this.onEnd(this);
  }
  /** The voice service went away. */
  override end(): void {
    this.finish('voice_failed');
  }

  // --- the voice line

  protected override words(text: string): void {
    this.operatorSpeaking = false;
    this.unheard = [this.unheard, ...this.remaining].filter(Boolean).join(' ');
    // Also with nothing on the loudspeaker: the phone fell silent when the speech began, and waits for this.
    this.interrupt();
    this.hangingUp = false;
    this.lines.push({ who: 'operator', text });
    this.unread.push(text);
    this.changed();
  }
  protected override speech(on: boolean): void {
    this.operatorSpeaking = on;
    this.changed();
    // It was a cough: the goodbye still counts.
    if (!on && this.hangingUp && !this.speaking) this.finish('agent_hung_up');
  }
  protected override quiet(): void {
    if (this.hangingUp && !this.operatorSpeaking) this.finish('agent_hung_up');
  }
  /** During the last sentence a "yes" is an answer; before it, "mhm" means go on. */
  protected override get goesOn(): boolean {
    return this.remaining.length > 1;
  }
  private changed(): void {
    for (const wake of [...this.waiting]) wake();
  }
  private toldListening: boolean | undefined;
  /** The phone shows whether the agent listens or is busy with something. */
  private tellListening(): void {
    if (this.state !== 'open' || this.toldListening === this.listening) return;
    this.toldListening = this.listening;
    this.handset.json({ type: 'agent', listens: this.listening });
  }
}
