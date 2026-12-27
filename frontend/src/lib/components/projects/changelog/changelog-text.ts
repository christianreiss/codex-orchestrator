/** How much of a changelog entry the timeline shows. No Svelte, so it is unit-testable. */

/** A short text whole; of a long one its first words of prose, never half a code block. `more` says that something is left out. */
export function opening(body: string, max = 320): { text: string; more: boolean } {
  const text = body.trim();
  const blocks = text.split(/\n\s*\n/);
  if (text.length <= max && blocks.length <= 4 && !text.includes("```")) return { text, more: false };
  const prose = blocks.find((block) => !/^\s*(#|```|\||>|---)/.test(block)) ?? "";
  const cut = prose.length <= max ? prose : `${prose.slice(0, max).replace(/\s+\S*$/, "")}…`;
  return { text: cut, more: true };
}

/** "Fix", "Ops": the kind as a quiet word. */
export const kindWord = (kind: string): string => (kind === "ops" ? "Operations" : kind.charAt(0).toUpperCase() + kind.slice(1));
