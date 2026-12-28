/**
 * One microphone and one loudspeaker of a browser (docs/chat.md, "Speaking"):
 * a conversation by voice, dictation, or reading an answer out. What is said is
 * an ordinary message of the conversation; no sound is kept anywhere.
 */
import { randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';
import { z } from 'zod';
import { ApiError, ValidationError } from '../../http/errors.js';
import { selectionSchema, textOf } from './contracts.js';
import type { ChatService } from './service.js';
import { isNod, languageOf, Sentences } from './spoken.js';

const id = z.guid().transform((value) => value.toLowerCase());
const voice = { voice: z.string().max(8).default('F2'), speed: z.number().min(0.7).max(1.5).default(1.05) };
export const startSchema = z.discriminatedUnion('mode', [
  z.object({ type: z.literal('start'), mode: z.literal('talk'), conversation_id: id, selection: selectionSchema, web_search: z.boolean().default(true), ...voice }).strict(),
  z.object({ type: z.literal('start'), mode: z.literal('dictate') }).strict(),
  z.object({ type: z.literal('start'), mode: z.literal('read'), conversation_id: id, message_id: id, ...voice }).strict(),
]);
const orderSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('played'), id: z.number().int() }),
  z.object({ type: z.literal('finish') }),
  z.object({ type: z.literal('hush') }),
]);
type Start = z.output<typeof startSchema>;
type Heard = { type: 'speech' } | { type: 'nothing' } | { type: 'finished' } | { type: 'ready' } | { type: 'heard'; text: string; final: boolean } | { type: 'audio'; id: number; rate: number };

/** Pieces that are made before the first of them was played. */
const AHEAD = 3;

export interface Browser {
  json(event: object): void;
  sound(bytes: Buffer): void;
  close(code: number, reason: string): void;
}

export class Talk {
  private service: WebSocket | undefined;
  private readonly early: Buffer[] = [];
  private readonly queue: Array<{ id: number; text: string }> = [];
  private readonly unplayed = new Map<number, string>();
  private readonly followed = new Set<string>();
  private pieces = 0;
  private language = 'na';
  /** Raised when what was still to be said is thrown away. */
  private epoch = 0;
  private answering = false;
  /** The page still waits for the `end` of what it hears. */
  private awaited = false;
  /** The microphone went off before the models were loaded. */
  private finishing = false;
  private closed = false;
  private unfollow = () => {};
  private unsubscribe = () => {};
  /** One sentence after another, also when the second comes while the first is being sent. */
  private sending: Promise<void> = Promise.resolve();
  /** What was said and is not sent yet. */
  private unsent = 0;
  private next: { id: number; rate: number } | undefined;

  constructor(
    private readonly chat: ChatService,
    private readonly userId: number,
    private readonly start: Start,
    private readonly browser: Browser,
    private readonly fail: (error: unknown) => void,
  ) {}

  async open(): Promise<void> {
    const { start } = this;
    if (start.mode === 'talk') start.selection = await this.chat.engines.resolve(start.selection);
    const read = start.mode === 'read' ? await this.chat.store.message(this.userId, start.message_id) : null;
    if (start.mode !== 'dictate') await this.chat.store.head(this.userId, start.conversation_id);
    const service = await this.chat.voice.open();
    if (this.closed) return service.terminate();
    this.service = service;
    service.on('error', () => this.end(1011, 'voice_unreachable'));
    service.on('close', () => this.end(1011, 'voice_unreachable'));
    service.on('message', (data: Buffer, binary: boolean) => {
      if (binary) this.spoke(data);
      else this.heard(JSON.parse(data.toString('utf8')) as Heard);
    });
    service.on('open', () => {
      if (start.mode === 'dictate') service.send(JSON.stringify({ type: 'listen', playing: false, patience: 0.9 }));
      for (const sound of this.early.splice(0)) service.send(sound);
      if (this.finishing) this.send({ type: 'finish' });
      this.pump();
    });
    if (start.mode === 'talk') {
      // Also an answer that began by itself, because an agent wrote, is spoken.
      const look = () => {
        const run = this.chat.store.runs().find((entry) => entry.conversationId === start.conversation_id);
        if (run) this.follow(run.id);
      };
      this.unsubscribe = this.chat.store.owner.state.subscribe(look);
      look();
    } else if (read) {
      const sentences = new Sentences(), text = textOf(read.parts);
      this.language = languageOf(text);
      this.awaited = true;
      this.say([...sentences.feed(text), ...sentences.end()]);
    }
  }
  microphone(sound: Buffer): void {
    if (this.start.mode === 'read') return;
    if (this.service?.readyState === WebSocket.OPEN) this.service.send(sound);
    // The models may still be loading: what is said meanwhile is not lost.
    else if (this.early.length < 1000) this.early.push(sound);
  }
  order(value: unknown): void {
    const { data } = orderSchema.safeParse(value);
    if (!data) throw new ValidationError('Unknown order');
    if (data.type === 'played') {
      this.unplayed.delete(data.id);
      this.pump();
    } else if (data.type === 'hush') this.interrupt();
    else if (this.service?.readyState === WebSocket.OPEN) this.send({ type: 'finish' });
    else this.finishing = true;
  }
  end(code = 1000, reason = ''): void {
    if (this.closed) return;
    this.closed = true;
    this.unsubscribe();
    this.unfollow();
    if (this.service?.readyState === WebSocket.CONNECTING) this.service.terminate();
    else this.service?.close(1000);
    this.browser.close(code, reason);
  }

  // --- hearing

  private heard(event: Heard): void {
    switch (event.type) {
      case 'ready':
        return this.browser.json({ type: 'ready' });
      case 'speech':
        // The page falls silent at once; whether it was meant shows a moment later.
        return this.browser.json({ type: 'speech' });
      case 'nothing':
        return this.browser.json({ type: 'resume' });
      case 'finished':
        return this.browser.json({ type: 'finished' });
      case 'audio':
        this.next = event;
        return;
      case 'heard':
        if (event.final && this.goesOn && isNod(event.text)) return this.browser.json({ type: 'resume' });
        this.browser.json(event);
        if (!event.final || this.start.mode !== 'talk') return;
        this.interrupt();
        this.unsent += 1;
        this.sending = this.sending.then(() => this.ask(event.text)).catch((error) => this.trouble(error));
    }
  }
  private get speaking(): boolean {
    return this.unplayed.size > 0 || this.queue.length > 0;
  }
  /** There is more to listen to. After a question "yes" is the answer, not a nod. */
  private get goesOn(): boolean {
    const last = this.queue.at(-1)?.text ?? [...this.unplayed.values()].at(-1);
    return this.start.mode === 'talk' && last !== undefined && (this.answering || !last.trimEnd().endsWith('?'));
  }
  private async ask(text: string): Promise<void> {
    const { start, chat, userId } = this;
    this.unsent -= 1;
    if (start.mode !== 'talk' || this.closed) return;
    // Speaking over an answer ends it; the store takes one at a time.
    await chat.stopConversation(start.conversation_id);
    this.language = languageOf(text, this.language);
    const { run } = await chat.store.send(userId, start.conversation_id, {
      client_message_id: randomUUID(), parent_id: chat.store.headOf(start.conversation_id), text, files: [], selection: start.selection, web_search: start.web_search, mode: 'voice',
    });
    this.follow(run.id);
  }
  private trouble(error: unknown): void {
    if (this.closed) return;
    if (!(error instanceof ApiError)) return this.fail(error);
    this.browser.json({ type: 'error', code: error.code, message: error.message });
    this.browser.json({ type: 'end' });
  }

  // --- speaking

  private follow(runId: string): void {
    if (this.followed.has(runId) || this.closed) return;
    this.followed.add(runId);
    // The user has gone on speaking: only the answer to their last words is worth hearing.
    if (this.unsent) return;
    this.unfollow();
    const sentences = new Sentences(), { epoch } = this;
    let written = '';
    this.answering = this.awaited = true;
    this.browser.json({ type: 'answer', run_id: runId });
    this.unfollow = this.chat.live.open(runId).follow(0, ({ event, data }) => {
      if (this.epoch !== epoch) return;
      if (event === 'delta') {
        const { type, text } = data as { type: string; text: string };
        if (type !== 'text') return;
        written += text;
        this.say(sentences.feed(text), written);
      } else if (event === 'part') {
        // "One moment, I'll look": said before the search, not after it.
        this.say(sentences.end(), written);
      } else {
        const { message } = data as { message: { status: string; error: { code: string; message: string } | null } };
        this.say(sentences.end(), written);
        this.answering = false;
        if (message.error) this.browser.json({ type: 'error', ...message.error });
        this.pump();
      }
    });
  }
  private say(texts: string[], written = ''): void {
    // The last word may still be growing: a "w" is Polish, a "wenn" is not.
    if (written && texts.length) this.language = languageOf(written.replace(/\p{L}+$/u, ''), this.language);
    for (const text of texts) this.queue.push({ id: ++this.pieces, text });
    this.pump();
  }
  private pump(): void {
    if (this.service?.readyState !== WebSocket.OPEN) return;
    while (this.queue.length && this.unplayed.size < AHEAD) {
      const piece = this.queue.shift()!, { start } = this;
      if (start.mode === 'dictate') return;
      this.unplayed.set(piece.id, piece.text);
      this.send({ type: 'say', ...piece, voice: start.voice, speed: start.speed, lang: this.language, quick: this.unplayed.size < AHEAD });
    }
    if (this.awaited && !this.speaking && !this.answering) {
      this.awaited = false;
      this.browser.json({ type: 'end' });
    }
    this.send({ type: 'listen', playing: this.speaking, patience: 0 });
  }
  private spoke(bytes: Buffer): void {
    const { next } = this;
    this.next = undefined;
    const text = next && this.unplayed.get(next.id);
    if (!next || text === undefined) return;
    this.browser.json({ type: 'audio', id: next.id, rate: next.rate, text });
    this.browser.sound(bytes);
  }
  private interrupt(): void {
    this.epoch += 1;
    this.unfollow();
    this.answering = this.awaited = false;
    this.queue.length = 0;
    this.unplayed.clear();
    this.send({ type: 'hush' });
    this.send({ type: 'listen', playing: false, patience: 0 });
    this.browser.json({ type: 'hush' });
  }
  private send(order: object): void {
    if (this.service?.readyState === WebSocket.OPEN) this.service.send(JSON.stringify(order));
  }
}
