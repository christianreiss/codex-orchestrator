/**
 * Owner mutations on a project's own row and its change feed, shared by both
 * project facades: `HostProjectsService` (MCP) and `ProjectsService` (console,
 * Chatty, connectors). Notes, files and feedback already share one writer,
 * `ProjectContentService`.
 *
 * Each helper stages inside the caller's owner command, so the facade keeps
 * what is its own: the command kind and result, the host audit row, the WS
 * events and the wire shape. This module imports neither facade.
 */
import { and, asc, eq, gt } from 'drizzle-orm';
import type { OwnerMutationContext } from '../control-plane/state/runtime.js';
import { stageUpdate } from '../control-plane/state/rows.js';
import { stageProjectEvent } from '../control-plane/state/projects.js';
import type { Database } from '../db/client.js';
import { coordProjectEvents, coordProjects } from '../db/schema.js';
import { nowIso } from '../util/timestamp.js';

/** How many change events one feed read returns. */
export const PROJECT_CHANGES_PAGE = 200;

/**
 * Create the project row and its `project.create` event. `duplicate` is the
 * error a taken slug throws; the facades word it differently.
 *
 * Returns the creation time, and the new id once the write has run (the id
 * comes from the insert, so read it from a command result closure).
 */
export function stageProjectInsert(
  ctx: OwnerMutationContext,
  input: { slug: string; about: Record<string, unknown> | null; roster: string },
  sourceHostId: number | null,
  duplicate: () => Error,
): { now: string; inserted: { id: number } } {
  const { slug, about, roster } = input;
  if (ctx.snapshot.table('coordProjects').by('slug', slug).length) throw duplicate();
  const now = nowIso();
  const inserted = { id: 0 };
  const values = {
    slug,
    aboutJson: about,
    rosterMarkdown: roster,
    latestEventSeq: 0,
    archivedAt: null,
    createdAt: now,
    updatedAt: now,
  };
  ctx.write(async (tx) => {
    const result = await tx.insert(coordProjects).values(values);
    inserted.id = Number(result[0].insertId);
    ctx.draft.upsert('coordProjects', { ...values, id: inserted.id });
    stageProjectEvent(ctx, inserted.id, 'project', 'create', 'project', inserted.id, { slug, about }, sourceHostId);
  });
  return { now, inserted };
}

/** Replace the `about` block (the facade decides merge or replace) and record it. */
export function stageProjectAbout(
  ctx: OwnerMutationContext,
  projectId: number,
  about: Record<string, unknown> | null,
  sourceHostId: number | null,
): void {
  stageUpdate(ctx, 'coordProjects', projectId, { aboutJson: about });
  stageProjectEvent(ctx, projectId, 'about', 'update', 'project', projectId, { about }, sourceHostId);
}

/** Replace the roster markdown and record it. */
export function stageProjectRoster(
  ctx: OwnerMutationContext,
  projectId: number,
  roster: string,
  sourceHostId: number | null,
): void {
  stageUpdate(ctx, 'coordProjects', projectId, { rosterMarkdown: roster });
  stageProjectEvent(ctx, projectId, 'roster', 'update', 'project', projectId, { roster_markdown: roster }, sourceHostId);
}

/**
 * Archive (a timestamp) or unarchive (null) and record it. `detail` adds to the
 * event payload (the MCP facade records the archive reason). `updated_at` moves
 * with the event, as for every project event.
 */
export function stageProjectArchived(
  ctx: OwnerMutationContext,
  projectId: number,
  archivedAt: string | null,
  sourceHostId: number | null,
  detail: Record<string, unknown> = {},
): void {
  stageUpdate(ctx, 'coordProjects', projectId, { archivedAt });
  stageProjectEvent(
    ctx,
    projectId,
    'project',
    archivedAt === null ? 'unarchive' : 'archive',
    'project',
    projectId,
    { archived_at: archivedAt, ...detail },
    sourceHostId,
  );
}

/** The change events after `since`, oldest first, one page at most. */
export async function readProjectChanges(
  db: Database,
  projectId: number,
  since: number,
): Promise<(typeof coordProjectEvents.$inferSelect)[]> {
  return await db
    .select()
    .from(coordProjectEvents)
    .where(and(eq(coordProjectEvents.projectId, projectId), gt(coordProjectEvents.seq, since)))
    .orderBy(asc(coordProjectEvents.seq))
    .limit(PROJECT_CHANGES_PAGE);
}
