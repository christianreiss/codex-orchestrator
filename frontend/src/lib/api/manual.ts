/**
 * API client for the admin online manual.
 *
 *   GET /admin/manual/manifest       → ManualManifest
 *   GET /admin/manual/article/{slug} → {slug, meta, body}
 *   GET /admin/manual/search?q=…     → {query, hits}: articles whose text contains the words, best first
 *
 * All three go through the standard `{status: "ok", data: {...}}` envelope,
 * which `apiFetch` unwraps into the payload above.
 */

import { apiFetch } from "./client";
import type { ManualManifest } from "./types";

export const manualEndpoints = {
  manifest: "/admin/manual/manifest",
  article: (slug: string) => `/admin/manual/article/${encodeURIComponent(slug)}`,
  search: (words: string) => `/admin/manual/search?q=${encodeURIComponent(words)}`,
} as const;

export interface ManualArticleResponse {
  slug: string;
  meta: Record<string, string>;
  body: string;
}

/** Fetch the manifest (article list, titles, sections, tags). */
export function fetchManifest(): Promise<ManualManifest> {
  return apiFetch<ManualManifest>(manualEndpoints.manifest);
}

/** Fetch the rendered article body and meta for a slug. */
export function fetchArticle(slug: string): Promise<ManualArticleResponse> {
  return apiFetch<ManualArticleResponse>(manualEndpoints.article(slug));
}

export interface ManualSearchHit {
  slug: string;
  title: string;
  /** Raw Markdown around the first match. */
  snippet: string;
}

/** Articles whose text contains these words. */
export function searchArticles(words: string): Promise<{ hits?: ManualSearchHit[] }> {
  return apiFetch(manualEndpoints.search(words));
}

const MINUTES = 5 * 60_000;
/** Shared query options: the manual changes with a deploy, not while it is read. */
export const manualQueries = {
  manifest: () => ({ queryKey: ["manual", "manifest"], queryFn: fetchManifest, staleTime: MINUTES }),
  article: (slug: string) => ({ queryKey: ["manual", "article", slug], queryFn: () => fetchArticle(slug), staleTime: MINUTES }),
  search: (words: string) => ({ queryKey: ["manual", "search", words], queryFn: () => searchArticles(words), staleTime: MINUTES }),
};
