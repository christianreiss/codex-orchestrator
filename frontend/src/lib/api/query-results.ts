/**
 * Keeps what a page reads from a query up to date, also in a field it reads for the first time after the answer came.
 *
 * svelte-query 6.4 hands a component a copy of the result and renews it only when a field the component has already
 * read changes. `{#if a.isLoading || b.isLoading}` reads `b.isLoading` only once `a` is done: if `b` was faster, its
 * copy still said "loading" and the page waited for ever.
 *
 * Reading from the observer's current result is always right. A field that was read cannot differ between the two,
 * because its change renews the copy at once, and any other field gets the value it has now.
 */
import { QueryObserver, type QueryObserverResult } from "@tanstack/svelte-query";

QueryObserver.prototype.trackResult = function (this: QueryObserver, result, onPropTracked) {
  return new Proxy(result, {
    get: (_, key) => {
      const field = key as keyof QueryObserverResult;
      this.trackProp(field);
      onPropTracked?.(field);
      return Reflect.get(this.getCurrentResult(), field);
    },
  });
};
