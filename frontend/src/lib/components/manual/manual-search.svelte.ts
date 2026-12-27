/** What a few words find in the manual: names and summaries at once, the articles' own text a moment later. */
import { createQuery, keepPreviousData } from "@tanstack/svelte-query";
import { manualQueries } from "#lib/api/manual.ts";
import type { ManualArticleSummary } from "#lib/api/types.ts";
import { filterArticles, plainSnippet } from "./filter";

export type ManualHit = { slug: string; title: string; line: string };

export function createManualSearch(words: () => string, articles: () => ManualArticleSummary[]) {
  /** What the server was asked last; it follows the typing after a pause. */
  let asked = $state("");
  $effect(() => {
    const next = words().trim();
    const timer = setTimeout(() => (asked = next), next ? 200 : 0);
    return () => clearTimeout(timer);
  });
  const texts = createQuery(() => ({ ...manualQueries.search(asked), enabled: asked.length > 1, placeholderData: keepPreviousData }));

  const active = $derived(words().trim() !== "");
  const named = $derived<ManualHit[]>(active ? filterArticles(articles(), words()).map(({ slug, title, summary }) => ({ slug, title, line: summary })) : []);
  const mentioned = $derived.by<ManualHit[]>(() => {
    if (!active || asked.length < 2) return [];
    const known = new Set(named.map((hit) => hit.slug));
    return (texts.data?.hits ?? []).filter((hit) => !known.has(hit.slug)).map(({ slug, title, snippet }) => ({ slug, title, line: plainSnippet(snippet) }));
  });

  return {
    get active() { return active; },
    get named() { return named; },
    get mentioned() { return mentioned; },
    /** The texts are still being searched, so "nothing found" is not known yet. */
    get pending() { return active && (words().trim() !== asked || texts.isFetching); },
    get failed() { return active && texts.isError; },
    get first() { return named[0] ?? mentioned[0]; },
    retry: () => void texts.refetch(),
  };
}
export type ManualSearch = ReturnType<typeof createManualSearch>;
