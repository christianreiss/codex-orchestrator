import { projectFileSummaries } from './project-file-summaries.js';
import { persistAuditLog } from './audit-log.js';
import {
  ownerRuntimeFor,
  mutateOwnerState,
  type OwnerMutationContext,
} from '../control-plane/state/runtime.js';
import { stageUpdate, stageDelete } from '../control-plane/state/rows.js';
import { stageProjectEvent } from '../control-plane/state/projects.js';
import type { Json } from '../control-plane/commands.js';
/**
 * Sub-resource handlers for a project: notes, todos, files, feedback.
 * Each method:
 *  - resolves the parent project by slug,
 *  - mutates the child row,
 *  - writes a `coord_project_events` audit row BEFORE publishing the WS event,
 *  - returns a snake_cased payload, the shape host and admin clients already read.
 */
import { and, eq } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import {
  coordProjectFeedback,
  coordProjectFiles,
  coordProjectNotes,
} from '../db/schema.js';
import { ConflictError, NotFoundError } from '../http/errors.js';
import { nowIso } from '../util/timestamp.js';
import { wsPublisher } from '../ws/publisher.js';
import { ProjectsService, formatFile, type ProjectFileView } from './projects.js';
import {
  checkProjectFeedback,
  checkProjectFeedbackPatch,
  checkProjectFile,
  checkProjectNote,
  consoleValue,
} from './project-rules.js';

/** Notes and feedback go out as they are stored; the clients read their times as `created_at` and `updated_at`. */
type Timed<T> = T & { created_at: string; updated_at: string };
const timed = <T extends { createdAt: string; updatedAt: string }>(row: T): Timed<T> => ({
  ...row,
  created_at: row.createdAt,
  updated_at: row.updatedAt,
});

export class ProjectContentService {
  private event(
    ctx: OwnerMutationContext,
    projectId: number,
    eventType: string,
    action: string,
    entityType: string | null,
    entityId: number | string | null,
    payload: Record<string, unknown> | null,
    hostId: number | null,
  ) {
    const event = stageProjectEvent(ctx, projectId, eventType, action, entityType, entityId, payload, hostId);
    if (hostId !== null)
      ctx.write(async (tx) =>
        persistAuditLog(tx, {
          hostId,
          action: 'project.' + eventType + '.' + action,
          details: JSON.stringify({ project_id: projectId, entity_id: entityId, ...payload }),
          createdAt: nowIso(),
          engine: null,
        }),
      );
    return event;
  }

  constructor(
    private readonly db: Database,
    private readonly projects: ProjectsService,
  ) {}

  private currentBody(
    state: import('../control-plane/state/store.js').OwnerStateSnapshot,
    table: 'coordProjectNotes' | 'coordProjectFiles' | 'coordProjectFeedback',
    id: number,
  ): string {
    const body = state.content(table, id, table === 'coordProjectFiles' ? 'content' : 'body');
    if (typeof body !== 'string') throw new Error('Current project body missing');
    return body;
  }

  // ── notes ────────────────────────────────────────────────────────────────

  async listNotes(
    slug: string,
  ): Promise<{ project: string; notes: Timed<typeof coordProjectNotes.$inferSelect>[] }> {
    const project = await this.projects._resolveProject(slug);
    const state = ownerRuntimeFor(this.db).state.snapshot();
    const notes = state
          .table('coordProjectNotes')
          .by('projectId', project.id)
          .slice()
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
          .map((row) => timed({ ...row, body: this.currentBody(state, 'coordProjectNotes', row.id) }));
    return { project: project.slug, notes };
  }

  async upsertNote(
    slug: string,
    id: number | null,
    payload: Record<string, unknown>,
    sourceHostId: number | null = null,
  ): Promise<{ project: string; note: Timed<typeof coordProjectNotes.$inferSelect> }> {
    const project = await this.projects._resolveProject(slug);
    const { header, body } = consoleValue(checkProjectNote(payload));
    const nowTs = nowIso();
    const owner = ownerRuntimeFor(this.db);
    let note!: typeof coordProjectNotes.$inferSelect;
    await mutateOwnerState(owner, {
      kind: 'project.note.upsert',
      payload: { projectId: project.id, id, header },
      prepare: (ctx) => {
        if (!ctx.snapshot.table('coordProjects').has(project.id))
          throw new NotFoundError('Project not found');
        const old = id === null ? null : ctx.snapshot.table('coordProjectNotes').get(id);
        if (id !== null && old?.projectId !== project.id)
          throw new NotFoundError('Note not found', 'note_not_found');
        // An editor names the state it read. Left out, a write replaces what is there: agents rely on that.
        const expected = payload['expected_updated_at'];
        if (old && expected != null && expected !== old.updatedAt)
          throw new ConflictError('The note changed since it was read', 'project_note_conflict', { updated_at: old.updatedAt });
        const values = {
          projectId: project.id,
          header,
          body,
          sourceHostId,
          createdAt: old?.createdAt ?? nowTs,
          updatedAt: nowTs,
        };
        if (old) {
          note = { ...values, id: old.id };
          stageUpdate(ctx, 'coordProjectNotes', old.id, { header, body, sourceHostId, updatedAt: nowTs });
          this.event(ctx, project.id, 'note', 'update', 'note', old.id, { header, body }, sourceHostId);
        } else
          ctx.write(async (tx) => {
            const inserted = await tx.insert(coordProjectNotes).values(values);
            note = { ...values, id: Number(inserted[0].insertId) };
            ctx.draft.upsert('coordProjectNotes', note);
            this.event(ctx, project.id, 'note', 'create', 'note', note.id, { header, body }, sourceHostId);
          });
        return () => ({ project: project.slug, note }) as unknown as Json;
      },
    });
    wsPublisher.publish(id === null ? 'project.note.created' : 'project.note.updated', {
      slug: project.slug,
      note_id: note.id,
    });
    wsPublisher.publish('project.changed', { slug: project.slug });
    return { project: project.slug, note: timed(note) };
  }

  async deleteNote(
    slug: string,
    id: number,
    sourceHostId: number | null = null,
  ): Promise<{ project: string; deleted: number }> {
    const project = await this.projects._resolveProject(slug);
    const owner = ownerRuntimeFor(this.db);
    await mutateOwnerState(owner, {
      kind: 'project.note.delete',
      payload: { projectId: project.id, id },
      prepare: (ctx) => {
        const old = ctx.snapshot.table('coordProjectNotes').get(id);
        if (old?.projectId !== project.id) throw new NotFoundError('Note not found', 'note_not_found');
        stageDelete(ctx, 'coordProjectNotes', id);
        this.event(ctx, project.id, 'note', 'delete', 'note', id, { id }, sourceHostId);
        return { deleted: id };
      },
    });
    wsPublisher.publish('project.note.deleted', { slug: project.slug, note_id: id });
    wsPublisher.publish('project.changed', { slug: project.slug });
    return { project: project.slug, deleted: id };
  }

  // ── todos ────────────────────────────────────────────────────────────────

  // ── files ────────────────────────────────────────────────────────────────

  async listFileMetadata(slug: string) {
    const project = await this.projects._resolveProject(slug);
    const files = await projectFileSummaries(this.db, project.id, 'name');
    return {
      project: project.slug,
      files: files.map(({ project_id: _projectId, source_host_id: _sourceHostId, ...metadata }) => metadata),
    };
  }

  async listFiles(slug: string): Promise<{ project: string; files: ProjectFileView[] }> {
    const project = await this.projects._resolveProject(slug);
    const state = ownerRuntimeFor(this.db).state.snapshot();
    const rows = state
          .table('coordProjectFiles')
          .by('projectId', project.id)
          .slice()
          .sort((a, b) => a.storedName.localeCompare(b.storedName))
          .map((row) => ({ ...row, content: this.currentBody(state, 'coordProjectFiles', row.id) }));
    return { project: project.slug, files: rows.map(formatFile) };
  }

  async upsertFile(
    slug: string,
    payload: Record<string, unknown>,
    sourceHostId: number | null = null,
  ): Promise<{ project: string; file: ProjectFileView }> {
    const project = await this.projects._resolveProject(slug);
    const { storedName, description, content, mimeType, encoding, sha256: sha } = consoleValue(checkProjectFile(payload), {
      exposeParam: true,
    });
    const nowTs = nowIso();
    const owner = ownerRuntimeFor(this.db);
    let saved!: typeof coordProjectFiles.$inferSelect;
    let action = 'create';
    await mutateOwnerState(owner, {
      kind: 'project.file.upsert',
      payload: { projectId: project.id, storedName, sha },
      prepare: (ctx) => {
        if (!ctx.snapshot.table('coordProjects').has(project.id))
          throw new NotFoundError('Project not found');
        const old = ctx.snapshot
          .table('coordProjectFiles')
          .all()
          .find((row) => row.projectId === project.id && row.storedName === storedName);
        // As with a note, only a write that names what it read can come too late.
        const expected = payload['expected_sha256'];
        if (expected != null && !old)
          throw new NotFoundError('The file was deleted since it was read', 'project_file_not_found');
        if (expected != null && expected !== old?.contentSha256)
          throw new ConflictError('The file changed since it was read', 'project_file_conflict', {
            content_sha256: old?.contentSha256,
            updated_at: old?.updatedAt,
          });
        const values = {
          projectId: project.id,
          storedName,
          description,
          content,
          contentEncoding: encoding,
          contentSha256: sha,
          mimeType,
          sourceHostId,
          createdAt: old?.createdAt ?? nowTs,
          updatedAt: nowTs,
        };
        const audit = { stored_name: storedName, description, content_sha256: sha, mime_type: mimeType };
        if (old) {
          action = 'update';
          saved = { ...values, id: old.id };
          stageUpdate(ctx, 'coordProjectFiles', old.id, values);
          this.event(ctx, project.id, 'file', 'update', 'file', old.id, audit, sourceHostId);
        } else
          ctx.write(async (tx) => {
            const ids = await tx.insert(coordProjectFiles).values(values);
            saved = { ...values, id: Number(ids[0].insertId) };
            ctx.draft.upsert('coordProjectFiles', saved);
            this.event(ctx, project.id, 'file', 'create', 'file', saved.id, audit, sourceHostId);
          });
        return () => ({ id: saved.id });
      },
    });
    wsPublisher.publish(action === 'create' ? 'project.file.upserted' : 'project.file.updated', {
      slug: project.slug,
      file_id: saved.id,
      stored_name: storedName,
    });
    wsPublisher.publish('project.changed', { slug: project.slug });
    return { project: project.slug, file: formatFile(saved) };
  }

  /**
   * One file, body included. The console's files page used to read `content`
   * out of the full listing, which meant fetching every body to edit one.
   */
  async readFile(slug: string, id: number): Promise<{ project: string; file: ProjectFileView }> {
    const project = await this.projects._resolveProject(slug);
    const rows = await this.db
      .select()
      .from(coordProjectFiles)
      .where(and(eq(coordProjectFiles.projectId, project.id), eq(coordProjectFiles.id, id)))
      .limit(1);
    if (!rows[0]) throw new NotFoundError('Project file not found');
    return { project: project.slug, file: formatFile(rows[0]) };
  }

  async deleteFile(
    slug: string,
    id: number,
    sourceHostId: number | null = null,
  ): Promise<{ project: string; deleted: number }> {
    const project = await this.projects._resolveProject(slug);
    const owner = ownerRuntimeFor(this.db);
    let storedName = '';
    await mutateOwnerState(owner, {
      kind: 'project.file.delete',
      payload: { projectId: project.id, id },
      prepare: (ctx) => {
        const old = ctx.snapshot.table('coordProjectFiles').get(id);
        if (old?.projectId !== project.id)
          throw new NotFoundError('Project file not found', 'project_file_not_found');
        storedName = old.storedName;
        stageDelete(ctx, 'coordProjectFiles', id);
        this.event(
          ctx,
          project.id,
          'file',
          'delete',
          'file',
          id,
          { id, stored_name: storedName },
          sourceHostId,
        );
        return { deleted: id };
      },
    });
    wsPublisher.publish('project.file.deleted', {
      slug: project.slug,
      file_id: id,
      stored_name: storedName,
    });
    wsPublisher.publish('project.changed', { slug: project.slug });
    return { project: project.slug, deleted: id };
  }

  // ── feedback ─────────────────────────────────────────────────────────────

  async listFeedback(
    slug: string,
  ): Promise<{ project: string; feedback: Timed<typeof coordProjectFeedback.$inferSelect>[] }> {
    const state = ownerRuntimeFor(this.db).state.snapshot();
    const project = await this.projects._resolveProject(slug);
    const feedback = state
      .table('coordProjectFeedback')
      .all()
      .filter((row) => row.projectId === project.id)
      .slice()
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map((row) => timed({ ...row, body: this.currentBody(state, 'coordProjectFeedback', row.id) }));
    return { project: project.slug, feedback };
  }

  /**
   * Triage an existing item. `status` had a default and no writer, so the
   * console could file feedback and never close it.
   */
  async updateFeedback(
    slug: string,
    id: number,
    payload: Record<string, unknown>,
    sourceHostId: number | null = null,
  ): Promise<{ project: string; feedback: Timed<typeof coordProjectFeedback.$inferSelect> }> {
    const project = await this.projects._resolveProject(slug);
    const runtime = ownerRuntimeFor(this.db);
    runtime.assertOwner();
    const existing = runtime.state
          .snapshot()
          .table('coordProjectFeedback')
          .all()
          .filter((row) => row.projectId === project.id && row.id === id);
    if (!existing[0]) throw new NotFoundError('Project feedback not found');

    const patch = consoleValue(checkProjectFeedbackPatch(payload));

    const nowTs = nowIso();
    const owner = ownerRuntimeFor(this.db);
    let feedback!: typeof coordProjectFeedback.$inferSelect;
    await mutateOwnerState(owner, {
      kind: 'project.feedback.update',
      payload: { projectId: project.id, id },
      prepare: async (ctx) => {
        const current = ctx.snapshot.table('coordProjectFeedback').get(id);
        if (current?.projectId !== project.id) throw new NotFoundError('Project feedback not found');
        const full = { ...current, body: this.currentBody(ctx.snapshot, 'coordProjectFeedback', id) };
        feedback = { ...full, ...patch, updatedAt: nowTs } as typeof coordProjectFeedback.$inferSelect;
        stageUpdate(ctx, 'coordProjectFeedback', id, { ...patch, updatedAt: nowTs });
        this.event(ctx, project.id, 'feedback', 'update', 'feedback', id, feedback, sourceHostId);
        return () => ({ project: project.slug, feedback }) as unknown as Json;
      },
    });
    wsPublisher.publish('project.feedback.updated', { slug: project.slug, feedback_id: id });
    wsPublisher.publish('project.changed', { slug: project.slug });
    return { project: project.slug, feedback: timed(feedback) };
  }

  async createFeedback(
    slug: string,
    payload: Record<string, unknown>,
    sourceHostId: number | null = null,
  ): Promise<{ project: string; feedback: Timed<typeof coordProjectFeedback.$inferSelect> }> {
    const project = await this.projects._resolveProject(slug);
    const { type, title, body } = consoleValue(checkProjectFeedback(payload));
    const nowTs = nowIso();
    const owner = ownerRuntimeFor(this.db);
    let feedback!: typeof coordProjectFeedback.$inferSelect;
    await mutateOwnerState(owner, {
      kind: 'project.feedback.create',
      payload: { projectId: project.id, type, title },
      prepare: (ctx) => {
        if (!ctx.snapshot.table('coordProjects').has(project.id))
          throw new NotFoundError('Project not found');
        const values = {
          projectId: project.id,
          type,
          title,
          body,
          status: 'open',
          sourceHostId,
          createdAt: nowTs,
          updatedAt: nowTs,
        };
        ctx.write(async (tx) => {
          const ids = await tx.insert(coordProjectFeedback).values(values);
          feedback = { ...values, id: Number(ids[0].insertId) };
          ctx.draft.upsert('coordProjectFeedback', feedback);
          this.event(
            ctx,
            project.id,
            'feedback',
            'create',
            'feedback',
            feedback.id,
            feedback,
            sourceHostId,
          );
        });
        return () => ({ project: project.slug, feedback }) as unknown as Json;
      },
    });
    wsPublisher.publish('project.feedback.created', { slug: project.slug, feedback_id: feedback.id, type });
    wsPublisher.publish('project.changed', { slug: project.slug });
    return { project: project.slug, feedback: timed(feedback) };
  }
}
