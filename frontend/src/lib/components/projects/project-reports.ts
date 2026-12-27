/** Which reports of a project a view lists, and what each is called. No Svelte, so it is unit-testable. */
import type { ProjectFeedback, ProjectFeedbackStatus, ProjectFeedbackType } from "#lib/api/types.ts";
import type { ReportRow } from "#lib/components/feedback/report-model.ts";

/** A view is one status, or empty for every report. */
export type ReportView = ProjectFeedbackStatus | "";
export const REPORT_VIEWS: Array<{ value: ReportView; label: string }> = [
  { value: "open", label: "Open" },
  { value: "acknowledged", label: "Acknowledged" },
  { value: "resolved", label: "Resolved" },
  { value: "dismissed", label: "Dismissed" },
  { value: "", label: "All" },
];
export const REPORT_TYPES: Array<{ value: ProjectFeedbackType; label: string }> = [
  { value: "bug", label: "Bug" },
  { value: "issue", label: "Issue" },
  { value: "feature", label: "Feature" },
  { value: "test", label: "Test result" },
  { value: "note", label: "Note" },
];

export const statusOf = (entry: ProjectFeedback): ProjectFeedbackStatus => entry.status ?? "open";
export const statusWord = (status: ProjectFeedbackStatus): string => REPORT_VIEWS.find((view) => view.value === status)!.label;
export const typeWord = (type: ProjectFeedbackType): string => REPORT_TYPES.find((entry) => entry.value === type)?.label ?? type;

/** The tab's rule (server `isOpenProjectReport`, D-16): a note or a test result is no report to decide. */
export const needsDecision = (entry: ProjectFeedback): boolean => statusOf(entry) === "open" && (entry.type === "bug" || entry.type === "issue" || entry.type === "feature");

/** Newest first. "Open" lists what needs a decision; asking for notes or test results shows those that are not done. */
export function listReports(entries: ProjectFeedback[], view: string, type: string, query: string): ProjectFeedback[] {
  const needle = query.trim().toLowerCase();
  const time = (entry: ProjectFeedback) => (entry.created_at ? Date.parse(entry.created_at) : 0);
  return entries
    .filter((entry) =>
      (!view || (view === "open" && !type ? needsDecision(entry) : statusOf(entry) === view)) &&
      (!type || entry.type === type) &&
      (!needle || `${entry.title} ${entry.body}`.toLowerCase().includes(needle)))
    .sort((a, b) => time(b) - time(a));
}

/** One row. Where it stands is only said in a mixed list, and an open report says it louder than one somebody took. */
export function reportRow(entry: ProjectFeedback, mixed: boolean): ReportRow {
  const plainNote = statusOf(entry) === "open" && !needsDecision(entry);
  return {
    id: String(entry.id),
    title: entry.title,
    facts: [...(mixed && !plainNote ? [{ label: statusWord(statusOf(entry)), strong: needsDecision(entry) }] : []), { label: typeWord(entry.type) }],
    created: entry.created_at,
  };
}
