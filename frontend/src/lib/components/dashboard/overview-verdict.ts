/**
 * The Overview's verdict sentence, built from the signals the page already reads, in the shared
 * order: what needs you (the Needs you list, so the counts are the same), then quota (an engine
 * whose pace runs too hot or whose pool has no room left), then activity (hosts online, agents
 * working). "3 things need you · Claude pace too hot · 5 of 8 hosts online · 1 agent working".
 *
 * The lead counts what the operator has to do (operator rule C1): the Needs you rows, and once per
 * engine a Too hot pace (D-17: it carries an action), as the Android app does (C-16). An engine whose
 * accounts already fill a counted sign-in row is not counted again; Tight is never counted.
 *
 * Pure; `node --test` loads it with the console's extension-less import hook.
 */
import { attentionLead, plural, type Readout, type Verdict, type VerdictPart } from "../../verdict/verdict";
import type { NeedsYouState } from "./needs-you";
import { quotaParts, type QuotaFact } from "../../verdict/quota";

export type { QuotaFact };

export interface OverviewVerdictInput {
  needs: Pick<NeedsYouState, "rows" | "failed" | "denied" | "pending">;
  hosts: Readout<{ total: number; online: number }>;
  agents: Readout<{ live: number; working: number }>;
  quota: Readout<QuotaFact[]>;
}

export function overviewVerdict(input: OverviewVerdictInput): Verdict {
  const { needs } = input;
  const hot = input.quota.status === "ok" ? input.quota.value.filter((fact) => fact.verdict === "hot" && !fact.signIn).length : 0;
  const lead = attentionLead({
    waiting: needs.rows.reduce((sum, row) => sum + row.count, 0) + hot,
    danger: needs.rows.some((row) => row.tone === "danger"),
    failed: needs.failed.map((entry) => entry.label),
    denied: needs.denied.map((entry) => entry.label),
    pending: needs.pending,
  });

  const parts: VerdictPart[] = [];
  // Quota: only what changes a decision. A pool with no room outranks a hot pace for the same engine.
  if (input.quota.status === "ok") {
    parts.push(...quotaParts(input.quota.value.map((fact) => ({ href: "/accounts", ...fact }))));
  } else if (input.quota.status === "error") {
    parts.push({ text: "quota unavailable", tone: "muted" });
  }
  // Activity.
  if (input.hosts.status === "ok") {
    const { total, online } = input.hosts.value;
    parts.push(total === 0
      ? { text: "no hosts yet", tone: "muted", href: "/hosts" }
      : { text: `${online} of ${plural(total, "host", "hosts")} online`, tone: "muted", href: "/hosts" });
  } else if (input.hosts.status === "error") {
    parts.push({ text: "hosts unavailable", tone: "muted", href: "/hosts" });
  }
  if (input.agents.status === "ok" && input.agents.value.live > 0) {
    parts.push({ text: `${plural(input.agents.value.working, "agent", "agents")} working`, tone: "muted", href: "/agents" });
  } else if (input.agents.status === "error") {
    parts.push({ text: "agents unavailable", tone: "muted", href: "/agents" });
  }
  return { lead, parts };
}
