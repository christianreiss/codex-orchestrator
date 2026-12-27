import { untrack } from "svelte";
import { UrlFilters } from "#lib/utils/url-filters.svelte.ts";
import type { FilterValues } from "#lib/utils/url-filters.ts";

/**
 * The filters of a list the server pages, kept in the URL (`UrlFilters`). Any filter that changes starts
 * again at the first page; `query` is what to ask the server: only what is set, so a list nobody narrowed
 * is one query wherever it is read, and at once, except typed text, which waits for a pause. The search is
 * `q` in the address like in every other list; a page whose released links say `search` lists that key too.
 * Construct during component init.
 */
export class PagedFilters<T extends FilterValues & { q: string; cursor: string }> {
  readonly #url: UrlFilters<T>;
  query: Partial<T> = $state.raw({});

  constructor(defaults: T, pauseMs = 250) {
    this.#url = new UrlFilters(defaults);
    if (this.#url.values.search) Object.assign(this.#url.values, { q: this.#url.values.q || this.#url.values.search, search: "" });
    const criteria = () => JSON.stringify({ ...this.#url.values, cursor: "" });
    let seen = untrack(criteria);
    const asked = () => Object.fromEntries(Object.entries(this.#url.values).filter(([, value]) => value.trim())) as Partial<T>;
    this.query = untrack(asked);
    $effect(() => {
      const now = criteria();
      if (now !== seen) {
        seen = now;
        this.#url.values.cursor = "";
      }
    });
    $effect(() => {
      const next = asked();
      if (untrack(() => next.q === this.query.q)) {
        this.query = next;
        return;
      }
      const timer = setTimeout(() => (this.query = next), pauseMs);
      return () => clearTimeout(timer);
    });
  }

  get values(): T {
    return this.#url.values;
  }
  /** A search or filter narrows the list; the page number alone does not. */
  get active(): boolean {
    return Object.entries(this.#url.values).some(([key, value]) => key !== "cursor" && value.trim() !== "");
  }
  /** What is left while something narrows the list. The server pages, so a full first page reads "50+ found". */
  found(page: { items: readonly unknown[]; next_cursor?: string | number | null } | undefined): string | undefined {
    return page && this.active && !this.#url.values.cursor ? `${page.items.length}${page.next_cursor == null ? "" : "+"} found` : undefined;
  }
  /** How many of the named filters are set, for the Filter button. */
  set(...keys: (keyof T)[]): number {
    return keys.filter((key) => this.#url.values[key]).length;
  }
  clear(...keys: (keyof T)[]): void {
    if (keys.length) for (const key of keys) this.#url.values[key] = "" as T[keyof T];
    else this.#url.clear();
  }
}
