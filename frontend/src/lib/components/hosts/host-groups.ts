/**
 * The Hosts list's attention groups (Direction B): Needs you, Offline, Not installed yet, Online,
 * like the Android Hosts screen. A host lands in exactly one group, by its attention items:
 *
 * - Needs you: something waits on the operator other than the host being offline (an access
 *   request, which leads, or open access). An offline host with a waiting request is here too.
 * - Offline: seen before and offline now.
 * - Not installed yet: never contacted; the next step, not a failure (FR-06).
 * - Online: the rest.
 *
 * The groups do not redefine "needs attention" (`attentionCount`, which Overview and the status
 * filter count): Offline hosts still count there. Pure and import-free at runtime.
 */
import type { AttentionItem } from "./hostAttention";

export type HostGroupId = "needs-you" | "offline" | "not-installed" | "online";

export const HOST_GROUPS: ReadonlyArray<{ id: HostGroupId; label: string }> = [
  { id: "needs-you", label: "Needs you" },
  { id: "offline", label: "Offline" },
  { id: "not-installed", label: "Not installed yet" },
  { id: "online", label: "Online" },
];

export function hostGroup(items: readonly AttentionItem[]): HostGroupId {
  if (items.some((item) => item.tone === "warning" && item.id !== "offline")) return "needs-you";
  if (items.some((item) => item.id === "offline")) return "offline";
  if (items.some((item) => item.id === "not-installed")) return "not-installed";
  return "online";
}

/** Inside Needs you a waiting access request comes first: it expires. */
export function groupRank(items: readonly AttentionItem[]): number {
  return items.some((item) => item.id === "access-request") ? 0 : 1;
}

/** Group order, then the request first, then the name. */
export function compareGrouped<T extends { items: readonly AttentionItem[]; name: string }>(a: T, b: T): number {
  const order = (row: T) => HOST_GROUPS.findIndex((group) => group.id === hostGroup(row.items));
  return order(a) - order(b) || groupRank(a.items) - groupRank(b.items) || a.name.localeCompare(b.name);
}
