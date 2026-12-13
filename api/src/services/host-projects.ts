import { projectFileSummaries } from './project-file-summaries.js';
import { searchOwnedMemories } from './runtime-knowledge.js';
import { persistAuditLog } from './audit-log.js';
import { ownerRuntimeFor, mutateOwnerState } from '../control-plane/state/runtime.js';
import { stageUpdate, stageDelete } from '../control-plane/state/rows.js';
import { stageProjectEvent } from '../control-plane/state/projects.js';
import { ProjectContentService } from './project-content.js';
import { ProjectsService } from './projects.js';
import type { Json } from '../control-plane/commands.js';
/**
 * Host-facing project coordination service. Mirrors the legacy
 * src/Services/ProjectCoordinationService.php API surface (and its
 * ProjectNormalizer companion) but issued against the Drizzle schema.
 *
 * Every mutation records a `coord_project_events` row (audit log) and
 * publishes a matching `project.*` WS event. The host (the authenticated
 * caller) is recorded in `source_host_id`.
 */
import { eq, and, gt, asc, desc } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import {
  coordProjects,
  coordProjectNotes,
  coordProjectFiles,
  coordProjectFeedback,
  coordProjectMemories,
  coordProjectEvents,
} from '../db/schema.js';
import { ValidationError, NotFoundError, ConflictError } from '../http/errors.js';
import { nowIso } from '../util/timestamp.js';
import { wsPublisher } from '../ws/publisher.js';
import type { Host } from '../db/schema.js';
import { isProjectFeedbackType, projectFeedbackTypeList } from './project-feedback-types.js';
import { managedCocoBootstrapGuidance } from './managed-coco-skill.js';
import { parseTags, sortedLowercase, sortedAssoc } from './memory-tags.js';
import { checkMemoryContent, checkMemoryKey, checkMemoryMetadata, checkMemoryTags, MEMORY_MAX_CONTENT, type Checked } from './memory-validation.js';
import {
  STORED_NAME_TOO_LONG_MESSAGE,
  acceptFileBody,
  hasProjectFileBody,
  decodedByteLength,
  inferMimeType,
  storedNameTooLong,
  type ProjectFileEncoding,
} from './project-file-encoding.js';
import {
  DEFAULT_BOARD_TEMPLATE,
  ProjectBoardService,
  actorFromHost,
  boardTemplateList,
  normalizeBoardTemplate,
  type ProjectTodoWire,
} from './project-board.js';
import { SettingsService } from './settings.js';
import { sha256Hex } from '../security/hash.js';

const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const STORED_NAME_RE = /^[^\0]+$/;

// Memory validation is shared with mcp-memories.ts (memory-validation.ts), so
// the two stores stay interchangeable from a caller's point of view, except
// that project scope does not reserve `coco…` keys: host memory refuses them
// precisely to redirect callers here.
function memoryField<T>(field: string, checked: Checked<T>): T {
  if (checked.problems.length) throw new ValidationError('Validation failed', { extra: { errors: { [field]: checked.problems } } });
  return checked.value;
}
const MEMORY_PREVIEW_CHARS = 280;
const MEMORY_BOOTSTRAP_LIMIT = 8;
const MEMORY_LIST_MAX = 500;

// A windowed `project_file_read` defaults to 64 KiB and is capped at 1 MiB. The
// cap is the point: an agent that passes `limit: 99999999` to "just get it all"
// gets a window and a `next_offset` instead of the context bomb it was asking
// for.
const FILE_READ_DEFAULT_WINDOW = 65536;
const FILE_READ_MAX_WINDOW = 1048576;

/** The extra fields a windowed `project_file_read` adds to the file row. */
interface FileReadWindow {
  offset: number;
  next_offset: number;
  truncated: boolean;
}

/**
 * A transaction handle, in the shape `_recordEventTx` needs. Same narrowing
 * `GitDirectorDb` uses in `git-director.ts`: `db.transaction` hands its callback
 * an object that carries the query builders but not `transaction` itself, and
 * spelling that out here is what lets a caller pass either the pool or its own
 * open transaction.
 */
export type ProjectEventTx = Pick<Database, 'insert' | 'update' | 'select' | 'delete'>;

export interface ProjectSummary {
  slug: string;
  title: string;
  name: string;
  description: string;
  about: Record<string, unknown> | null;
  latest_seq: number;
  created_at: string | null;
  updated_at: string | null;
  archived_at: string | null;
}

/** A `project_list` record: the full summary, or the compact form without `about`. */
export type ListedProject =
  | ProjectSummary
  | (Omit<ProjectSummary, 'about'> & { about_bytes: number; about_omitted: true });

const LIST_DESCRIPTION_CHARS = 500;

interface ProjectRow {
  id: number;
  slug: string;
  about: Record<string, unknown> | null;
  roster_markdown: string;
  latest_event_seq: number;
  created_at: string | null;
  updated_at: string | null;
  archived_at: string | null;
}

interface NoteRow {
  id: number;
  project_id: number;
  header: string;
  body: string;
  body_length?: number;
  source_host_id: number | null;
  created_at: string | null;
  updated_at: string | null;
}

/**
 * Todos are a view of the project board now, so their row shape is the board's.
 * Aliased rather than redeclared: two structurally identical interfaces are two
 * places for the wire shape to drift.
 */
type TodoRow = ProjectTodoWire;

interface FileRow {
  id: number;
  project_id: number;
  stored_name: string;
  description: string | null;
  content: string;
  content_encoding: string;
  content_sha256: string;
  mime_type: string | null;
  size_bytes: number;
  source_host_id: number | null;
  created_at: string | null;
  updated_at: string | null;
}

interface FeedbackRow {
  id: number;
  project_id: number;
  type: string;
  title: string;
  body: string;
  status: string;
  source_host_id: number | null;
  created_at: string | null;
  updated_at: string | null;
}

interface MemoryRow {
  content_length?: number;
  id: number;
  project_id: number;
  key: string;
  content: string;
  metadata: Record<string, unknown> | null;
  tags: string[];
  source_host_id: number | null;
  created_at: string | null;
  updated_at: string | null;
  score?: number | null;
}

/** A memory with `content` swapped for a bounded preview. What listings return. */
type MemoryPreviewRow = Omit<MemoryRow, 'content'> & {
  content_length: number;
  preview: string;
};

interface EventRow {
  seq: number;
  project_id: number;
  event_type: string;
  action: string;
  entity_type: string | null;
  entity_id: string | null;
  payload: Record<string, unknown> | null;
  source_host_id: number | null;
  created_at: string | null;
}

export class HostProjectsService {
  constructor(
    private readonly db: Database,
    private readonly options: { presenceFreshSeconds?: number } = {},
  ) {}
  private snapshot() {
    const owner = ownerRuntimeFor(this.db);
    owner.assertOwner();
    return owner.state.snapshot();
  }
  private content() {
    return new ProjectContentService(this.db, new ProjectsService(this.db));
  }
  private async patchOwnedProject(
    project: ProjectRow,
    patch: Partial<typeof coordProjects.$inferSelect>,
    eventType: string,
    action: string,
    payload: Record<string, unknown>,
    host: Host,
  ): Promise<ProjectRow> {
    const owner = ownerRuntimeFor(this.db);
    await mutateOwnerState(owner, {
      kind: 'project.' + eventType + '.' + action,
      payload: { projectId: project.id },
      prepare: (ctx) => {
        stageUpdate(ctx, 'coordProjects', project.id, { ...patch, updatedAt: nowIso() });
        stageProjectEvent(ctx, project.id, eventType, action, 'project', project.id, payload, host.id);
        ctx.write(async (tx) =>
          persistAuditLog(tx, {
            hostId: host.id,
            action: 'project.' + eventType + '.' + action,
            details: JSON.stringify({ slug: project.slug }),
            createdAt: nowIso(),
            engine: null,
          }),
        );
        return null;
      },
    });
    const updated = (await this.findById(project.id))!;
    wsPublisher.publish('project.updated', { slug: project.slug, source_host_id: host.id });
    return updated;
  }

  /**
   * `include_about` defaults to true so `GET /projects` keeps its documented
   * shape; the MCP `project_list` tool passes false unless asked. One project's
   * `about` can run to tens of kilobytes, and a discovery list that embeds it
   * overflows the client's tool-result window and hides the other slugs. The
   * compact record drops `about` for `about_bytes` and clips `description`.
   */
  async listProjects(args: Record<string, unknown> = {}): Promise<{ projects: ListedProject[] }> {
    const includeArchived = this.normalizeBoolFlag(args['include_archived']);
    const includeAbout =
      args['include_about'] === undefined ? true : this.normalizeBoolFlag(args['include_about']);
    const rows =
      this.snapshot()
        .table('coordProjects')
        .all()
        .filter((row) => includeArchived || !row.archivedAt)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.slug.localeCompare(b.slug));
    const summaries: ListedProject[] = rows.map((r) => {
      const summary = this.buildSummary(this.hydrateProject(r));
      if (includeAbout) return summary;
      const { about, ...rest } = summary;
      return {
        ...rest,
        description:
          rest.description.length > LIST_DESCRIPTION_CHARS
            ? `${rest.description.slice(0, LIST_DESCRIPTION_CHARS)}…`
            : rest.description,
        about_bytes: about ? Buffer.byteLength(JSON.stringify(about), 'utf8') : 0,
        about_omitted: true,
      };
    });
    return { projects: summaries };
  }

  /**
   * Close a project. Writes `coord_projects.archived_at`, a column that has had
   * an index since the table was created and that every listing path already
   * filtered on — and that no code path had ever written, so nothing could ever
   * leave a listing. The fleet's project list had been append-only since March.
   */
  async archiveProject(slug: string, payload: Record<string, unknown>, host: Host): Promise<unknown> {
    const project = await this.requireProject(slug);
    const reason = this.optString(payload['reason']);
    if (project.archived_at)
      return { project: this.buildSummary(project), archived_at: project.archived_at, status: 'unchanged' };
    const now = nowIso(),
      updated = await this.patchOwnedProject(
        project,
        { archivedAt: now },
        'project',
        'archive',
        { archived_at: now, reason },
        host,
      );
    wsPublisher.publish('project.archived', { slug, source_host_id: host.id });
    return { project: this.buildSummary(updated), archived_at: now, status: 'archived' };
  }

  async unarchiveProject(slug: string, host: Host): Promise<unknown> {
    const project = await this.requireProject(slug);
    if (!project.archived_at)
      return { project: this.buildSummary(project), archived_at: null, status: 'unchanged' };
    const updated = await this.patchOwnedProject(
      project,
      { archivedAt: null },
      'project',
      'unarchive',
      { archived_at: null },
      host,
    );
    wsPublisher.publish('project.unarchived', { slug, source_host_id: host.id });
    return { project: this.buildSummary(updated), archived_at: null, status: 'unarchived' };
  }

  async createProject(payload: Record<string, unknown>, host: Host): Promise<unknown> {
    const slug = this.normalizeSlug(payload['slug'] ?? payload['project']);
    const about = this.normalizeAbout(payload['about']);
    const roster = this.normalizeRoster(payload['roster_markdown'] ?? payload['agents_markdown'] ?? '');
    const template = normalizeBoardTemplate(payload['board_template']);
    if (template === null) {
      throw new ValidationError('Validation failed', {
        extra: { errors: { board_template: [`board_template must be one of: ${boardTemplateList()}`] } },
      });
    }

    const owner = ownerRuntimeFor(this.db);
    await mutateOwnerState(owner, {
      kind: 'project.create',
      payload: { slug },
      prepare: (ctx) => {
        if (
          ctx.snapshot
            .table('coordProjects')
            .all()
            .some((row) => row.slug === slug)
        )
          throw new ConflictError('Project already exists');
        const now = nowIso(),
          values = {
            slug,
            aboutJson: about,
            rosterMarkdown: roster,
            latestEventSeq: 0,
            archivedAt: null,
            createdAt: now,
            updatedAt: now,
          };
        ctx.write(async (tx) => {
          const inserted = await tx.insert(coordProjects).values(values),
            id = Number(inserted[0].insertId);
          ctx.draft.upsert('coordProjects', { ...values, id });
          stageProjectEvent(ctx, id, 'project', 'create', 'project', id, { slug, about }, host.id);
        });
        ctx.write(async (tx) =>
          persistAuditLog(tx, {
            hostId: host.id,
            action: 'project.create',
            details: JSON.stringify({ slug, board_template: template }),
            createdAt: now,
            engine: null,
          }),
        );
        return null;
      },
    });
    // Provision eagerly when a template was asked for. `ensureBoard` is lazy —
    // it runs on the first board call — which would leave the choice with
    // nowhere to wait; doing it here means no column on `coord_projects` just to
    // replay a decision later.
    if (template !== DEFAULT_BOARD_TEMPLATE) await this.board().provisionBoard(slug, template);
    wsPublisher.publish('project.created', { slug, source_host_id: host.id });
    return this.projectDetail(slug);
  }

  async bootstrap(slug: string): Promise<Record<string, unknown>> {
    const project = await this.requireProject(slug);
    const detail = await this.buildDetail(project);
    const encoded = encodeURIComponent(project.slug);
    const detailRoute = `/projects/${encoded}`;
    const guidance = managedCocoBootstrapGuidance();
    return {
      project: project.slug,
      about: detail.project.about,
      roster_markdown: detail.project.roster_markdown,
      latest_seq: detail.project.latest_seq,
      counts: detail.project.counts,
      recent_notes: detail.notes.slice(0, 3),
      recent_todos: detail.todos.slice(0, 6),
      recent_files: detail.files.slice(0, 5),
      // Previews only, unlike recent_files (which inlines full content). Bootstrap
      // is called on every entry, so it stays bounded at ~8 x 400 bytes; full
      // content is one project_memory_get away.
      recent_memories: detail.memories.slice(0, MEMORY_BOOTSTRAP_LIMIT).map((m) => this.toMemoryPreview(m)),
      recent_changes: detail.recent_changes.slice(-10),
      skill: guidance.skill,
      instructions: guidance.instructions,
      quickstart: guidance.quickstart,
      routes: {
        detail: detailRoute,
        bootstrap: `${detailRoute}/bootstrap`,
        notes: `${detailRoute}/notes`,
        todos: `${detailRoute}/todos`,
        files: `${detailRoute}/files`,
        feedback: `${detailRoute}/feedback`,
        memories: `${detailRoute}/memories`,
        changes: `${detailRoute}/changes`,
      },
    };
  }

  /**
   * The call an agent should make first, and the reason it exists: `bootstrap`
   * inlines whole file bodies into `recent_files`, so on a project carrying real
   * artifacts it costs more context than the work it was meant to set up. This
   * returns the same orientation — what the project is, what is in it, what is
   * open, what is yours — with file metadata instead of file bodies and note
   * previews instead of note bodies, so its size tracks the number of things in
   * the project rather than their contents.
   *
   * It also folds in the board, which `bootstrap` omits: the `coco` skill used to
   * name two different calls as the one to make first.
   */
  async summary(slug: string, args: Record<string, unknown>, host: Host): Promise<Record<string, unknown>> {
    const project = await this.requireProject(slug);
    const [notes, todos, files, feedback, memories, recent] = await Promise.all([
      this.fetchNotes(project.id, true),
      this.fetchTodos(project.id),
      projectFileSummaries(this.db, project.id, 'recent'),
      this.fetchFeedback(project.id, true),
      this.fetchMemories(project.id, true),
      this.fetchRecentEvents(project.id, 10, true),
    ]);

    const board = await this.board().summaryFor(
      project.slug,
      actorFromHost(host, args, this.optionalArg(args, 'engine')),
    );

    const feedbackByType: Record<string, number> = {};
    const feedbackByStatus: Record<string, number> = {};
    for (const item of feedback) {
      feedbackByType[item.type] = (feedbackByType[item.type] ?? 0) + 1;
      feedbackByStatus[item.status] = (feedbackByStatus[item.status] ?? 0) + 1;
    }

    const guidance = managedCocoBootstrapGuidance();
    const encoded = encodeURIComponent(project.slug);
    const detailRoute = `/projects/${encoded}`;
    return {
      project: project.slug,
      about: project.about,
      roster_markdown: project.roster_markdown ?? '',
      latest_seq: project.latest_event_seq,
      archived_at: project.archived_at,
      counts: {
        notes: notes.length,
        open_todos: todos.filter((t) => !t.done).length,
        done_todos: todos.filter((t) => t.done).length,
        files: files.length,
        files_bytes: files.reduce((sum, f) => sum + f.size_bytes, 0),
        feedback: feedback.length,
        // The console's Bugs tile filters the full feedback array client-side.
        // Without these it would have to keep fetching every body to count them.
        feedback_by_type: feedbackByType,
        feedback_by_status: feedbackByStatus,
        memories: memories.length,
      },
      board,
      recent_notes: notes.slice(0, 3).map((n) => this.toNotePreview(n)),
      files,
      recent_memories: memories.slice(0, MEMORY_BOOTSTRAP_LIMIT).map((m) => this.toMemoryPreview(m)),
      recent_changes: recent.slice(-10).map((e) => this.toEventPreview(e)),
      skill: guidance.skill,
      instructions: guidance.instructions,
      quickstart: guidance.quickstart,
      routes: {
        summary: `${detailRoute}/summary`,
        detail: detailRoute,
        notes: `${detailRoute}/notes`,
        todos: `${detailRoute}/todos`,
        files: `${detailRoute}/files`,
        feedback: `${detailRoute}/feedback`,
        memories: `${detailRoute}/memories`,
        changes: `${detailRoute}/changes`,
      },
    };
  }

  async projectDetail(
    slug: string,
  ): Promise<{
    project: {
      slug: string;
      about: Record<string, unknown> | null;
      roster_markdown: string;
      latest_seq: number;
      created_at: string | null;
      updated_at: string | null;
      counts: Record<string, number>;
    };
    notes: NoteRow[];
    todos: TodoRow[];
    files: FileRow[];
    feedback: FeedbackRow[];
    memories: MemoryRow[];
    recent_changes: EventRow[];
  }> {
    const project = await this.requireProject(slug);
    return this.buildDetail(project);
  }

  /**
   * Change a project's `about` block or roster after creation.
   *
   * `updateAbout` and `updateRoster` have existed since this service did, and
   * both were reachable over REST — but neither was ever exposed as an MCP tool,
   * so an agent could set `about` once at `project_create` and never again. On
   * the live `dns_switch_work` project that left `about.status` reading
   * "diagnosed_not_migrated" and `about.last_verified` reading an old date, with
   * no way for the agent that knew better to correct either.
   *
   * `about` merges by default. An agent bumping `status` and `last_verified`
   * should not have to restate the owner, scope and summary to do it — that is
   * how a field gets dropped. `replace: true` overwrites wholesale, and passing
   * `about: {}` with it is how you clear the block.
   */
  async updateProject(slug: string, payload: Record<string, unknown>, host: Host): Promise<unknown> {
    const project = await this.requireProject(slug);
    const touchesAbout = payload['about'] !== undefined;
    const touchesRoster = payload['roster_markdown'] !== undefined || payload['markdown'] !== undefined;
    if (!touchesAbout && !touchesRoster) {
      throw new ValidationError('Validation failed', {
        extra: { errors: { about: ['nothing to update: pass about or roster_markdown'] } },
      });
    }

    const owner = ownerRuntimeFor(this.db);
    await mutateOwnerState(owner, {
      kind: 'project.update',
      payload: { slug },
      prepare: (ctx) => {
        const row = ctx.snapshot.table('coordProjects').get(project.id);
        if (!row) throw new NotFoundError('Project not found');
        if (touchesAbout) {
          const incoming = this.normalizeAbout(payload['about']) ?? {},
            about =
              payload['replace'] === true
                ? incoming
                : { ...((row.aboutJson as Record<string, unknown>) ?? {}), ...incoming };
          stageUpdate(ctx, 'coordProjects', project.id, { aboutJson: about });
          stageProjectEvent(ctx, project.id, 'about', 'update', 'project', project.id, { about }, host.id);
        }
        if (touchesRoster) {
          const roster = this.normalizeRoster(payload['roster_markdown'] ?? payload['markdown'] ?? '');
          stageUpdate(ctx, 'coordProjects', project.id, { rosterMarkdown: roster });
          stageProjectEvent(
            ctx,
            project.id,
            'roster',
            'update',
            'project',
            project.id,
            { roster_markdown: roster },
            host.id,
          );
        }
        return null;
      },
    });
    const updated = (await this.findById(project.id))!;
    wsPublisher.publish('project.updated', { slug, source_host_id: host.id });
    return {
      project: this.buildSummary(updated),
      ...(touchesAbout ? { about: updated.about } : {}),
      ...(touchesRoster ? { roster_markdown: updated.roster_markdown } : {}),
    };
  }

  async listChanges(
    slug: string,
    since: number,
    args: Record<string, unknown> = {},
  ): Promise<unknown> {
    const project = await this.requireProject(slug);
    // `Math.trunc`, not `| 0`: the bitwise form silently wraps a sequence above
    // 2^31, which on a long-lived project would replay the whole log instead of
    // resuming.
    const safeSince = Math.max(0, Math.trunc(Number(since)) || 0);
    const preview = String(args['payloads'] ?? '').toLowerCase() === 'preview';
    if (safeSince >= project.latest_event_seq)
      return { project: project.slug, since: safeSince, latest_seq: project.latest_event_seq, changes: [] };
    const rows = await this.db
      .select()
      .from(coordProjectEvents)
      .where(and(eq(coordProjectEvents.projectId, project.id), gt(coordProjectEvents.seq, safeSince)))
      .orderBy(asc(coordProjectEvents.seq))
      .limit(200);
    const hydrated = rows.map((r) => this.hydrateEvent(r));
    const changes = preview ? hydrated.map((e) => this.toEventPreview(e)) : hydrated;
    return {
      project: project.slug,
      since: safeSince,
      latest_seq: project.latest_event_seq,
      changes,
    };
  }

  async listNotes(slug: string): Promise<unknown> {
    const project = await this.requireProject(slug);
    const rows = await this.fetchNotes(project.id);
    return { project: project.slug, notes: rows };
  }

  async upsertNote(
    slug: string,
    id: number | null,
    payload: Record<string, unknown>,
    host: Host,
  ): Promise<unknown> {
    const normalized = this.normalizeNotePayload(payload);
    const result = await this.content().upsertNote(slug, id, normalized, host.id);
    return { project: result.project, note: this.hydrateNote(result.note) };
  }

  async createTodo(slug: string, payload: Record<string, unknown>, host: Host): Promise<unknown> {
    const { title, detail } = this.normalizeTodoPayload(payload);
    const result = await this.board().todoCreate(slug, { title, detail }, host.id);
    wsPublisher.publish('project.todo.created', {
      slug: result.project,
      todo_id: result.todo.id,
      source_host_id: host.id,
    });
    return result;
  }

  async updateTodo(slug: string, id: number, payload: Record<string, unknown>, host: Host): Promise<unknown> {
    const { title, detail } = this.normalizeTodoPayload(payload);
    const result = await this.board().todoUpdate(slug, id, { title, detail }, host.id);
    wsPublisher.publish('project.todo.updated', {
      slug: result.project,
      todo_id: id,
      source_host_id: host.id,
    });
    return result;
  }

  async setTodoDone(slug: string, id: number, done: boolean, host: Host): Promise<unknown> {
    const result = await this.board().todoSetDone(slug, id, done, host.id);
    wsPublisher.publish('project.todo.updated', {
      slug: result.project,
      todo_id: id,
      done,
      source_host_id: host.id,
    });
    return result;
  }

  async listFiles(slug: string): Promise<unknown> {
    const project = await this.requireProject(slug);
    const files = await this.fetchFiles(project.id);
    return { project: project.slug, files };
  }

  /**
   * Lean file listing: metadata only. This is what an agent should call to find
   * out what a project holds; `listFiles` returns every body and is kept only
   * because existing callers read `content` out of it.
   */
  async listFileSummaries(slug: string): Promise<unknown> {
    const project = await this.requireProject(slug);
    const files = await projectFileSummaries(this.db, project.id, 'recent');
    return { project: project.slug, files };
  }

  async readFile(
    slug: string,
    locator: {
      storedName?: string | null;
      id?: number | null;
      offset?: number | null;
      limit?: number | null;
    },
  ): Promise<{ project: string; file: FileRow & Partial<FileReadWindow> }> {
    const project = await this.requireProject(slug);
    let file: FileRow | null = null;
    if (typeof locator.id === 'number' && Number.isFinite(locator.id) && locator.id > 0) {
      file = await this.fetchFileById(project.id, locator.id);
    } else if (typeof locator.storedName === 'string' && locator.storedName.trim() !== '') {
      const storedName = this.normalizeStoredName(locator.storedName);
      const state = this.snapshot();
      const rows = state
            .table('coordProjectFiles')
            .by('projectId', project.id)
            .filter((r) => r.storedName === storedName)
            .map((r) => ({ ...r, content: this.currentBody(state, 'coordProjectFiles', r.id, 'content') }));
      file = rows[0] ? this.hydrateFile(rows[0]) : null;
    } else {
      throw new ValidationError('Validation failed', {
        extra: { errors: { locator: ['stored_name or id is required'] } },
      });
    }
    if (!file) throw new NotFoundError('Project file not found');

    // Windowing is opt-in: passing neither `offset` nor `limit` returns the whole
    // body exactly as before, so every existing caller is untouched. The contract
    // for the windowed form matches `shared_memory_read` — follow `next_offset`
    // while `truncated` is true — because an agent that has learned one should not
    // have to learn the other.
    const window = this.normalizeReadWindow(locator.offset, locator.limit);
    if (!window) return { project: project.slug, file };

    const total = Buffer.byteLength(file.content, 'utf8');
    const offset = Math.min(window.offset, total);
    const slice = Buffer.from(file.content, 'utf8').subarray(offset, offset + window.limit);
    const nextOffset = offset + slice.length;
    return {
      project: project.slug,
      file: {
        ...file,
        content: slice.toString('utf8'),
        offset,
        next_offset: nextOffset,
        truncated: nextOffset < total,
        size_bytes: total,
      },
    };
  }

  /**
   * `null` when the caller asked for no window at all. `offset` alone is a valid
   * window (read from here to the default page size), which is what makes
   * following `next_offset` work without restating `limit` every call.
   */
  private normalizeReadWindow(
    offsetRaw: unknown,
    limitRaw: unknown,
  ): { offset: number; limit: number } | null {
    const hasOffset = offsetRaw !== undefined && offsetRaw !== null && offsetRaw !== '';
    const hasLimit = limitRaw !== undefined && limitRaw !== null && limitRaw !== '';
    if (!hasOffset && !hasLimit) return null;
    const offset = Math.max(0, Math.trunc(Number(offsetRaw ?? 0)) || 0);
    const rawLimit = Math.trunc(Number(limitRaw ?? FILE_READ_DEFAULT_WINDOW)) || FILE_READ_DEFAULT_WINDOW;
    const limit = Math.min(Math.max(1, rawLimit), FILE_READ_MAX_WINDOW);
    return { offset, limit };
  }

  async upsertFile(slug: string, payload: Record<string, unknown>, host: Host): Promise<unknown> {
    this.normalizeFilePayload(payload);
    const result = await this.content().upsertFile(slug, payload, host.id);
    return result;
  }

  async deleteFile(slug: string, id: number, host: Host): Promise<unknown> {
    return this.content().deleteFile(slug, id, host.id);
  }

  async listFeedback(slug: string): Promise<unknown> {
    const project = await this.requireProject(slug);
    const items = await this.fetchFeedback(project.id);
    return { project: project.slug, feedback: items };
  }

  async createFeedback(slug: string, payload: Record<string, unknown>, host: Host): Promise<unknown> {
    const normalized = this.normalizeFeedbackPayload(payload);
    const result = await this.content().createFeedback(slug, normalized, host.id);
    return { project: result.project, feedback: this.hydrateFeedback(result.feedback) };
  }

  /**
   * Triage a feedback item. `status` is the point: the column has existed since
   * the table did and nothing ever wrote anything but 'open', so the inbox only
   * ever grew.
   */
  async updateFeedback(
    slug: string,
    id: number,
    payload: Record<string, unknown>,
    host: Host,
  ): Promise<unknown> {
    const result = await this.content().updateFeedback(slug, id, payload, host.id);
    return { project: result.project, feedback: this.hydrateFeedback(result.feedback) };
  }

  async deleteNote(slug: string, id: number, host: Host): Promise<unknown> {
    return this.content().deleteNote(slug, id, host.id);
  }

  /**
   * Enumerate a project's memories. Previews by default: this is the entry point
   * a zero-knowledge agent uses to discover what exists, so it must stay cheap
   * enough to always call. Full content is one `getMemory` away.
   */
  async listMemories(slug: string, payload: Record<string, unknown>): Promise<unknown> {
    const project = await this.requireProject(slug);
    const includeContent = this.normalizeBoolFlag(payload['include_content']);
    const limit = this.normalizeMemoryLimit(payload['limit'], MEMORY_LIST_MAX);
    const all = await this.fetchMemories(project.id, !includeContent);
    const page = all.slice(0, limit);
    return {
      project: project.slug,
      count: page.length,
      truncated: all.length > page.length,
      memories: includeContent ? page : page.map((m) => this.toMemoryPreview(m)),
    };
  }

  async getMemory(slug: string, key: string) {
    const project = await this.requireProject(slug);
    const memoryKey = this.normalizeMemoryKey(key);
    const memory = await this.fetchMemoryByKey(project.id, memoryKey);
    return {
      project: project.slug, status: memory ? 'found' : 'missing', id: memoryKey,
      memory: memory && { ...memory, sha256: sha256Hex(memory.content) },
    };
  }

  async replaceMemory(slug: string, payload: Record<string, unknown>, host: Host) {
    const project = await this.requireProject(slug);
    const key = this.normalizeMemoryKey(payload['key']);
    const { old_text: oldText, new_text: newText, expected_sha256: expected } = payload;
    if (typeof oldText !== 'string' || oldText.length === 0 || oldText.length > MEMORY_MAX_CONTENT)
      throw new ValidationError('old_text must be a non-empty string of at most 32,000 characters', { param: 'old_text' });
    if (typeof newText !== 'string' || newText.length > MEMORY_MAX_CONTENT)
      throw new ValidationError('new_text must be a string of at most 32,000 characters', { param: 'new_text' });
    if (typeof expected !== 'string' || !/^[a-f0-9]{64}$/i.test(expected))
      throw new ValidationError('Pass memory.sha256 from project_memory_get as expected_sha256', { param: 'expected_sha256' });

    const prepare = (before: string) => {
      const digest = sha256Hex(before);
      if (digest !== expected.toLowerCase())
        throw new ConflictError('Project memory changed. Read it again before replacing text.', 'project_memory_conflict');
      const first = before.indexOf(oldText);
      if (first === -1 || before.indexOf(oldText, first + 1) !== -1)
        throw new ValidationError(
          first === -1 ? 'old_text does not occur in the project memory' : 'old_text occurs more than once',
          { param: 'old_text' },
        );
      const content = before.slice(0, first) + newText + before.slice(first + oldText.length);
      const status = content === before ? 'unchanged' : 'updated';
      if (status === 'updated') {
        // Validate the new body without trimming away untouched boundary bytes.
        memoryField('content', checkMemoryContent(content));
        if (content.length > MEMORY_MAX_CONTENT)
          throw new ValidationError('Project memory content must be at most 32,000 characters', { param: 'content' });
      }
      return {
        content,
        result: { project: project.slug, id: key, status, replacements: 1, sha256: sha256Hex(content) },
      };
    };
    const event = (row: Pick<typeof coordProjectMemories.$inferSelect, 'id' | 'tags'>, content: string, now: string) => ({
      id: row.id, key, tags: parseTags(row.tags), content_length: content.length,
      preview: content.slice(0, MEMORY_PREVIEW_CHARS), updated_at: now,
    });
    const audit = (tx: ProjectEventTx, content: string, now: string) => persistAuditLog(tx, {
      hostId: host.id, action: 'project.memory.updated',
      details: JSON.stringify({ slug: project.slug, key, content_length: content.length }),
      createdAt: now, engine: null,
    });
    const owner = ownerRuntimeFor(this.db);
    const result = await mutateOwnerState(owner, {
      kind: 'project.memory.replace',
      payload: { projectId: project.id, key },
      prepare: (ctx) => {
        const row = ctx.snapshot.table('coordProjectMemories').by('projectId', project.id)
          .find(memory => memory.memoryKey === key);
        if (!row) throw new NotFoundError('Project memory not found', 'project_memory_not_found');
        const { content, result } = prepare(this.currentBody(ctx.snapshot, 'coordProjectMemories', row.id, 'content'));
        if (result.status === 'updated') {
          const now = nowIso();
          stageUpdate(ctx, 'coordProjectMemories', row.id, { content, sourceHostId: host.id, updatedAt: now });
          stageProjectEvent(ctx, project.id, 'memory', 'update', 'memory', row.id, event(row, content, now), host.id);
          ctx.write(tx => audit(tx, content, now));
        }
        return result;
      },
    }) as ReturnType<typeof prepare>['result'];
    if (result.status === 'updated') wsPublisher.publish('project.memory.updated', { slug: project.slug, key, source_host_id: host.id });
    return result;
  }

  /**
   * Create or update a memory by key. Idempotent: an identical re-store reports
   * `unchanged` and writes nothing.
   *
   * That short-circuit is load-bearing and is a deliberate divergence from
   * McpMemoriesService#store, which reports `unchanged` but still bumps
   * updated_at. Harmless for a host-local store; not here. Every write goes
   * through recordEvent, which bumps latest_event_seq and publishes over WS, so
   * a no-op re-store would spam project_changes and make every other host on
   * every other session re-sync for nothing.
   */
  async upsertMemory(slug: string, payload: Record<string, unknown>, host: Host): Promise<unknown> {
    const project = await this.requireProject(slug);
    const { key, content, metadata, tags } = this.normalizeMemoryPayload(payload);
    const owner = ownerRuntimeFor(this.db);
    let result!: Record<string, unknown>;
    await mutateOwnerState(owner, {
      kind: 'project.memory.upsert',
      payload: { projectId: project.id, key },
      prepare: async (ctx) => {
        const old = ctx.snapshot
          .table('coordProjectMemories')
          .all()
          .find((row) => row.projectId === project.id && row.memoryKey === key);
        const existing = old ? await this.fetchMemoryByKey(project.id, key) : null;
        if (
          existing &&
          existing.content === content &&
          JSON.stringify(sortedLowercase(existing.tags)) === JSON.stringify(sortedLowercase(tags)) &&
          JSON.stringify(sortedAssoc(existing.metadata)) === JSON.stringify(sortedAssoc(metadata))
        ) {
          result = { project: project.slug, status: 'unchanged', id: key, memory: existing };
          return result as Json;
        }
        const now = nowIso(),
          status = old ? 'updated' : 'created',
          values = {
            projectId: project.id,
            memoryKey: key,
            content,
            metadata: metadata ?? null,
            tags: tags.length ? tags : null,
            tagsText: tags.length ? tags.join(' ') : null,
            sourceHostId: host.id,
            createdAt: old?.createdAt ?? now,
            updatedAt: now,
          };
        const finish = (id: number) => {
          const saved = this.hydrateMemory({ ...values, id });
          stageProjectEvent(
            ctx,
            project.id,
            'memory',
            old ? 'update' : 'create',
            'memory',
            id,
            {
              id,
              key,
              tags: saved.tags,
              content_length: content.length,
              preview: content.slice(0, MEMORY_PREVIEW_CHARS),
              updated_at: now,
            },
            host.id,
          );
          result = { project: project.slug, status, id: key, memory: saved };
        };
        if (old) {
          stageUpdate(ctx, 'coordProjectMemories', old.id, values);
          finish(old.id);
        } else
          ctx.write(async (tx) => {
            const inserted = await tx.insert(coordProjectMemories).values(values),
              id = Number(inserted[0].insertId);
            ctx.draft.upsert('coordProjectMemories', { ...values, id });
            finish(id);
          });
        ctx.write(async (tx) =>
          persistAuditLog(tx, {
            hostId: host.id,
            action: 'project.memory.' + status,
            details: JSON.stringify({ slug, key, content_length: content.length, tags: tags.length }),
            createdAt: now,
            engine: null,
          }),
        );
        return () => result as Json;
      },
    });
    if (result.status !== 'unchanged')
      wsPublisher.publish(
        result.status === 'created' ? 'project.memory.created' : 'project.memory.updated',
        { slug, key, source_host_id: host.id },
      );
    return result;
  }

  async deleteMemory(slug: string, key: string, host: Host): Promise<unknown> {
    const project = await this.requireProject(slug);
    const memoryKey = this.normalizeMemoryKey(key);
    const owner = ownerRuntimeFor(this.db);
    let status = 'missing';
    await mutateOwnerState(owner, {
      kind: 'project.memory.delete',
      payload: { projectId: project.id, key: memoryKey },
      prepare: (ctx) => {
        const row = ctx.snapshot
          .table('coordProjectMemories')
          .all()
          .find((row) => row.projectId === project.id && row.memoryKey === memoryKey);
        if (row) {
          status = 'deleted';
          stageDelete(ctx, 'coordProjectMemories', row.id);
          stageProjectEvent(
            ctx,
            project.id,
            'memory',
            'delete',
            'memory',
            row.id,
            { id: row.id, key: memoryKey },
            host.id,
          );
        }
        ctx.write(async (tx) =>
          persistAuditLog(tx, {
            hostId: host.id,
            action: 'project.memory.delete',
            details: JSON.stringify({ slug, key: memoryKey, status }),
            createdAt: nowIso(),
            engine: null,
          }),
        );
        return { status };
      },
    });
    if (status === 'deleted')
      wsPublisher.publish('project.memory.deleted', { slug, key: memoryKey, source_host_id: host.id });
    return { project: project.slug, status, id: memoryKey };
  }

  /**
   * Word search within one project, with optional AND tag filtering.
   *
   * An empty query is valid and returns a recency-ordered listing -- the
   * tool schema deliberately does not mark `query` required, unlike memory_search.
   */
  async searchMemories(slug: string, payload: Record<string, unknown>): Promise<unknown> {
    const project = await this.requireProject(slug);
    const query = String(payload['query'] ?? payload['q'] ?? '').trim();
    const limit = this.normalizeMemoryLimit(payload['limit'], 100, 20);
    const tags = this.normalizeMemoryTags(payload['tags']);
    const searchTags = sortedLowercase(tags);

    const state = this.snapshot();
    const matches = searchOwnedMemories(state, 'coordProjectMemories', project.id, query, searchTags)
      .slice(0, limit)
      .map((row) => ({ ...this.hydrateMemory(row), score: query ? row.score : null }));
    return { project: project.slug, query, limit, count: matches.length, matches };
  }

  async findBySlug(slug: string, includeArchived = false): Promise<ProjectRow | null> {
    const state = this.snapshot();
    const row = state
      .table('coordProjects')
      .all()
      .find((row) => row.slug === slug && (includeArchived || !row.archivedAt));
    return row ? this.hydrateProject(row) : null;
  }

  async findById(id: number): Promise<ProjectRow | null> {
    const state = this.snapshot();
    const row = state.table('coordProjects').get(id);
    return row ? this.hydrateProject(row) : null;
  }

  /**
   * The board this service's todo methods write through, built on first use.
   *
   * It is constructed here rather than injected so that no construction site or
   * test has to learn that todos moved: `new HostProjectsService(db)` still
   * means the same thing. `this` escaping into it is deliberate and safe — the
   * board only calls back into `requireProject` and `_recordEventTx`, and never
   * during construction.
   *
   * It DOES carry a settings service, despite `project_todo_*` not being gated
   * by the board module flag. Those methods never consult it — they go through
   * `withBoard`, which does not check — so passing one gates nothing that was
   * ungated before. What it fixes is `getEnabled()`, which returns false when
   * there is no settings service: `project_summary` embeds the board, and
   * without this it reported `status: "disabled"` on every fleet, including the
   * ones with the board switched on.
   */
  private board(): ProjectBoardService {
    this.boardService ??= new ProjectBoardService({
      db: this.db,
      projects: this,
      settings: new SettingsService(this.db),
      freshSeconds: this.options.presenceFreshSeconds,
    });
    return this.boardService;
  }
  private boardService: ProjectBoardService | null = null;

  /**
   * Archiving is a visibility state, not a tombstone: an archived project drops
   * out of `project_list`, the board sweep and the MCP resource catalogue, but
   * stays fully readable and writable by explicit slug. A mail migration that
   * shipped is exactly the thing somebody comes back to read six months later,
   * and `deleteBySlug` already exists for actually getting rid of one.
   *
   * `createProject` checks for duplicates with `includeArchived: true`, so an
   * archived slug still cannot be taken by a new project.
   */
  async requireProject(slug: string): Promise<ProjectRow> {
    const normalized = this.normalizeSlug(slug);
    const found = await this.findBySlug(normalized, true);
    if (!found) throw new NotFoundError('Project not found');
    return found;
  }

  private async buildDetail(project: ProjectRow) {
    const [notes, todos, files, feedback, memories, recent] = await Promise.all([
      this.fetchNotes(project.id),
      this.fetchTodos(project.id),
      this.fetchFiles(project.id),
      this.fetchFeedback(project.id),
      this.fetchMemories(project.id),
      this.fetchRecentEvents(project.id, 20),
    ]);
    return {
      project: {
        slug: project.slug,
        about: project.about,
        roster_markdown: project.roster_markdown ?? '',
        latest_seq: project.latest_event_seq,
        created_at: project.created_at,
        updated_at: project.updated_at,
        counts: {
          notes: notes.length,
          open_todos: todos.filter((t) => !t.done).length,
          done_todos: todos.filter((t) => t.done).length,
          files: files.length,
          feedback: feedback.length,
          memories: memories.length,
        },
      },
      notes,
      todos,
      files,
      feedback,
      memories,
      recent_changes: recent,
    };
  }

  private async fetchNotes(projectId: number, preview = false): Promise<NoteRow[]> {
    const state = this.snapshot();
    return [...state.table('coordProjectNotes').all()]
        .filter((r) => r.projectId === projectId)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id - a.id)
        .map((r) => ({
          ...this.hydrateNote({
            ...r,
            body: preview ? r.bodyPreview : this.currentBody(state, 'coordProjectNotes', r.id, 'body'),
          }),
          body_length: r.bodyLength,
        }));
  }

  private async fetchTodos(projectId: number): Promise<TodoRow[]> {
    return await this.board().todoRowsFor(projectId);
  }

  private currentBody(
    state: import('../control-plane/state/store.js').OwnerStateSnapshot,
    table: 'coordProjectFiles' | 'coordProjectNotes' | 'coordProjectMemories' | 'coordProjectFeedback',
    id: number,
    field: string,
  ): string {
    const body = state.content(table, id, field);
    if (typeof body !== 'string') throw new Error('Current project content missing from owner state');
    return body;
  }
  private async fetchFiles(projectId: number): Promise<FileRow[]> {
    const state = this.snapshot();
    return state
        .table('coordProjectFiles')
        .by('projectId', projectId)
        .slice()
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id - a.id)
        .map((row) =>
          this.hydrateFile({
            ...row,
            content: this.currentBody(state, 'coordProjectFiles', row.id, 'content'),
          }),
        );
  }



  private async fetchFileById(projectId: number, id: number): Promise<FileRow | null> {
    const state = this.snapshot();
    const row = state.table('coordProjectFiles').get(id);
    return row?.projectId === projectId
      ? this.hydrateFile({ ...row, content: this.currentBody(state, 'coordProjectFiles', id, 'content') })
      : null;
  }

  private async fetchFeedback(projectId: number, metadataOnly = false): Promise<FeedbackRow[]> {
    const state = this.snapshot();
    return state
        .table('coordProjectFeedback')
        .by('projectId', projectId)
        .map((r) =>
          this.hydrateFeedback({
            ...r,
            body: metadataOnly ? '' : this.currentBody(state, 'coordProjectFeedback', r.id, 'body'),
          }),
        );
  }

  private async fetchMemories(projectId: number, preview = false): Promise<MemoryRow[]> {
    const state = this.snapshot();
    return [...state.table('coordProjectMemories').all()]
        .filter((r) => r.projectId === projectId)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id - a.id)
        .map((r) => ({
          ...this.hydrateMemory({
            ...r,
            content: preview
              ? r.contentPreview
              : this.currentBody(state, 'coordProjectMemories', r.id, 'content'),
          }),
          content_length: r.contentLength,
        }));
  }

  private async fetchMemoryByKey(projectId: number, key: string): Promise<MemoryRow | null> {
    const state = this.snapshot();
    const row = state
      .table('coordProjectMemories')
      .by('projectId', projectId)
      .find((r) => r.memoryKey === key);
    return row
      ? this.hydrateMemory({
          ...row,
          content: this.currentBody(state, 'coordProjectMemories', row.id, 'content'),
        })
      : null;
  }

  private async fetchRecentEvents(projectId: number, limit: number, preview = false): Promise<EventRow[]> {
    const state = this.snapshot();
    if (preview)
      return (state.table('coordProjects').get(projectId)?.recentEvents ?? [])
        .slice(0, limit)
        .map((row) => this.hydrateEvent(row));
    const rows = await this.db
      .select()
      .from(coordProjectEvents)
      .where(eq(coordProjectEvents.projectId, projectId))
      .orderBy(desc(coordProjectEvents.seq))
      .limit(limit);
    return rows.map((r) => this.hydrateEvent(r));
  }

  private hydrateProject(row: typeof coordProjects.$inferSelect): ProjectRow {
    return {
      id: Number(row.id),
      slug: row.slug,
      about: (row.aboutJson as Record<string, unknown> | null) ?? null,
      roster_markdown: row.rosterMarkdown ?? '',
      latest_event_seq: Number(row.latestEventSeq ?? 0),
      created_at: row.createdAt,
      updated_at: row.updatedAt,
      archived_at: row.archivedAt ?? null,
    };
  }

  private hydrateNote(row: typeof coordProjectNotes.$inferSelect): NoteRow {
    return {
      id: Number(row.id),
      project_id: Number(row.projectId),
      header: row.header,
      body: row.body,
      source_host_id: row.sourceHostId ?? null,
      created_at: row.createdAt,
      updated_at: row.updatedAt,
    };
  }

  private hydrateFile(row: typeof coordProjectFiles.$inferSelect): FileRow {
    const content = row.content ?? '';
    const encoding = row.contentEncoding ?? 'utf8';
    return {
      id: Number(row.id),
      project_id: Number(row.projectId),
      stored_name: row.storedName,
      description: row.description ?? null,
      content,
      content_encoding: encoding,
      content_sha256: row.contentSha256,
      mime_type: row.mimeType ?? null,
      size_bytes: decodedByteLength(content, encoding),
      source_host_id: row.sourceHostId ?? null,
      created_at: row.createdAt,
      updated_at: row.updatedAt,
    };
  }

  private hydrateFeedback(row: typeof coordProjectFeedback.$inferSelect): FeedbackRow {
    return {
      id: Number(row.id),
      project_id: Number(row.projectId),
      type: row.type,
      title: row.title,
      body: row.body,
      status: row.status,
      source_host_id: row.sourceHostId ?? null,
      created_at: row.createdAt,
      updated_at: row.updatedAt,
    };
  }

  private hydrateMemory(row: typeof coordProjectMemories.$inferSelect): MemoryRow {
    return {
      id: Number(row.id),
      project_id: Number(row.projectId),
      key: row.memoryKey,
      content: row.content ?? '',
      metadata: (row.metadata as Record<string, unknown> | null) ?? null,
      tags: parseTags(row.tags),
      source_host_id: row.sourceHostId ?? null,
      created_at: row.createdAt,
      updated_at: row.updatedAt,
    };
  }

  private optionalArg(args: Record<string, unknown>, key: string): string | null {
    const value = args[key];
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
  }

  private preview(text: string): { preview: string; content_length: number } {
    return {
      preview: text.length > MEMORY_PREVIEW_CHARS ? text.slice(0, MEMORY_PREVIEW_CHARS) : text,
      content_length: text.length,
    };
  }

  private toNotePreview(row: NoteRow): Record<string, unknown> {
    const { body, body_length, ...rest } = row;
    return { ...rest, ...this.preview(body ?? ''), content_length: body_length ?? body.length };
  }

  /**
   * Event payloads are mostly metadata already — file and memory events carry a
   * sha and a preview. Note and card events are the exception: they inline the
   * whole body, which is how twenty events came to weigh a hundred kilobytes.
   * This trims exactly those fields and leaves every other payload alone.
   */
  private toEventPreview(row: EventRow): EventRow {
    const payload = row.payload;
    if (!payload || typeof payload !== 'object') return row;
    const trimmed: Record<string, unknown> = { ...payload };
    let touched = false;
    for (const key of ['body', 'detail', 'content', 'note', 'roster_markdown']) {
      const value = trimmed[key];
      if (typeof value === 'string' && value.length > MEMORY_PREVIEW_CHARS) {
        const { preview, content_length } = this.preview(value);
        trimmed[key] = preview;
        trimmed[`${key}_length`] = content_length;
        touched = true;
      }
    }
    return touched ? { ...row, payload: trimmed } : row;
  }

  private toMemoryPreview(row: MemoryRow): MemoryPreviewRow {
    const { content, content_length, ...rest } = row;
    return {
      ...rest,
      content_length: content_length ?? content.length,
      preview: content.slice(0, MEMORY_PREVIEW_CHARS),
    };
  }

  private hydrateEvent(row: typeof coordProjectEvents.$inferSelect): EventRow {
    return {
      seq: Number(row.seq),
      project_id: Number(row.projectId),
      event_type: row.eventType,
      action: row.action,
      entity_type: row.entityType ?? null,
      entity_id: row.entityId ?? null,
      payload: (row.payloadJson as Record<string, unknown> | null) ?? null,
      source_host_id: row.sourceHostId ?? null,
      created_at: row.createdAt,
    };
  }

  buildSummary(project: ProjectRow): ProjectSummary {
    const about = (project.about ?? {}) as Record<string, unknown>;
    const slug = project.slug;
    return {
      slug,
      title: this.optString(about['title']) ?? slug,
      name: this.optString(about['name']) ?? slug,
      description: this.optString(about['description']) ?? '',
      about: project.about,
      latest_seq: project.latest_event_seq,
      created_at: project.created_at,
      updated_at: project.updated_at,
      // Without this an `include_archived` listing is a mixed list the caller
      // cannot tell apart, which is worse than not offering the flag.
      archived_at: project.archived_at,
    };
  }

  normalizeSlug(value: unknown): string {
    const slug = String(value ?? '').trim();
    if (slug === '')
      throw new ValidationError('Validation failed', { extra: { errors: { slug: ['slug is required'] } } });
    if (!SLUG_RE.test(slug)) {
      throw new ValidationError('Validation failed', {
        extra: { errors: { slug: ['slug must match /^[A-Za-z0-9][A-Za-z0-9_-]*$/'] } },
      });
    }
    return slug;
  }

  normalizeAbout(value: unknown): Record<string, unknown> | null {
    if (value === null || value === undefined) return null;
    if (typeof value !== 'object' || Array.isArray(value)) {
      throw new ValidationError('Validation failed', {
        extra: { errors: { about: ['about must be an object'] } },
      });
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (!k.trim()) continue;
      if (v === null || typeof v === 'boolean' || typeof v === 'number') {
        out[k] = v;
      } else if (typeof v === 'string') {
        out[k] = v.trim();
      } else if (typeof v === 'object') {
        out[k] = v;
      }
    }
    return Object.keys(out).length === 0 ? null : out;
  }

  normalizeRoster(value: unknown): string {
    const text = String(value ?? '').trim();
    if (text.length > 65535) {
      throw new ValidationError('Validation failed', {
        extra: { errors: { roster_markdown: ['roster_markdown must be 65535 characters or fewer'] } },
      });
    }
    return text;
  }

  normalizeNotePayload(payload: Record<string, unknown>): { header: string; body: string } {
    const header = String(payload['header'] ?? '').trim();
    const body = String(payload['body'] ?? '').trim();
    const errors: Record<string, string[]> = {};
    if (!header) errors['header'] = ['header is required'];
    if (!body) errors['body'] = ['body is required'];
    if (Object.keys(errors).length) throw new ValidationError('Validation failed', { extra: { errors } });
    return { header, body };
  }

  normalizeTodoPayload(payload: Record<string, unknown>): { title: string; detail: string } {
    const title = String(payload['title'] ?? '').trim();
    const detail = String(payload['detail'] ?? '').trim();
    if (!title)
      throw new ValidationError('Validation failed', { extra: { errors: { title: ['title is required'] } } });
    return { title, detail };
  }

  normalizeFilePayload(payload: Record<string, unknown>): {
    storedName: string;
    description: string | null;
    content: string;
    mimeType: string | null;
    encoding: ProjectFileEncoding;
    sha256: string;
  } {
    const rawName = payload['stored_name'] ?? payload['name'] ?? '';
    const storedName = this.normalizeStoredName(rawName);
    const content = payload['content'] ?? payload['text'];
    if (!hasProjectFileBody(content, payload['encoding']))
      throw new ValidationError('Validation failed', {
        extra: { errors: { content: ['content is required'] } },
      });
    const accepted = acceptFileBody(content, payload['encoding']);
    if (!accepted.ok) {
      throw new ValidationError('Validation failed', {
        extra: { errors: { [accepted.error.field]: [accepted.error.message] } },
      });
    }
    return {
      storedName,
      description: this.optString(payload['description']),
      content: accepted.value.body,
      // An explicit mime type always wins; inference only fills a gap the
      // caller left, which is most of them.
      mimeType: this.optString(payload['mime_type']) ?? inferMimeType(storedName),
      encoding: accepted.value.encoding,
      sha256: accepted.value.sha256,
    };
  }

  normalizeStoredName(value: unknown): string {
    const name = String(value ?? '').trim();
    if (!name)
      throw new ValidationError('Validation failed', {
        extra: { errors: { stored_name: ['stored_name is required'] } },
      });
    if (!STORED_NAME_RE.test(name))
      throw new ValidationError('Validation failed', {
        extra: { errors: { stored_name: ['stored_name is invalid'] } },
      });
    const normalized = name.replaceAll('\\', '/').replace(/\/+/g, '/');
    const segments = normalized.split('/').filter((s) => s !== '');
    if (segments.length === 0)
      throw new ValidationError('Validation failed', {
        extra: { errors: { stored_name: ['stored_name is invalid'] } },
      });
    for (const seg of segments) {
      if (seg === '.' || seg === '..') {
        throw new ValidationError('Validation failed', {
          extra: { errors: { stored_name: ['stored_name cannot contain dot segments'] } },
        });
      }
    }
    const joined = segments.join('/');
    if (storedNameTooLong(joined)) {
      throw new ValidationError('Validation failed', {
        extra: { errors: { stored_name: [STORED_NAME_TOO_LONG_MESSAGE] } },
      });
    }
    return joined;
  }

  normalizeMemoryPayload(payload: Record<string, unknown>): {
    key: string;
    content: string;
    metadata: Record<string, unknown> | null;
    tags: string[];
  } {
    // `key` is required and never auto-generated, unlike memory_store's UUID
    // fallback: a project memory is a named slot other agents address
    // deliberately, and a UUID key is unaddressable garbage in a shared
    // namespace. "Just dump text somewhere" is what project notes are for.
    const key = this.normalizeMemoryKey(payload['key'] ?? payload['id'] ?? payload['memory_id']);
    const content = memoryField('content', checkMemoryContent(payload['content'] ?? payload['text']));
    return {
      key,
      content,
      metadata: this.normalizeMemoryMetadata(payload['metadata']),
      tags: this.normalizeMemoryTags(payload['tags']),
    };
  }

  // The rules live in memory-validation.ts, shared with host memory and the
  // admin console; these adapters throw the first failing field.
  normalizeMemoryKey(value: unknown): string {
    return memoryField('key', checkMemoryKey(value, 'key', 'project'))!;
  }

  normalizeMemoryMetadata(value: unknown): Record<string, unknown> | null {
    return memoryField('metadata', checkMemoryMetadata(value));
  }

  normalizeMemoryTags(value: unknown): string[] {
    return memoryField('tags', checkMemoryTags(value));
  }

  /** REST GETs deliver flags as query strings; MCP tools deliver real booleans. */
  private normalizeBoolFlag(value: unknown): boolean {
    if (typeof value === 'boolean') return value;
    if (typeof value === 'number') return value === 1;
    if (typeof value !== 'string') return false;
    const v = value.trim().toLowerCase();
    return v === 'true' || v === '1' || v === 'yes';
  }

  private normalizeMemoryLimit(value: unknown, max: number, fallback = max): number {
    let limit = fallback;
    if (typeof value === 'number' && Number.isFinite(value)) limit = Math.trunc(value);
    else if (typeof value === 'string' && /^\d+$/.test(value.trim()))
      limit = Number.parseInt(value.trim(), 10);
    if (limit < 1) limit = 1;
    if (limit > max) limit = max;
    return limit;
  }

  normalizeFeedbackPayload(payload: Record<string, unknown>): { type: string; title: string; body: string } {
    const type = String(payload['type'] ?? 'feature')
      .trim()
      .toLowerCase();
    const title = String(payload['title'] ?? '').trim();
    const body = String(payload['body'] ?? '').trim();
    const errors: Record<string, string[]> = {};
    if (!isProjectFeedbackType(type)) errors['type'] = [`type must be one of: ${projectFeedbackTypeList()}`];
    if (!title) errors['title'] = ['title is required'];
    if (!body) errors['body'] = ['body is required'];
    if (Object.keys(errors).length) throw new ValidationError('Validation failed', { extra: { errors } });
    return { type, title, body };
  }

  private optString(v: unknown): string | null {
    if (v === null || v === undefined) return null;
    if (typeof v !== 'string' && typeof v !== 'number') return null;
    const s = String(v).trim();
    return s === '' ? null : s;
  }
}
