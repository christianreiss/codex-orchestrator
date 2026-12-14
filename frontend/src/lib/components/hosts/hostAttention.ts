/**
 * "Needs attention" for one host, derived client-side from fields that are
 * already in the host payload. The list and the detail answer both carry
 * `engine_readiness`, so version problems read the same on both pages.
 *
 * Only what needs an operator counts as a `warning`: a pending access approval,
 * a host that is offline, and an open temporary-access window. Missing, stale or
 * partial credentials and old versions repair themselves: cxx fetches and seeds
 * auth on the host's next run, so they are `info` (detail page only), render
 * neutral and never raise the count.
 */
import {
  hostLastSeen,
  hostStatusKind,
  hostCxxWrapperState,
  hostEngines,
  hostHasRequiredAuth,
  isInsecureWindowActive,
} from "#lib/api/hosts.ts";
import { engineLabel } from "#lib/constants/engines.ts";
import type { HostDetail, HostEngine, HostEngineReadinessReason, HostListItem } from "#lib/api/types.ts";
import { formatDateTime, relativeTime } from "#lib/utils/format.ts";

/** What the Fix button does. The component owning the page wires each kind. */
export type AttentionFixKind = "install" | "review-access" | "close-window" | "engines-page";

export interface AttentionItem {
  id: string;
  /** `warning` counts as "needs attention"; `info` is shown on the detail page only. */
  tone: "warning" | "info";
  text: string;
  /** One line on what Fix does. */
  hint?: string;
  fix?: AttentionFixKind;
}

export interface AttentionContext {
  /** An insecure-access request from this host is waiting for an answer. */
  pendingApproval?: boolean;
  /** Engines switched off fleet-wide. */
  disabledEngines?: readonly string[];
  /** Clock for the offline check; defaults to now. */
  now?: number;
}

const INSTALL_HINT = "Gets a fresh install command to run on the host.";

const READINESS_TEXT: Partial<Record<HostEngineReadinessReason, string>> = {
  cli_outdated: "is not at the target version",
  cli_unknown: "version or target is unknown",
};

export function hostAttention(host: HostListItem | HostDetail, ctx: AttentionContext = {}): AttentionItem[] {
  const items: AttentionItem[] = [];
  const assigned = hostEngines(host);
  const disabled = ctx.disabledEngines ?? [];
  const active = assigned.filter((engine) => !disabled.includes(engine));

  if (ctx.pendingApproval) {
    items.push({
      id: "access-request",
      tone: "warning",
      text: "Waiting for your approval to connect",
      hint: "Opens the access requests so you can allow or deny it.",
      fix: "review-access",
    });
  }

  const kind = hostStatusKind(host, ctx.now);
  if (kind === "not-installed") {
    // Never contacted: the next step, not a failure. Offline is reserved for a host that has been seen.
    items.push({ id: "not-installed", tone: "info", text: "Run the install command on the machine", hint: INSTALL_HINT, fix: "install" });
  } else if (kind === "offline") {
    const seen = hostLastSeen(host);
    items.push({ id: "offline", tone: "warning", text: seen ? `Offline, last contact ${relativeTime(seen)}` : "Offline" });
  }

  // The install step above already covers a never-contacted host's missing credentials.
  if (kind !== "not-installed") {
    if (host.authed === false) {
      items.push({ id: "auth-none", tone: "info", text: "No credentials received yet", hint: INSTALL_HINT, fix: "install" });
    } else if (host.auth_outdated) {
      items.push({ id: "auth-stale", tone: "info", text: "Credentials are older than the fleet's", hint: INSTALL_HINT, fix: "install" });
    } else if (!hostHasRequiredAuth(host)) {
      items.push({ id: "auth-partial", tone: "info", text: "Some engines have no credentials yet", hint: INSTALL_HINT, fix: "install" });
    }
  }

  let wrapperOutdated = false;
  for (const engine of active) {
    // Readiness already weighs host pins, fleet locks and targets; a raw compare with the fleet's latest would not.
    const readiness = host.engine_readiness?.[engine as HostEngine];
    const label = engineLabel(engine);
    for (const reason of readiness?.reasons ?? []) {
      if (reason === "wrapper_outdated" || reason === "wrapper_unknown") wrapperOutdated = true;
      const text = READINESS_TEXT[reason];
      if (text) {
        items.push({ id: `${engine}-${reason}`, tone: "info", text: `${label} CLI ${text}`, hint: INSTALL_HINT, fix: "install" });
      }
    }
  }
  if (wrapperOutdated) {
    items.push({ id: "agent-outdated", tone: "info", text: "Host agent (cxx) is not at the target version", hint: INSTALL_HINT, fix: "install" });
  }

  const wrapper = hostCxxWrapperState(host);
  if (wrapper.drift) {
    items.push({ id: "agent-drift", tone: "info", text: `Host agent versions differ between engines: ${wrapper.display}`, hint: INSTALL_HINT, fix: "install" });
  }

  if (isInsecureWindowActive(host)) {
    items.push({
      id: "temp-access",
      tone: "warning",
      text: `Temporary access is open until ${formatDateTime(host.insecure_enabled_until ?? "")}`,
      hint: "Closes the window now.",
      fix: "close-window",
    });
  }
  for (const engine of assigned.filter((e) => disabled.includes(e))) {
    items.push({
      id: `${engine}-fleet-off`,
      tone: "info",
      text: `${engineLabel(engine)} is switched off fleet-wide, so this host does not run or sync it`,
      hint: "Opens Engines, where it can be switched back on.",
      fix: "engines-page",
    });
  }
  return items;
}

export function attentionCount(items: readonly AttentionItem[]): number {
  return items.filter((item) => item.tone === "warning").length;
}
