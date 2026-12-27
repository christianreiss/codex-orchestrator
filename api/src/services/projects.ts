import { ownerRuntimeFor, mutateOwnerState } from '../control-plane/state/runtime.js';
import { stageDelete } from '../control-plane/state/rows.js';
import {
  readProjectChanges,
  stageProjectAbout,
  stageProjectArchived,
  stageProjectInsert,
  stageProjectRoster,
} from './project-mutations.js';
import { adminAudit } from '../control-plane/state/admin.js';
/**
 * Projects domain service. CRUD on `coord_projects` + cascades.
 *
 * Every mutation:
 *   1. Allocates the next `seq` for the project via an UPDATE that increments
 *      `coord_projects.latest_event_seq`.
 *   2. Writes an audit row to `coord_project_events` BEFORE publishing WS.
 *   3. Publishes the corresponding `project.*` WS event so the WebUI
 *      can invalidate caches.
 *
 * The legacy `ProjectModuleService` gated all operations on a
 * `projects_module_enabled` flag stored in the `versions` table. We honor
 * that flag via the `state` / `setEnabled` methods, but admin CRUD does not
 * additionally check the flag — the legacy admin paths bypassed the gate
 * for management operations as well, so we follow that convention.
 */
import { asc, desc, eq, sql } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import {
  coordProjectEvents,
  coordProjectFeedback,
  coordProjectFiles,
  coordProjectMemories,
  coordProjectChangelog,
  coordProjectNotes,
  coordProjectTodos,
  coordProjectBoards,
  coordProjectBoardColumns,
  coordProjectCards,
  coordProjectCardDeps,
  coordProjects,
  versions,
} from '../db/schema.js';
import { ConflictError, NotFoundError } from '../http/errors.js';
import {
  checkProjectAbout,
  checkProjectRoster,
  checkProjectSlug,
  consoleValue,
  projectOptionalText,
} from './project-rules.js';
import { nowIso } from '../util/timestamp.js';
import { wsPublisher } from '../ws/publisher.js';
import { decodedByteLength } from './project-file-encoding.js';
import { BoardService } from './board/index.js';
import { stageBoardDelete } from './board/delete.js';
import type { ProjectTodoWire } from './board/compat/todos.js';

const PROJECTS_ENABLED_FLAG = 'projects_module_enabled';
const MANAGED_SKILL_SLUG = 'coco';

export interface ProjectSummary {
  slug: string;
  title: string;
  name: string;
  description: string;
  about: Record<string, unknown> | null;
  latest_seq: number;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
}

export function normalizeSlug(value: unknown): string {
  return consoleValue(checkProjectSlug(value));
}

export function normalizeAbout(value: unknown): Record<string, unknown> | null {
  return consoleValue(checkProjectAbout(value));
}

/** The stored `about` with what was sent laid over it; a null takes its key out, and nothing left is null. */
function mergeAbout(stored: unknown, sent: Record<string, unknown> | null): Record<string, unknown> | null {
  const about: Record<string, unknown> = stored && typeof stored === 'object' && !Array.isArray(stored) ? { ...stored } : {};
  for (const [key, value] of Object.entries(sent ?? {})) {
    if (value === null) delete about[key];
    else about[key] = value;
  }
  return Object.keys(about).length ? about : null;
}

export function normalizeRoster(value: unknown): string {
  return consoleValue(checkProjectRoster(value));
}

export function normalizeOptionalString(value: unknown): string | null {
  return projectOptionalText(value);
}

/** Report types someone has to decide on; notes and test results are read, never counted. */
const DECIDABLE_REPORT_TYPES: ReadonlySet<string> = new Set(['bug', 'issue', 'feature']);

/**
 * The one definition of an open project report the console counts (the Reports tab badge and
 * the projects list): an open bug, issue or feature. A missing status counts as open, as the
 * console's Reports tab reads it.
 */
export function isOpenProjectReport(row: { type: string; status: string | null }): boolean {
  return (row.status ?? 'open') === 'open' && DECIDABLE_REPORT_TYPES.has(row.type);
}

function buildSummary(project: typeof coordProjects.$inferSelect): ProjectSummary {
  const about = (project.aboutJson && typeof project.aboutJson === 'object' && !Array.isArray(project.aboutJson))
    ? (project.aboutJson as Record<string, unknown>)
    : null;
  const slug = project.slug;
  return {
    slug,
    title: normalizeOptionalString(about?.title) ?? slug,
    name: normalizeOptionalString(about?.name) ?? slug,
    description: normalizeOptionalString(about?.description) ?? '',
    about,
    latest_seq: project.latestEventSeq,
    created_at: project.createdAt,
    updated_at: project.updatedAt,
    archived_at: project.archivedAt ?? null,
  };
}

/**
 * The board renders todos snake_case, the way the host API has always spelled
 * them; the admin API has always spelled them camelCase. Neither is worth
 * changing under a feature that is not about wire shapes.
 */
export function toTodoView(todo: ProjectTodoWire): TodoView {
  return {
    id: todo.id,
    projectId: todo.project_id,
    title: todo.title,
    detail: todo.detail,
    done: todo.done,
    doneAt: todo.done_at,
    sourceHostId: todo.source_host_id,
    createdAt: todo.created_at ?? '',
    updatedAt: todo.updated_at ?? '',
  };
}

export class ProjectsService {
  constructor(private readonly db: Database) {}

  /** The board `detail` and `summary` read todos through, built on first use. */
  private board(): BoardService {
    this.boardService ??= new BoardService({ db: this.db });
    return this.boardService;
  }
  private boardService: BoardService | null = null;

  /**
   * Read the projects_module_enabled flag from the `versions` table.
   */
  private snapshot(){const owner=ownerRuntimeFor(this.db);owner.assertOwner();return owner.state.snapshot();}

  async getEnabled(): Promise<boolean> {
    const state=this.snapshot();return state.setting(PROJECTS_ENABLED_FLAG)==='1';  }

  async adminState(): Promise<{ enabled: boolean; updated_at: string | null; managed_skill: { slug: string; uri: string } }> {
    const rows = this.snapshot().settings.all().filter(row=>row.name===PROJECTS_ENABLED_FLAG);
    return {
      enabled: rows[0]?.version === '1',
      updated_at: rows[0]?.updatedAt ?? null,
      managed_skill: {
        slug: MANAGED_SKILL_SLUG,
        uri: `skill://${MANAGED_SKILL_SLUG}`,
      },
    };
  }

  async setEnabled(enabled: boolean): Promise<{ enabled: boolean; updated_at: string | null; managed_skill: { slug: string; uri: string } }> {
    const owner=ownerRuntimeFor(this.db);await mutateOwnerState(owner,{kind:'projects.enabled',payload:{enabled},prepare:ctx=>{const row={name:PROJECTS_ENABLED_FLAG,version:enabled?'1':'0',updatedAt:nowIso()};ctx.draft.upsert('versions',row);ctx.write(async tx=>tx.insert(versions).values(row).onDuplicateKeyUpdate({set:{version:row.version,updatedAt:row.updatedAt}}));adminAudit(ctx,'projects.enabled',{enabled});return null;}});wsPublisher.publish('settings.changed',{kind:'projects_module',enabled});return this.adminState();
  }

  /** Every project, each with `open_reports` (see `isOpenProjectReport`) for the console's list. */
  async list(): Promise<{ projects: Array<ProjectSummary & { open_reports: number }> }> {
    const state = this.snapshot();
    const openReports = new Map<number, number>();
    for (const row of state.table('coordProjectFeedback').all()) {
      if (isOpenProjectReport(row)) openReports.set(row.projectId, (openReports.get(row.projectId) ?? 0) + 1);
    }
    return {
      projects: [...state.table('coordProjects').all()]
        .sort((a, b) => a.slug.localeCompare(b.slug))
        .map((project) => ({ ...buildSummary(project), open_reports: openReports.get(project.id) ?? 0 })),
    };
  }

  private async requireProject(rawSlug: string): Promise<typeof coordProjects.$inferSelect> {
    const slug = normalizeSlug(rawSlug);
    const state=this.snapshot();const row=state.table('coordProjects').by('slug',slug)[0];if(!row)throw new NotFoundError('Project not found','project_not_found');return row;
  }

  async create(payload: { slug?: unknown; about?: unknown; roster_markdown?: unknown; agents_markdown?: unknown }, sourceHostId: number | null = null): Promise<ProjectDetail> {
    const slug = normalizeSlug(payload.slug);
    const about = normalizeAbout(payload.about);
    const roster = normalizeRoster(payload.roster_markdown ?? payload.agents_markdown);
    const owner = ownerRuntimeFor(this.db);
    let inserted = { id: 0 };
    await mutateOwnerState(owner, {
      kind: 'project.create',
      payload: { slug },
      prepare: (ctx) => {
        ({ inserted } = stageProjectInsert(
          ctx,
          { slug, about, roster },
          sourceHostId,
          () => new ConflictError('slug already exists', 'project_slug_taken'),
        ));
        return () => ({ id: inserted.id });
      },
    });
    const id = inserted.id;
    wsPublisher.publish('project.created',{slug,id});wsPublisher.publish('project.changed',{slug});return this.detail(slug);
  }

  async deleteBySlug(rawSlug: string, _sourceHostId: number | null = null): Promise<{ deleted: string }> {
    const owner=ownerRuntimeFor(this.db);const slug=normalizeSlug(rawSlug);await mutateOwnerState(owner,{kind:'project.delete',payload:{slug},prepare:ctx=>{
          const project=ctx.snapshot.table('coordProjects').by('slug',slug)[0];if(!project)throw new NotFoundError('Project not found','project_not_found');
          for(const table of ['coordProjectCardDeps','coordProjectCards','coordProjectBoardColumns','coordProjectBoards','coordProjectNotes','coordProjectTodos','coordProjectFiles','coordProjectFeedback','coordProjectMemories','coordProjectChangelog'] as const)for(const row of ctx.draft.table(table).by('projectId',project.id)){ctx.draft.removeRow(table,row);}
          stageBoardDelete(ctx,project.id);
          ctx.write(async tx=>{await tx.delete(coordProjectCardDeps).where(eq(coordProjectCardDeps.projectId,project.id));await tx.delete(coordProjectCards).where(eq(coordProjectCards.projectId,project.id));await tx.delete(coordProjectBoardColumns).where(eq(coordProjectBoardColumns.projectId,project.id));await tx.delete(coordProjectBoards).where(eq(coordProjectBoards.projectId,project.id));await tx.delete(coordProjectNotes).where(eq(coordProjectNotes.projectId,project.id));await tx.delete(coordProjectTodos).where(eq(coordProjectTodos.projectId,project.id));await tx.delete(coordProjectFiles).where(eq(coordProjectFiles.projectId,project.id));await tx.delete(coordProjectFeedback).where(eq(coordProjectFeedback.projectId,project.id));await tx.delete(coordProjectMemories).where(eq(coordProjectMemories.projectId,project.id));await tx.delete(coordProjectChangelog).where(eq(coordProjectChangelog.projectId,project.id));await tx.delete(coordProjectEvents).where(eq(coordProjectEvents.projectId,project.id));});stageDelete(ctx,'coordProjects',project.id);adminAudit(ctx,'project.deleted',{slug,project_id:project.id});return null;
        }});wsPublisher.publish('project.deleted',{slug});wsPublisher.publish('project.changed',{slug});return {deleted:slug};
  }

  async detail(rawSlug: string): Promise<ProjectDetail> {
    const project = await this.requireProject(rawSlug);
    // Todos come from the project board, not `coord_project_todos`: migration
    // 0026 moved them onto cards and this service must not be the one surface
    // still reading the frozen copy. See ProjectContentService.
    const [notes, todos, files, feedback, recentChanges] = await Promise.all([
      this.db.select().from(coordProjectNotes).where(eq(coordProjectNotes.projectId, project.id)).orderBy(desc(coordProjectNotes.updatedAt)),
      Promise.resolve(this.board().todos.rowsFor(project.id)),
      this.db.select().from(coordProjectFiles).where(eq(coordProjectFiles.projectId, project.id)).orderBy(asc(coordProjectFiles.storedName)),
      this.db.select().from(coordProjectFeedback).where(eq(coordProjectFeedback.projectId, project.id)).orderBy(desc(coordProjectFeedback.updatedAt)),
      this.db.select().from(coordProjectEvents).where(eq(coordProjectEvents.projectId, project.id)).orderBy(desc(coordProjectEvents.seq)).limit(20),
    ]);

    const todoViews: TodoView[] = todos.map(toTodoView);
    const fileViews = files.map(formatFile);
    return {
      project: {
        slug: project.slug,
        about: (project.aboutJson && typeof project.aboutJson === 'object' && !Array.isArray(project.aboutJson))
          ? (project.aboutJson as Record<string, unknown>)
          : null,
        roster_markdown: project.rosterMarkdown ?? '',
        latest_seq: project.latestEventSeq,
        created_at: project.createdAt,
        updated_at: project.updatedAt,
        archived_at: project.archivedAt ?? null,
        counts: {
          notes: notes.length,
          open_todos: todoViews.filter((t) => !t.done).length,
          done_todos: todoViews.filter((t) => t.done).length,
          files: fileViews.length,
          feedback: feedback.length,
        },
      },
      notes,
      todos: todoViews,
      files: fileViews,
      feedback,
      recent_changes: recentChanges.reverse(),
    };
  }

  /**
   * The console's counts strip, without the project's contents.
   *
   * `[slug]/+layout.svelte` runs on every tab, and it was calling `detail()` —
   * which carries every file body. On a project with 49 files that is a 597 KB
   * response fetched to render six numbers, and it was fetched again for the
   * Activity tab and the Feedback tab. `feedback_by_type` is here because the
   * Bugs tile used to be computed by filtering the full feedback array client
   * side, which is the other reason the whole tree had to come down the wire.
   */
  async summary(rawSlug: string): Promise<{
    project: {
      slug: string;
      about: Record<string, unknown> | null;
      roster_markdown: string;
      latest_seq: number;
      created_at: string;
      updated_at: string;
      archived_at: string | null;
      counts: Record<string, number>;
      feedback_by_type: Record<string, number>;
    };
  }> {
    const project = await this.requireProject(rawSlug);
    const [noteRows, todos, fileRows, feedbackRows, memoryRows] = await Promise.all([
      this.db.select({ id: coordProjectNotes.id }).from(coordProjectNotes).where(eq(coordProjectNotes.projectId, project.id)),
      Promise.resolve(this.board().todos.rowsFor(project.id)),
      this.db
        .select({ id: coordProjectFiles.id, bytes: sql<number>`octet_length(${coordProjectFiles.content})` })
        .from(coordProjectFiles)
        .where(eq(coordProjectFiles.projectId, project.id)),
      this.db
        .select({ id: coordProjectFeedback.id, type: coordProjectFeedback.type, status: coordProjectFeedback.status })
        .from(coordProjectFeedback)
        .where(eq(coordProjectFeedback.projectId, project.id)),
      this.db.select({ id: coordProjectMemories.id }).from(coordProjectMemories).where(eq(coordProjectMemories.projectId, project.id)),
    ]);

    const todoViews = todos.map(toTodoView);
    const byType: Record<string, number> = {};
    const byStatus: Record<string, number> = {};
    for (const row of feedbackRows) {
      byType[row.type] = (byType[row.type] ?? 0) + 1;
      byStatus[row.status] = (byStatus[row.status] ?? 0) + 1;
    }

    return {
      project: {
        slug: project.slug,
        about: (project.aboutJson && typeof project.aboutJson === 'object' && !Array.isArray(project.aboutJson))
          ? (project.aboutJson as Record<string, unknown>)
          : null,
        roster_markdown: project.rosterMarkdown ?? '',
        latest_seq: project.latestEventSeq,
        created_at: project.createdAt,
        updated_at: project.updatedAt,
        archived_at: project.archivedAt ?? null,
        counts: {
          notes: noteRows.length,
          open_todos: todoViews.filter((t) => !t.done).length,
          done_todos: todoViews.filter((t) => t.done).length,
          files: fileRows.length,
          files_bytes: fileRows.reduce((sum, f) => sum + Number(f.bytes ?? 0), 0),
          feedback: feedbackRows.length,
          memories: memoryRows.length,
          open_reports: feedbackRows.filter(isOpenProjectReport).length,
        },
        feedback_by_type: { ...byType, ...Object.fromEntries(Object.entries(byStatus).map(([k, v]) => [`status_${k}`, v])) },
      },
    };
  }

  /**
   * Merges into the stored `about`, like the agents' `project_update`: a key left out stays, a key sent
   * as null goes. `replace: true` beside `about` keeps only what was sent.
   */
  async updateAbout(rawSlug: string, payload: { about?: unknown; replace?: unknown } | Record<string, unknown>, sourceHostId: number | null = null): Promise<{ project: ProjectSummary; about: Record<string, unknown> | null }> {
    const project = await this.requireProject(rawSlug);
    const wrapped = 'about' in payload && payload.about !== undefined;
    const sent = normalizeAbout(wrapped ? payload.about : payload);
    const replace = wrapped && payload['replace'] === true;
    const owner = ownerRuntimeFor(this.db);
    await mutateOwnerState(owner, {
      kind: 'project.updateAbout',
      payload: { slug: project.slug },
      prepare: (ctx) => {
        const row = ctx.snapshot.table('coordProjects').get(project.id);
        if (!row) throw new NotFoundError('Project not found', 'project_not_found');
        stageProjectAbout(ctx, project.id, mergeAbout(replace ? null : row.aboutJson, sent), sourceHostId);
        return null;
      },
    });

    wsPublisher.publish('project.updated', { slug: project.slug, id: project.id });
    wsPublisher.publish('project.changed', { slug: project.slug });

    const summary = buildSummary(await this.requireProject(rawSlug));
    return { project: summary, about: summary.about };
  }

  /**
   * Close or reopen a project. `coord_projects.archived_at` has had an index
   * since the table was created and every listing path already filtered on it;
   * nothing had ever written it, so no project could leave a listing.
   */
  async setArchived(rawSlug: string, archived: boolean, sourceHostId: number | null = null): Promise<{ project: ProjectSummary; archived_at: string | null }> {
    const project = await this.requireProject(rawSlug);
    const alreadyThere = archived === (project.archivedAt !== null);
    if (alreadyThere) {
      return { project: buildSummary(project), archived_at: project.archivedAt ?? null };
    }
    const nowTs = nowIso();
    const archivedAt = archived ? nowTs : null;
    const owner=ownerRuntimeFor(this.db);await mutateOwnerState(owner,{kind:'project.setArchived',payload:{slug:project.slug},prepare:ctx=>{stageProjectArchived(ctx,project.id,archivedAt,sourceHostId);return null;}});

    wsPublisher.publish(archived ? 'project.archived' : 'project.unarchived', { slug: project.slug, id: project.id });
    wsPublisher.publish('project.updated', { slug: project.slug, id: project.id });
    wsPublisher.publish('project.changed', { slug: project.slug });

    const refreshed = await this.requireProject(rawSlug);
    return { project: buildSummary(refreshed), archived_at: archivedAt };
  }

  async updateRoster(rawSlug: string, payload: { roster_markdown?: unknown; markdown?: unknown }, sourceHostId: number | null = null): Promise<{ project: ProjectSummary; roster_markdown: string }> {
    const project = await this.requireProject(rawSlug);
    const roster = normalizeRoster(payload.roster_markdown ?? payload.markdown ?? '');
    const owner=ownerRuntimeFor(this.db);await mutateOwnerState(owner,{kind:'project.updateRoster',payload:{slug:project.slug},prepare:ctx=>{stageProjectRoster(ctx,project.id,roster,sourceHostId);return null;}});

    wsPublisher.publish('project.updated', { slug: project.slug, id: project.id });
    wsPublisher.publish('project.changed', { slug: project.slug });

    const refreshed = await this.requireProject(rawSlug);
    return { project: buildSummary(refreshed), roster_markdown: roster };
  }

  async listChanges(rawSlug: string, since = 0): Promise<{ project: string; since: number; latest_seq: number; changes: typeof coordProjectEvents.$inferSelect[] }> {
    const project = await this.requireProject(rawSlug);
    const safeSince = Math.max(0, since);
    if(safeSince>=project.latestEventSeq)return {project:project.slug,since:safeSince,latest_seq:project.latestEventSeq,changes:[]};
    // Event sequences start at 1, so `since = 0` reads the feed from the start.
    const rows = await readProjectChanges(this.db, project.id, safeSince);
    return {
      project: project.slug,
      since: safeSince,
      latest_seq: project.latestEventSeq,
      changes: rows,
    };
  }

  /**
   * Helper exposed to sub-resource services (notes/todos/files/feedback).
   */
  async _resolveProject(rawSlug: string): Promise<typeof coordProjects.$inferSelect> {
    return await this.requireProject(rawSlug);
  }
}

export interface ProjectDetail {
  project: {
    slug: string;
    about: Record<string, unknown> | null;
    roster_markdown: string;
    latest_seq: number;
    created_at: string;
    updated_at: string;
    archived_at: string | null;
    counts: { notes: number; open_todos: number; done_todos: number; files: number; feedback: number };
  };
  notes: typeof coordProjectNotes.$inferSelect[];
  todos: TodoView[];
  files: ProjectFileView[];
  feedback: typeof coordProjectFeedback.$inferSelect[];
  recent_changes: typeof coordProjectEvents.$inferSelect[];
}

export type TodoView = Omit<typeof coordProjectTodos.$inferSelect, 'done'> & { done: boolean };

export interface ProjectFileView {
  id: number;
  stored_name: string;
  description: string | null;
  content_encoding: string;
  content_sha256: string;
  mime_type: string | null;
  size_bytes: number;
  updated_at: string;
  created_at: string;
  content: string;
}

export function formatFile(file: typeof coordProjectFiles.$inferSelect): ProjectFileView {
  const content = file.content ?? '';
  const encoding = file.contentEncoding ?? 'utf8';
  return {
    id: file.id,
    stored_name: file.storedName,
    description: file.description,
    content_encoding: encoding,
    content_sha256: file.contentSha256,
    mime_type: file.mimeType,
    // The size of what the body represents, not of the body. For a base64 row
    // those differ by a third, and the caller who stored a 3 MiB PDF means the
    // PDF.
    size_bytes: decodedByteLength(content, encoding),
    updated_at: file.updatedAt,
    created_at: file.createdAt,
    content,
  };
}
