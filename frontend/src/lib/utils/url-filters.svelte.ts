/**
 * Reactive list filters kept in the URL. Construct during component init.
 *
 *   const filterState = new UrlFilters({ q: "", status: "" });  // not `filters`: Toolbar has a snippet of that name
 *   <Toolbar bind:search={filterState.values.q} filtersActive={filterState.active} onClearFilters={() => filterState.clear()} />
 *
 * Typing updates `values` and the address bar at once; routing uses a short debounce
 * (replaceState, focus and scroll kept). Back/forward or a link that changes
 * the parameters flows back into `values`.
 */
import { untrack } from "svelte";
import { beforeNavigate, goto } from "$app/navigation";
import { page } from "$app/state";
import { writeAddress } from "./discard.svelte.ts";
import { filtersActive, filtersKey, readFilters, writeFilters, type FilterValues } from "./url-filters";

/**
 * The address as the bar shows it. `page.url` is what the router committed last: it is older while a filter is
 * typed, and after Back to an entry whose last change was not committed yet (a link was clicked while it was,
 * and then the router asks no `beforeNavigate`). Whoever changes one parameter of the address starts from this.
 */
export const shownUrl = () => untrack(() => new URL((page.shallow?.url.pathname === page.url.pathname ? page.shallow : page).url.href));
const address = () => shownUrl().searchParams;

export class UrlFilters<T extends FilterValues> {
  values: T = $state({} as T);
  readonly #defaults: T;
  /** The values last written to or adopted from the URL. */
  #synced: string;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #needsCommit = false;

  constructor(defaults: T, debounceMs = 200) {
    this.#defaults = defaults;
    this.values = readFilters(address(), defaults);
    this.#synced = filtersKey(this.values, defaults);

    beforeNavigate((navigation) => {
      if (navigation.shallow && navigation.type === "goto") return;
      if (navigation.type === "popstate" || navigation.willUnload || !navigation.to) return;
      const current = shownUrl();
      // A link to another view of this page (NAV-4) is a page change too: the pending write would overtake it.
      if (navigation.to.url.pathname === current.pathname && navigation.type !== "link") return;
      const next = writeFilters(current, this.values, defaults);
      if (next.search === current.search && !this.#needsCommit) return;
      // A shallow replaceState changes the address bar but keeps SvelteKit's
      // old restoration URL. Finish a real replace navigation before pushing
      // the detail page, so Back restores the latest filters too.
      navigation.cancel();
      clearTimeout(this.#timer);
      const destination = navigation.to.url;
      void writeAddress(next)
        .then(() => { this.#needsCommit = false; return goto(destination); });
    });

    // Compare what the URL means, not how it is spelled: `?open=a,b` and `?open=a%2Cb` are the
    // same filters. Rewriting a merely re-encoded URL on the first mount ran replaceState before
    // SvelteKit's root existed and left the page dead ("reading '$set'").
    const differs = (url: URL, key: string) => filtersKey(readFilters(url.searchParams, defaults), defaults) !== key;

    $effect(() => {
      const snapshot = { ...this.values };
      const key = filtersKey(snapshot, defaults);
      untrack(() => {
        const current = shownUrl();
        const next = writeFilters(current, snapshot, defaults);
        if (differs(current, key)) {
          // Reload and copying the address must see edits before the debounce.
          // This shallow update still needs a real router commit for Back.
          this.#needsCommit = true;
          this.#synced = key;
          void goto(next, { shallow: true, replace: true, state: page.state });
        }
      });
      this.#timer = setTimeout(() => {
        const current = shownUrl();
        this.#synced = filtersKey(snapshot, defaults);
        const next = writeFilters(current, snapshot, defaults);
        if (differs(current, key) || this.#needsCommit) {
          void writeAddress(next).then(() => {
            if (filtersKey(this.values, defaults) === key) this.#needsCommit = false;
          });
        }
      }, debounceMs);
      return () => clearTimeout(this.#timer);
    });

    $effect(() => {
      void page.url;
      const fromUrl = readFilters(address(), defaults);
      untrack(() => {
        const key = filtersKey(fromUrl, defaults);
        if (key === this.#synced) return;
        this.#synced = key;
        Object.assign(this.values, fromUrl);
      });
    });
  }

  get active(): boolean {
    return filtersActive(this.values, this.#defaults);
  }

  clear(): void {
    Object.assign(this.values, this.#defaults);
  }
}
