/** Finding an article: by its name and summary here, by its text on the server (`manual-search.svelte.ts`). */

import type { ManualArticleSummary } from "#lib/api/types.ts";

/** The articles whose title, summary, section or tags contain every word, whatever its case. */
export function filterArticles(articles: ManualArticleSummary[], query: string): ManualArticleSummary[] {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!tokens.length) return articles;
  return articles.filter((article) => {
    const hay = [article.title, article.summary, article.section, ...(article.tags ?? [])].join("   ").toLowerCase();
    return tokens.every((token) => hay.includes(token));
  });
}

export type ArticleGroup = { label: string; articles: ManualArticleSummary[] };

/** The articles by section, in the manual's order; those for a first visit come first, as a group of their own. */
export function groupArticles(articles: ManualArticleSummary[]): ArticleGroup[] {
  const groups = new Map<string, ManualArticleSummary[]>();
  const starters = articles.filter((article) => article.tags?.includes("getting-started"));
  if (starters.length) groups.set("Start here", starters);
  for (const article of articles) {
    if (starters.includes(article)) continue;
    const label = article.section || "Other";
    groups.set(label, [...(groups.get(label) ?? []), article]);
  }
  return [...groups].map(([label, entries]) => ({ label, articles: entries }));
}

/** A search hit's surroundings without the Markdown signs. */
export function plainSnippet(snippet: string): string {
  return snippet
    .replace(/!?\[([^\]]*)\]\([^)]*\)?/g, "$1")
    .replace(/\*\*|__|`+|^\s*#+\s|\s#+\s|\|/g, " ")
    .replace(/\s+([.,;:!?)])/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

/** The text cut where a searched word stands, so it can be marked. */
export function markWords(text: string, query: string): Array<{ text: string; hit: boolean }> {
  const words = query.trim().split(/\s+/).filter(Boolean).map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  if (!words.length) return [{ text, hit: false }];
  return text.split(new RegExp(`(${words.join("|")})`, "gi")).map((part, index) => ({ text: part, hit: index % 2 === 1 })).filter((part) => part.text);
}
