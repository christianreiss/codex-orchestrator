/** Wording and presentation shared by the Feedback page and a project's Reports tab. */
import type { FeedbackEvent, FeedbackItem, FeedbackStatus } from "#lib/api/feedback.ts";
import { engineLabel } from "#lib/constants/engines.ts";
import { attentionLead, type Verdict } from "#lib/verdict/verdict.ts";
import { PRODUCT_NAME } from "#lib/product.ts";

/** One row of a report list, whatever kind of report it is. */
export type ReportRow = {
  id: string;
  title: string;
  /** Quiet words under the title: how urgent, what kind. A `strong` one stands out in ink, never in a colour: nothing failed. */
  facts: Array<{ label: string; strong?: boolean }>;
  /** More quiet words after them, e.g. the component. Never markup. */
  meta?: string;
  /** Creation time; the list renders it as relative time with the exact timestamp on hover. */
  created?: string | null;
  /** Who works on it. */
  note?: string;
  /** Where it stands, at the right. Left out for a report that simply waits its turn. */
  state?: { label: string; dot?: "working" | "attention" };
};

export const humanize = (value: string): string => value.replaceAll("_", " ");
/** Sentence-case label for a menu option: "in_progress" becomes "In progress". */
export const sentence = (value: string): string => humanize(value).replace(/^./, (c) => c.toUpperCase());

/** What the list shows by default: every report that still waits, for somebody to take it or for a decision (D-15). */
export const DEFAULT_VIEW = "open,blocked";
export const REPORT_VIEWS = [{ value: DEFAULT_VIEW, label: "Open" }, { value: "resolved,dismissed,duplicate", label: "Done" }, { value: "", label: "All" }] as const;
/** The list's filters as they stand in the address. */
export type ReportFilterValues = { q: string; status: string; type: string; priority: string; component: string; version: string; review: string; delivery: string };

/** The page's line under its title. Only a report that waits for this person's decision is a call to action (D-8). */
export function feedbackVerdict(summary: { in_progress: number; blocked: number }, canDecide: boolean): Verdict {
  const decide = canDecide ? summary.blocked : 0;
  const parts = [
    ...(summary.blocked && !canDecide ? [`${summary.blocked} ${summary.blocked === 1 ? "waits" : "wait"} for a decision`] : []),
    ...(summary.in_progress ? [`${summary.in_progress} in progress`] : []),
  ];
  return {
    lead: attentionLead({ waiting: decide, danger: false, failed: [], denied: [], pending: false, noun: ["report needs a decision", "reports need a decision"], calm: "Nothing needs a decision" }),
    parts: parts.map((text) => ({ text, tone: "muted" as const })),
  };
}

/** What a status is called. `blocked` waits for a person, so it says that. */
export const STATUS_LABEL: Record<FeedbackStatus, string> = {
  open: "Open", in_progress: "In progress", blocked: "Needs a decision", resolved: "Resolved", dismissed: "Dismissed", duplicate: "Duplicate",
};

/** The GitHub side of a report, in the same words wherever it is said: the filter, its row, the report itself (INT-6). */
export const PUBLICATION_LABEL: Record<string, string> = { local: "Only here", pending: "Waiting to be published", sent: "Published", uncertain: "Publication unclear", failed: "Publication failed" };
export const VERSION_LABEL: Record<string, string> = { recent: "Recent", old_version: "Old", unknown: "Unknown" };
export const CHECK_LABEL: Record<string, string> = { pending: "Waiting", needs_retest: "Needs a retest", new: "New", known: "Known already", fixed: "Fixed already", discarded: "Discarded", unclear: "Unclear" };

export interface ActorNames { host?: (id: string) => string | undefined; me?: number | string }
/** Who it was, in words: "You", "Admin #4", "Codex on build-01.example.net". */
export function actorLabel(actor: Record<string, unknown> | null, names: ActorNames = {}): string {
  if (!actor) return "Nobody";
  if (actor.kind === "system") return PRODUCT_NAME;
  if (actor.admin_user_id != null) return String(actor.admin_user_id) === String(names.me) ? "You" : `Admin #${actor.admin_user_id}`;
  const host = actor.host_id == null ? null : (names.host?.(String(actor.host_id)) ?? `host #${actor.host_id}`);
  return `${actor.engine ? engineLabel(String(actor.engine)) : "An agent"}${host ? ` on ${host}` : ""}`;
}

/** One list row for an orchestrator report (age counts from creation, not the last update). */
export function feedbackRow(r: FeedbackItem, names: ActorNames = {}): ReportRow {
  // Priority only when it is high; version, review and delivery are machine states that settle on the next
  // check, so only a publication that went wrong is said here. Nobody waits for it and the page's line does
  // not count it, so it stays plain: amber is for a decision (VRD-1).
  const delivery = r.pipeline?.delivery_state;
  const publication = delivery === "uncertain" || delivery === "failed" ? PUBLICATION_LABEL[delivery] : null;
  return {
    id: r.id,
    title: r.title,
    facts: [
      ...(r.priority === "critical" ? [{ label: "Critical", strong: true }] : r.priority === "high" ? [{ label: "High priority", strong: true }] : []),
      { label: sentence(r.type) },
    ],
    meta: r.component,
    created: r.created_at,
    note: r.claim_owner ? actorLabel(r.claim_owner, names) : undefined,
    state: r.status === "blocked" ? { label: STATUS_LABEL.blocked, dot: "attention" }
      : publication ? { label: publication }
      : r.status === "in_progress" ? { label: STATUS_LABEL.in_progress, dot: "working" }
      : r.status === "open" ? undefined : { label: STATUS_LABEL[r.status] },
  };
}

/** The parts of a report in reading order. What the page already says elsewhere (title, type, component, priority) is left out. */
const FIELD_LABEL: Record<string, string> = { description: "", actual: "What happened", expected: "What should happen", reproduction: "How to reproduce", versions: "Versions", retest: "Automatic retest" };
export function reportFields(report: Record<string, unknown> | undefined): Array<{ key: string; label: string; text: string }> {
  const given = Object.entries(report ?? {}).filter(([key, value]) => value !== null && value !== undefined && value !== "" && !["title", "type", "component", "priority", "client_request_id"].includes(key));
  const order = Object.keys(FIELD_LABEL);
  const rank = (key: string) => (order.includes(key) ? order.indexOf(key) : order.length);
  return given.sort(([a], [b]) => rank(a) - rank(b)).map(([key, value]) => ({ key, label: FIELD_LABEL[key] ?? sentence(key), text: typeof value === "object" ? JSON.stringify(value, null, 2) : String(value) }));
}

const MARKED: Record<string, string> = { open: "reopened it", in_progress: "started working on it", blocked: "asked for a decision", resolved: "resolved it", dismissed: "dismissed it", duplicate: "marked it as a duplicate" };
const DONE: Record<string, string> = {
  submitted: "reported it", claimed: "started working on it", claim_renewed: "is still working on it", claim_released: "stopped working on it",
  claim_force_released: "ended the work on it", claim_expired: "ended the work on it: nobody renewed the claim",
  recheck_requested: "asked for a new check", feedback_checked: "checked it", feedback_check_failed: "could not check it", publication_started: "started to publish it", publication_confirmed: "published it on GitHub", publication_reconciled: "looked for the publication on GitHub",
};
/** One history entry: what was done, the words somebody left with it, and whether it is routine. */
export function eventLine(event: Pick<FeedbackEvent, "action" | "detail">): { text: string; body: string; routine: boolean } {
  const d = event.detail ?? {};
  const said = (key: string) => (typeof d[key] === "string" ? (d[key] as string).trim() : "");
  const body = [said("reason"), said("resolution"), said("note")].filter(Boolean).join("\n\n");
  const routine = event.action === "claim_renewed";
  if (event.action !== "updated") return { text: DONE[event.action] ?? humanize(event.action), body, routine };
  const changed = ["title", "type", "component", "priority"].filter((key) => key in d);
  const text = said("status") ? (MARKED[said("status")] ?? `set it to ${humanize(said("status"))}`)
    : said("deployment") ? (said("deployment") === "deployed" ? `marked the fix as deployed${said("deployment_ref") ? ` (${said("deployment_ref")})` : ""}` : `set the deployment to ${humanize(said("deployment"))}`)
    : said("note") ? "added a note"
    : changed.length ? `changed the ${changed.length > 1 ? `${changed.slice(0, -1).join(", ")} and ${changed.at(-1)}` : changed[0]}` : "updated it";
  return { text, body, routine };
}
