/** What the board settings say in words, and how a lane's key follows from its title. No Svelte, so it is unit-testable. */
import type { BoardColumn } from "#lib/api/board.ts";

export const LANE_KINDS: Array<{ value: string; label: string }> = [
  { value: "intake", label: "Intake" },
  { value: "work", label: "Work" },
  { value: "blocked", label: "Blocked" },
  { value: "terminal", label: "Done" },
];
/** The fleet-fixed role vocabulary (project-board-roles.ts). */
export const LANE_ROLES: readonly string[] = ["plan", "code", "review", "verify", "ops"];

export function minutesWord(seconds: number): string {
  const minutes = Math.round(seconds / 60);
  if (minutes && minutes % 1440 === 0) return minutes === 1440 ? "1 day" : `${minutes / 1440} days`;
  if (minutes && minutes % 60 === 0) return minutes === 60 ? "1 hour" : `${minutes / 60} hours`;
  return minutes === 1 ? "1 minute" : `${minutes} minutes`;
}

/**
 * One line of facts under a lane's name, e.g. "Work, at most 3, then Review · 2 cards". A lane named like its kind does not say it twice,
 * and the key agents name it by stands there only when the title no longer gives it away.
 */
export function laneFacts(column: Pick<BoardColumn, "key" | "title" | "kind" | "wip_limit" | "next" | "count">, columns: readonly Pick<BoardColumn, "key" | "title">[]): string {
  const kind = LANE_KINDS.find((entry) => entry.value === column.kind)?.label ?? column.kind;
  const next = column.next && (columns.find((entry) => entry.key === column.next)?.title ?? column.next);
  const rule = [kind.toLowerCase() === column.title.trim().toLowerCase() ? null : kind, column.wip_limit && `at most ${column.wip_limit}`, next && `then ${next}`].filter(Boolean).join(", ");
  return [rule && rule[0]!.toUpperCase() + rule.slice(1), column.count === 1 ? "1 card" : `${column.count} cards`, column.key !== laneKey(column.title) && `key ${column.key}`].filter(Boolean).join(" · ");
}

/** What is typed about one lane, and the stored values it started from, as JSON. */
export interface LaneEdit {
  draft: { title: string; wip: string; kind: BoardColumn["kind"]; next: string; roles: string[]; meaning: string; key: string };
  start: string;
}
/** Whether something is typed that nobody saved. */
export const laneEdited = (edit: LaneEdit | undefined): boolean => edit !== undefined && JSON.stringify(edit.draft) !== edit.start;

/** Lower-case letters, digits and underscores, starting with a letter: the server's rule for a lane key. */
export const laneKey = (title: string): string =>
  title.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^[^a-z]+|_+$/g, "").slice(0, 64);
