/**
 * The reads the Overview renders, by query key prefix: what its Refresh refetches and what its
 * "Updated …" line is the age of (INT-6: stale is not current). Needs you, the notices and every
 * section are covered, so with live updates down one Refresh brings all of them current and the
 * line names the oldest of them (audit OVERVIEW-15).
 *
 * Pure and import-free so `node --test` can load it.
 */
export const OVERVIEW_READS: readonly (readonly string[])[] = [
  ["overview"], // fleet overview and its access requests (["overview", "insecure-approvals"])
  ["accounts"], // accounts and quota pace
  ["runner", "state"],
  ["settings", "engine-active"],
  ["hosts", "list"],
  ["agent-sessions", "list"],
  ["quota-stops"],
  // The other signals of Needs you: refused app keys (a list per API), fresh-start approvals, stuck wake-ups and project questions.
  ["keys", "openai", "list"],
  ["keys", "claude", "list"],
  ["keys", "grok", "list"],
  ["keys", "kimi", "list"],
  ["agent-messaging", "state"],
  ["schedules", "needs-operator"],
  ["board-inbox", "inbox"],
  ["setup", "status"], // the capacity and onboarding notices
];

export function isOverviewRead(queryKey: readonly unknown[]): boolean {
  return OVERVIEW_READS.some((prefix) => prefix.every((part, index) => queryKey[index] === part));
}

/** The oldest data among the reads shown (0 while none has data); a read without data says so itself. */
export function oldestRead(queries: readonly { queryKey: readonly unknown[]; state: { dataUpdatedAt: number } }[]): number {
  const times = queries.filter((query) => isOverviewRead(query.queryKey) && query.state.dataUpdatedAt > 0).map((query) => query.state.dataUpdatedAt);
  return times.length ? Math.min(...times) : 0;
}
