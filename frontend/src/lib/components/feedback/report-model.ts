/** Wording and presentation shared by the global Reports inbox and a project's Reports tab. */
import type { BadgeVariant } from "#lib/components/ui/badge/index.ts";
import type { FeedbackItem } from "#lib/api/feedback.ts";

/** One row of an inbox, whatever kind of report it is. */
export type ReportRow = {
  id: string;
  title: string;
  badges: Array<{ label: string; variant?: BadgeVariant }>;
  /** Static secondary text, e.g. the component. Never markup. */
  meta?: string;
  /** Creation time; the inbox renders it as relative time with the exact timestamp on hover. */
  created?: string | null;
  /** A second muted line, e.g. who holds the claim. */
  note?: string;
};

export const humanize = (value: string): string => value.replaceAll("_", " ");
/** Sentence-case label for a menu option: "in_progress" becomes "In progress". */
export const sentence = (value: string): string => humanize(value).replace(/^./, (c) => c.toUpperCase());

export function actorLabel(actor: Record<string, unknown> | null): string {
  if (!actor) return "Unassigned";
  if (actor.kind === "system") return "System";
  if (actor.admin_user_id != null) return `Admin ${actor.admin_user_id}`;
  return `${actor.engine ?? "Agent"} · Host ${actor.host_id ?? "?"}${actor.agent_uuid ? ` · ${actor.agent_uuid}` : ""}`;
}

/** One inbox row for an orchestrator report (age counts from creation, not the last update). */
export function feedbackRow(r: FeedbackItem): ReportRow {
  return {
    id: r.id,
    title: r.title,
    badges: [
      // Priority only when it asks for attention; version, review and delivery are
      // machine states that settle on the next check. Only a publication that needs
      // the operator (reconcile it or check it again) is worth a chip.
      ...(r.priority === "critical" || r.priority === "high" ? [{ label: r.priority, variant: r.priority === "critical" ? ("destructive" as const) : ("warning" as const) }] : []),
      { label: r.type },
      ...(r.pipeline?.delivery_state === "uncertain" ? [{ label: "Needs reconcile", variant: "warning" as const }] : []),
      ...(r.pipeline?.delivery_state === "failed" ? [{ label: "Check failed", variant: "warning" as const }] : []),
      { label: humanize(r.status), variant: r.status === "resolved" ? "success" : "secondary" },
    ],
    meta: r.component,
    created: r.created_at,
    note: r.claim_owner ? actorLabel(r.claim_owner) : undefined,
  };
}
