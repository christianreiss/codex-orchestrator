/** What the search lists for a query: the best group first, in it the best row first. */
import { groupOrder, type CommandGroup, type PaletteCommand } from "./commands";

/** How well a text answers a query, 0 to 1 (`computeCommandScore` of bits-ui). */
export type Score = (text: string, query: string) => number;
export type ListedGroup = [group: CommandGroup, commands: PaletteCommand[]];

/** Below this the query's letters only lie scattered in the text ("hsts" in Hosts): a guess, offered while nothing really matches. */
const GUESS = 0.2;
const LEAST = 0.02;
const GUESSES = 5;
/** What the fleet's lists found by a field the row does not show (an email, a project's text) counts at least this much. */
const FOUND = 0.3;

/** The row's name counts most, then its whole name, its other words and its line of text; a guess is made from the name only. */
function fit(command: PaletteCommand, query: string, score: Score): number {
  // A piece out of the middle of a word is a match too; the scorer takes it for scattered letters.
  const match = (text: string) => Math.max(score(text, query), text.toLowerCase().includes(query.toLowerCase()) ? 0.5 : 0);
  // Settings also goes by the words of its rows, so the row itself comes before it.
  const word = command.id === "nav:/settings" ? 0.75 : command.deep ? 0.8 : 0.85;
  const others: [text: string, weight: number][] = [[command.label, 0.9], [command.description ?? "", 0.6], ...(command.keywords ?? []).map((text): [string, number] => [text, word])];
  return Math.max(match(command.name ?? command.label), ...others.map(([text, weight]) => { const own = match(text); return own < GUESS ? 0 : own * weight; }));
}

/** The whole query in one text, or each of its words somewhere on the row ("claude permissions"). */
function rank(command: PaletteCommand, query: string, score: Score): number {
  const each = Math.min(...query.split(/\s+/).map((word) => fit(command, word, score)));
  return Math.max(fit(command, query, score), each < GUESS ? 0 : each * 0.9);
}

/**
 * `commands` are matched here, `found` come from the fleet's lists and match already.
 * Without a query the list stays short: what was used last, what to do, the pages.
 */
export function listCommands(commands: PaletteCommand[], found: PaletteCommand[], input: string, score: Score): ListedGroup[] {
  const query = input.trim();
  const question = found.filter((command) => command.group === "Chatty");
  let rows: { command: PaletteCommand; rank: number }[];
  if (query) {
    rows = [
      ...commands.map((command) => ({ command, rank: rank(command, query, score) })),
      ...found.filter((command) => !question.includes(command)).map((command) => ({ command, rank: Math.max(rank(command, query, score), FOUND) })),
    ].sort((a, b) => b.rank - a.rank);
    rows = (rows[0]?.rank ?? 0) < GUESS ? rows.filter((row) => row.rank >= LEAST).slice(0, GUESSES) : rows.filter((row) => row.rank >= GUESS);
    rows.push(...question.map((command) => ({ command, rank: 0 })));
  } else {
    rows = [...found.filter((command) => command.group === "Actions"), ...commands.filter((command) => !command.deep || command.group === "Recent")].map((command) => ({ command, rank: 0 }));
  }
  const groups = new Map<CommandGroup, typeof rows>();
  for (const row of rows) groups.set(row.command.group, [...(groups.get(row.command.group) ?? []), row]);
  return [...groups].sort(([a, [first]], [b, [second]]) => second!.rank - first!.rank || groupOrder(a) - groupOrder(b)).map(([group, list]) => [group, list.map((row) => row.command)]);
}
