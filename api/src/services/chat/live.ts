/**
 * Answers being written, in memory. The browser follows one through SSE; every
 * event has a number, so a reconnect continues where it stopped. Text reaches
 * the database in checkpoints and at the end, never per piece.
 */
import type { MessageView, Part, Usage } from './contracts.js';

export interface LiveEvent {
  id: number;
  event: 'delta' | 'part' | 'done';
  data: unknown;
}
type Listener = (event: LiveEvent) => void;

export class LiveRun {
  readonly parts: Part[] = [];
  usage: Usage | null = null;
  finished = false;
  private readonly events: LiveEvent[] = [];
  private readonly listeners = new Set<Listener>();

  private before = 0;
  /** Somebody has it on the screen. */
  get watched(): boolean {
    return this.listeners.size > 0;
  }

  /** Numbers an earlier process may have given out are left out, so that a page that comes back misses nothing. */
  startAfter(before: number): void {
    if (!this.events.length) this.before = before;
  }

  /** Appends to the open part of this kind, or opens a new one. */
  append(type: 'text' | 'thinking', text: string): void {
    if (!text) return;
    const last = this.parts.at(-1);
    if (last?.type === type) last.text += text;
    else this.parts.push({ type, text });
    this.push('delta', { part: this.parts.length - 1, type, text });
  }
  /** Adds a search, tool or card, or replaces the one with the same id. */
  put(part: Extract<Part, { type: 'search' | 'tool' | 'action' | 'code' | 'file' | 'document' | 'research' }>): void {
    if (this.finished) return;
    const at = this.parts.findIndex((other) => other.type === part.type && idOf(other) === idOf(part));
    const index = at < 0 ? this.parts.push(part) - 1 : at;
    this.parts[index] = part;
    this.push('part', { part: index, value: part });
  }
  /** Until the first word a turn may start over, on another account or from the history. */
  get wroteText(): boolean {
    return this.parts.some((part) => part.type === 'text');
  }
  finish(message: MessageView): void {
    if (this.finished) return;
    this.finished = true;
    this.push('done', { message });
    this.listeners.clear();
  }
  /** Replays everything after `after`, then follows. The caller sees `done` last. */
  follow(after: number, listener: Listener): () => void {
    for (const event of this.events) if (event.id > after) listener(event);
    if (this.finished) return () => {};
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }
  private push(event: LiveEvent['event'], data: unknown): void {
    const entry = { id: this.before + this.events.length + 1, event, data: structuredClone(data) };
    this.events.push(entry);
    for (const listener of [...this.listeners]) listener(entry);
  }
}

/** What makes two parts the same one; a document changed twice in one answer stays one card. */
function idOf(part: Part): string | undefined {
  if (part.type === 'action') return part.action.id;
  if (part.type === 'file') return part.file.id;
  if (part.type === 'document') return part.document.id;
  return 'id' in part ? part.id : undefined;
}

/** A finished answer stays readable for late subscribers, then only the stored message remains. */
const KEEP_MS = 60_000;

export class LiveRuns {
  private readonly runs = new Map<string, LiveRun>();
  get(id: string): LiveRun | undefined {
    return this.runs.get(id);
  }
  open(id: string, before = 0): LiveRun {
    let run = this.runs.get(id);
    if (!run) this.runs.set(id, (run = new LiveRun()));
    // The page may have been here first.
    if (before) run.startAfter(before);
    return run;
  }
  retire(id: string): void {
    setTimeout(() => this.runs.delete(id), KEEP_MS).unref();
  }
}
