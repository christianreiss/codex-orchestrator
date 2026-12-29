/**
 * One microphone and one loudspeaker, connected to the voice service: what was
 * said, sentence by sentence what is spoken, and who speaks over whom. What the
 * words are for is up to the class on top: Iris Chat (`talk.ts`) or a call of an
 * agent (`../calls/call.ts`). No sound is kept anywhere.
 */
import { WebSocket } from 'ws';
import { z } from 'zod';
import { ValidationError } from '../../http/errors.js';
import { isNod, languageOf } from './spoken.js';

const orderSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('played'), id: z.number().int() }),
  z.object({ type: z.literal('finish') }),
  z.object({ type: z.literal('hush') }),
]);
type Heard = { type: 'speech' } | { type: 'nothing' } | { type: 'finished' } | { type: 'ready' } | { type: 'heard'; text: string; final: boolean } | { type: 'audio'; id: number; rate: number };

/** Pieces that are made before the first of them was played. */
const AHEAD = 3;

/** The far end: a page or a phone. */
export interface Browser {
  json(event: object): void;
  sound(bytes: Buffer): void;
  close(code: number, reason: string): void;
}
export interface Manner {
  voice: string;
  speed: number;
  /** Seconds of silence after which somebody is done; the service has its own least. */
  patience: number;
}

/** Lets go of a connection nobody listens to yet. Without a listener its error would end the process. */
export function discard(service: WebSocket): void {
  service.on('error', () => {});
  service.terminate();
}

export abstract class VoiceLine {
  protected service: WebSocket | undefined;
  protected language = 'na';
  /** Raised when what was still to be said is thrown away. */
  protected epoch = 0;
  /** The far end still waits for the `end` of what it hears. */
  protected awaited = false;
  protected closed = false;
  private readonly early: Buffer[] = [];
  private readonly queue: Array<{ id: number; text: string }> = [];
  private readonly unplayed = new Map<number, string>();
  private pieces = 0;
  /** The microphone went off before the models were loaded. */
  private finishing = false;
  private next: { id: number; rate: number } | undefined;

  protected constructor(protected readonly browser: Browser, private readonly manner: Manner) {}

  /** What was said, once the speaker is done. */
  protected abstract words(text: string): void;
  /** Whether more is coming than what is queued. */
  protected get answering(): boolean {
    return false;
  }
  /** The voice service is there; what the class on top wants to tell it first. */
  protected opened(): void {}
  /** Somebody began to speak, or it was nothing after all. */
  protected speech(_on: boolean): void {}
  /** Everything that was to be said was played. */
  protected quiet(): void {}
  /** After `finish`: the last words were understood. */
  protected finished(): void {}

  protected connect(service: WebSocket): void {
    this.service = service;
    service.on('error', () => this.end(1011, 'voice_unreachable'));
    service.on('close', () => this.end(1011, 'voice_unreachable'));
    service.on('message', (data: Buffer, binary: boolean) => {
      if (binary) this.spoke(data);
      else this.heard(JSON.parse(data.toString('utf8')) as Heard);
    });
    service.on('open', () => {
      this.opened();
      for (const sound of this.early.splice(0)) service.send(sound);
      if (this.finishing) this.send({ type: 'finish' });
      this.pump();
    });
  }
  microphone(sound: Buffer): void {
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
        // The far end falls silent at once; whether it was meant shows a moment later.
        this.browser.json({ type: 'speech' });
        return this.speech(true);
      case 'nothing':
        this.browser.json({ type: 'resume' });
        return this.speech(false);
      case 'finished':
        this.browser.json({ type: 'finished' });
        return this.finished();
      case 'audio':
        this.next = event;
        return;
      case 'heard':
        if (event.final && this.goesOn && isNod(event.text)) {
          this.browser.json({ type: 'resume' });
          return this.speech(false);
        }
        this.browser.json(event);
        if (event.final) this.words(event.text);
    }
  }
  protected get speaking(): boolean {
    return this.unplayed.size > 0 || this.queue.length > 0;
  }
  /** The sentences that were not played to their end, in order. */
  protected get remaining(): string[] {
    return [...this.unplayed.values(), ...this.queue.map((piece) => piece.text)];
  }
  /** There is more to listen to. After a question "yes" is the answer, not a nod. */
  protected get goesOn(): boolean {
    const last = this.remaining.at(-1);
    return last !== undefined && (this.answering || !last.trimEnd().endsWith('?'));
  }

  // --- speaking

  protected say(texts: string[], written = ''): void {
    // The last word may still be growing: a "w" is Polish, a "wenn" is not.
    if (written && texts.length) this.language = languageOf(written.replace(/\p{L}+$/u, ''), this.language);
    for (const text of texts) this.queue.push({ id: ++this.pieces, text });
    this.pump();
  }
  protected pump(): void {
    if (this.service?.readyState !== WebSocket.OPEN) return;
    while (this.queue.length && this.unplayed.size < AHEAD) {
      const piece = this.queue.shift()!;
      this.unplayed.set(piece.id, piece.text);
      this.send({ type: 'say', ...piece, voice: this.manner.voice, speed: this.manner.speed, lang: this.language, quick: this.unplayed.size < AHEAD });
    }
    const over = this.awaited && !this.speaking && !this.answering;
    if (over) {
      this.awaited = false;
      this.browser.json({ type: 'end' });
    }
    this.send({ type: 'listen', playing: this.speaking, patience: this.manner.patience });
    if (over) this.quiet();
  }
  private spoke(bytes: Buffer): void {
    const { next } = this;
    this.next = undefined;
    const text = next && this.unplayed.get(next.id);
    if (!next || text === undefined) return;
    this.browser.json({ type: 'audio', id: next.id, rate: next.rate, text });
    this.browser.sound(bytes);
  }
  protected interrupt(): void {
    this.epoch += 1;
    this.awaited = false;
    this.queue.length = 0;
    this.unplayed.clear();
    this.send({ type: 'hush' });
    this.send({ type: 'listen', playing: false, patience: this.manner.patience });
    this.browser.json({ type: 'hush' });
  }
  protected send(order: object): void {
    if (this.service?.readyState === WebSocket.OPEN) this.service.send(JSON.stringify(order));
  }
}
