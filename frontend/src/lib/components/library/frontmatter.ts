/** The head of a Markdown file: the `key: value` block between two `---` lines. */

const HEAD = /^---\r?\n(?:([\s\S]*?)\r?\n)??---[ \t]*(?:\r?\n|$)/;

/** The lines of the head, without its fences; empty when the text has none. */
export const headOf = (text: string): string => HEAD.exec(text)?.[1]?.trim() ?? "";

/** Nothing is written yet: there is no text, or only a head. */
export const isBlank = (text: string): boolean => !text.replace(HEAD, "").trim();

/** The head Claude Code reads for these values; what is not set is left out. */
export function writeHead(values: Record<string, string | readonly string[] | undefined>): string {
  return Object.entries(values)
    .map(([key, value]) => [key, typeof value === "string" ? value : (value ?? []).filter(Boolean).join(", ")] as const)
    .filter(([, value]) => value)
    .map(([key, value]) => `${key}: ${value}`)
    .join("\n");
}

/** Agents may take up a skill on their own, unless its head says it must be asked for. */
export const startsOnItsOwn = (manifest: string): boolean => !/^disable-model-invocation:\s*["']?true["']?\s*$/im.test(headOf(manifest));

/** "Read, Bash(git diff, git log)" as its entries: a comma inside brackets belongs to the entry. */
export const splitTools = (text: string): string[] => text.split(/,(?![^(]*\))/).map((entry) => entry.trim()).filter(Boolean);
