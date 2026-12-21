/**
 * "Needs attention" for one host: calls to action only, each with its button.
 * There are exactly two: an access request waiting for an answer, and a host
 * that never reached the server (API `installed: false`), whose next step is to
 * run the install command. A host that ran once but has no contact time left is
 * installed and merely offline.
 *
 * Everything that repairs itself on the host's next run or update is not here:
 * offline and open access show in the Status column,
 * missing, stale or partial credentials, old versions and fleet-disabled
 * engines are plain information on the detail page (`hostEngineInfo.ts`).
 * None of them is a warning, and none raises the count.
 */
import { hostStatusKind } from "#lib/api/hosts.ts";
import type { HostDetail, HostListItem } from "#lib/api/types.ts";

/** What the button does. The component owning the page wires each kind. */
export type AttentionFixKind = "install" | "review-access";

export interface AttentionItem {
  id: "access-request" | "not-installed";
  text: string;
  /** The button's label. */
  action: string;
  /** One line on what the button does. */
  hint: string;
  fix: AttentionFixKind;
}

export interface AttentionContext {
  /** An insecure-access request from this host is waiting for an answer. */
  pendingApproval?: boolean;
  /** Clock for the never-contacted check; defaults to now. */
  now?: number;
}

export function hostAttention(host: HostListItem | HostDetail, ctx: AttentionContext = {}): AttentionItem[] {
  const items: AttentionItem[] = [];
  if (ctx.pendingApproval) {
    items.push({
      id: "access-request",
      text: "Waiting for your approval to connect",
      action: "Review request",
      hint: "Opens the access requests so you can allow or deny it.",
      fix: "review-access",
    });
  }
  if (hostStatusKind(host, ctx.now) === "not-installed") {
    items.push({
      id: "not-installed",
      text: "Run the install command on the machine",
      action: "Show install command",
      hint: "Gets a fresh install command to run on the host.",
      fix: "install",
    });
  }
  return items;
}

/** Hosts needing an operator: every item is a call to action, so the count is the length. */
export function attentionCount(items: readonly AttentionItem[]): number {
  return items.length;
}
