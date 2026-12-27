/** Which projects the Projects list shows, in which order and group. */
import type { InboxView } from "#lib/api/board.ts";
import type { ProjectSummary } from "#lib/api/types.ts";

export type ProjectSort = "updated" | "title";

export const PROJECT_SORTS: Array<{ value: ProjectSort; label: string }> = [
  { value: "updated", label: "Recently updated" },
  { value: "title", label: "Name" },
];

const plain = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
/** The short name agents use for a project, when the title does not already say it ("Fleet console" says `fleet-console`). */
export const slugBeside = (project: { slug: string; title?: string | null }): string | null =>
  project.title && plain(project.title) !== plain(project.slug) ? project.slug : null;

export type ProjectGroup = "waiting" | "active" | "archived";
export const GROUP_LABELS: Record<ProjectGroup, string> = { waiting: "Waiting for you", active: "Other projects", archived: "Archived" };

export interface ProjectRow {
  project: ProjectSummary;
  /** Questions and decisions in this project that wait for the signed-in operator. */
  waiting: number;
  group: ProjectGroup;
}

/** How many questions and decisions wait for the signed-in operator, per project. */
export function waitingByProject(inbox: Pick<InboxView, "open_for_me" | "decisions_for_me"> | undefined): Map<string, number> {
  const out = new Map<string, number>();
  for (const { question } of [...(inbox?.open_for_me ?? []), ...(inbox?.decisions_for_me ?? [])]) {
    if (question.project) out.set(question.project, (out.get(question.project) ?? 0) + 1);
  }
  return out;
}

/** What waits comes first and the archive last; inside a group the chosen order holds. */
export function projectRows(
  projects: ProjectSummary[],
  opts: { query: string; showArchived: boolean; sort: ProjectSort; waiting: Map<string, number> },
): ProjectRow[] {
  const query = opts.query.trim().toLowerCase();
  const order: ProjectGroup[] = ["waiting", "active", "archived"];
  return projects
    .filter((p) => opts.showArchived || !p.archived_at)
    .filter((p) => !query || [p.title, p.slug, p.description].some((text) => text?.toLowerCase().includes(query)))
    .map((project) => {
      const waiting = opts.waiting.get(project.slug) ?? 0;
      return { project, waiting, group: project.archived_at ? ("archived" as const) : waiting ? ("waiting" as const) : ("active" as const) };
    })
    .sort((a, b) =>
      order.indexOf(a.group) - order.indexOf(b.group)
      || (opts.sort === "title"
        ? (a.project.title || a.project.slug).localeCompare(b.project.title || b.project.slug)
        : (b.project.updated_at ?? "").localeCompare(a.project.updated_at ?? "")));
}
