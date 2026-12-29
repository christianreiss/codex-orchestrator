/**
 * One microphone and one loudspeaker of a browser (docs/chat.md, "Speaking"):
 * a conversation by voice, dictation, or reading an answer out. What is said is
 * an ordinary message of the conversation; no sound is kept anywhere.
 */
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { ApiError } from '../../http/errors.js';
import { selectionSchema, textOf } from './contracts.js';
import { discard, VoiceLine, type Browser } from './line.js';
import type { ChatService } from './service.js';
import { languageOf, Sentences } from './spoken.js';

const id = z.guid().transform((value) => value.toLowerCase());
const voice = { voice: z.string().max(8).default('F2'), speed: z.number().min(0.7).max(1.5).default(1.05) };
export const startSchema = z.discriminatedUnion('mode', [
  z.object({ type: z.literal('start'), mode: z.literal('talk'), conversation_id: id, selection: selectionSchema, web_search: z.boolean().default(true), ...voice }).strict(),
  z.object({ type: z.literal('start'), mode: z.literal('dictate') }).strict(),
  z.object({ type: z.literal('start'), mode: z.literal('read'), conversation_id: id, message_id: id, ...voice }).strict(),
]);
type Start = z.output<typeof startSchema>;

/** Who dictates thinks between the words, and no answer waits for the end of the sentence. */
const DICTATION = { voice: 'F2', speed: 1.05, patience: 0.9 };

export class Talk extends VoiceLine {
  /** An answer was written to its end, and nothing came from the microphone since. */
  private ended = false;
  private readonly followed = new Set<string>();
  private writing = false;
  private unfollow = () => {};
  private unsubscribe = () => {};
  /** One sentence after another, also when the second comes while the first is being sent. */
  private sending: Promise<void> = Promise.resolve();
  /** What was said and is not sent yet. */
  private unsent = 0;

  constructor(
    private readonly chat: ChatService,
    private readonly userId: number,
    private readonly start: Start,
    browser: Browser,
    private readonly fail: (error: unknown) => void,
  ) {
    super(browser, start.mode === 'dictate' ? DICTATION : { voice: start.voice, speed: start.speed, patience: 0 });
  }

  async open(): Promise<void> {
    const { start } = this;
    if (start.mode === 'talk') start.selection = await this.chat.engines.resolve(start.selection);
    const read = start.mode === 'read' ? await this.chat.store.message(this.userId, start.message_id) : null;
    if (start.mode !== 'dictate') await this.chat.store.head(this.userId, start.conversation_id);
    const service = await this.chat.voice.open();
    if (this.closed) return discard(service);
    this.connect(service);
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
  override microphone(sound: Buffer): void {
    // It comes all the time, muted or not: whoever sends it is there, and hears the answer.
    if (this.ended) { this.ended = false; if (this.start.mode === 'talk') this.chat.saw(this.start.conversation_id); }
    if (this.start.mode !== 'read') super.microphone(sound);
  }
  override end(code = 1000, reason = ''): void {
    if (this.closed) return;
    this.unsubscribe();
    this.unfollow();
    super.end(code, reason);
  }
  protected override opened(): void {
    // Before the sound that waited for the models; the line tells its patience only after that.
    if (this.start.mode === 'dictate') this.send({ type: 'listen', playing: false, patience: DICTATION.patience });
  }

  protected override words(text: string): void {
    if (this.start.mode !== 'talk') return;
    this.interrupt();
    this.unsent += 1;
    this.sending = this.sending.then(() => this.ask(text)).catch((error) => this.trouble(error));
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

  protected override get answering(): boolean {
    return this.writing;
  }
  private follow(runId: string): void {
    if (this.followed.has(runId) || this.closed) return;
    this.followed.add(runId);
    // The user has gone on speaking: only the answer to their last words is worth hearing.
    if (this.unsent) return;
    this.unfollow();
    const sentences = new Sentences(), { epoch } = this;
    let written = '';
    this.writing = this.awaited = true;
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
        this.writing = false;
        this.ended = true;
        if (message.error) this.browser.json({ type: 'error', ...message.error });
        this.pump();
      }
    });
  }
  protected override interrupt(): void {
    this.unfollow();
    this.writing = false;
    super.interrupt();
  }
}
