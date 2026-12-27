/**
 * The events a room shows: the newest page, which is read again with every change, and the older pages somebody
 * opened. Each new message pushes the oldest one out of the newest page, so once older pages are open every
 * reading is kept; otherwise that one would be in neither.
 */
import { untrack } from "svelte";
import type { RoomEvent, RoomHistory } from "#lib/api/roomChats.ts";

/** What is kept, and where the next older page begins; null at the beginning of the room. */
export type OpenedPages = { events: RoomEvent[]; before: string | null };

/** Every event once, the later reading of it wins, oldest first. */
export function mergeEvents(...readings: (readonly RoomEvent[])[]): RoomEvent[] {
  return [...new Map(readings.flat().map((event) => [event.id, event])).values()]
    .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
}

/** The newest page was read again. Null when it no longer touches what is kept: with a hole between them it starts over. */
export function reread(kept: OpenedPages, newest: RoomHistory): OpenedPages | null {
  const known = new Set(kept.events.map((event) => event.id));
  if (newest.next_before && !newest.events.some((event) => known.has(event.id))) return null;
  return { ...kept, events: mergeEvents(kept.events, newest.events) };
}

export class RoomEvents {
  readonly #newest: () => RoomHistory | undefined;
  #opened = $state.raw<OpenedPages | null>(null);
  readonly all = $derived.by(() => mergeEvents(this.#opened?.events ?? [], this.#newest()?.events ?? []));
  /** Where the next older page begins; null when there is none. */
  readonly before = $derived.by(() => (this.#opened ?? { before: this.#newest()?.next_before ?? null }).before);

  constructor(newest: () => RoomHistory | undefined) {
    this.#newest = newest;
    $effect(() => {
      const page = newest();
      if (page) untrack(() => { if (this.#opened) this.#opened = reread(this.#opened, page); });
    });
  }

  /** The next older page is here. */
  add(page: RoomHistory) { this.#opened = { events: mergeEvents(page.events, this.all), before: page.next_before }; }
}
