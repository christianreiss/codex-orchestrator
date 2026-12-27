/** The cards of a project by id, so a record that stores only the id can name its card: one page each of the active and the archived ones. */
import { createQuery } from "@tanstack/svelte-query";
import { boardKeys, searchBoardCards, type CardSummary } from "#lib/api/board.ts";

const RECENT = { limit: 100, sort: "updated" };

export class CardNames {
  readonly #active;
  readonly #archived;

  /** Construct during component init; an empty slug asks nothing. */
  constructor(slug: () => string) {
    this.#active = createQuery(() => ({ queryKey: boardKeys.cards(slug(), RECENT), queryFn: () => searchBoardCards(slug(), RECENT), enabled: slug() !== "" }));
    this.#archived = createQuery(() => ({ queryKey: boardKeys.cards(slug(), { ...RECENT, archived: true }), queryFn: () => searchBoardCards(slug(), { ...RECENT, archived: true }), enabled: slug() !== "" }));
  }

  get active(): CardSummary[] {
    return this.#active.data?.cards ?? [];
  }

  /** "#31 Rotate the keys", or undefined for a card on neither page. */
  name(id: string): string | undefined {
    const card = this.active.find((entry) => entry.id === id) ?? this.#archived.data?.cards.find((entry) => entry.id === id);
    return card && `#${card.number} ${card.title}`;
  }

  /** Only two complete reads prove that a card is gone; otherwise a further page may hold it. */
  gone(id: string): boolean {
    return !!this.#active.data && !!this.#archived.data && !this.#active.data.next_cursor && !this.#archived.data.next_cursor && this.name(id) === undefined;
  }
}
