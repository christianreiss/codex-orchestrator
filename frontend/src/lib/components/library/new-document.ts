/** The name of a new Library document: what it may look like, and that nobody has it yet. */
type Kind = { singular: string; /** "slug", or "name" where the document has no other. */ word: string };

export const takenSlug = ({ singular, word }: Kind): string => `A ${singular} with this ${word} exists already.`;

/** Why a new document cannot have this name. A deleted one keeps its own: Restore brings it back. */
export function slugProblem(slug: string, kind: Kind, stored: ReadonlyArray<{ slug: string; deletedAt: string | null }>): string | undefined {
  if (!slug) return `Give it a ${kind.word}.`;
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(slug)) return "Use letters, numbers, hyphens, periods or underscores.";
  const holder = stored.find((row) => row.slug.toLowerCase() === slug.toLowerCase());
  if (!holder) return undefined;
  return holder.deletedAt ? `A deleted ${kind.singular} has this ${kind.word}. Restore it instead.` : takenSlug(kind);
}
