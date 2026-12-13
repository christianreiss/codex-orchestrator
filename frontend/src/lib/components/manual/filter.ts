/**
 * Article list filter. Splits the query on whitespace and keeps the articles
 * whose title, summary, section or tags contain every token (case-insensitive).
 */

import type { ManualArticleSummary } from "#lib/api/types.ts";

export function filterArticles(
  articles: ManualArticleSummary[],
  query: string,
): ManualArticleSummary[] {
  const q = query.trim().toLowerCase();
  if (!q) return articles;

  const tokens = q.split(/\s+/).filter(Boolean);

  return articles.filter((article) => {
    const hay = [
      article.title,
      article.summary,
      article.section,
      ...(article.tags ?? []),
    ]
      .join("   ")
      .toLowerCase();
    return tokens.every((t) => hay.includes(t));
  });
}
