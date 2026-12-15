/**
 * Full board export (design §7): one gzip JSON file per request, format
 * `orchestrator-board-export/1`, kept seven days under the storage root
 * (`<DATA_ROOT>/board-exports/<id>.json.gz`, mode 0600).
 *
 * Contents per project in scope: boards, lanes, labels and areas, cards with
 * their full text, dependencies, leases (released ones too), evidence,
 * comments, questions, recipients, messages, answer handling, import records,
 * and the board's events from `coord_project_events` (the 1.0 card events
 * included). Keys are the column names. Nothing secret lives in these tables.
 *
 * One export is one owner command. Everything is gathered and checked in
 * `prepare` (owned rows from the draft, bodies, released leases and events by a
 * cold read), the file is written by the command's persistence step, and the
 * `board_exports` row commits with it. A dry-run therefore reports the counts
 * and size and leaves no file; a replayed request returns the first result
 * without writing a second file, because the receipt is reserved before the
 * write runs. A file without a row (a transaction that failed after the write)
 * is removed by the startup sweep once it is an hour old.
 *
 * Expiry is an owner worker on `board_exports.expires_at`: it deletes the row
 * and the file in one command.
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { and, eq, inArray, or } from 'drizzle-orm';
import * as schema from '../../db/schema.js';
import type { Database } from '../../db/client.js';
import type { OwnedTableName, StateRow } from '../../control-plane/state/catalog.js';
import { adminAudit } from '../../control-plane/state/admin.js';
import { stageDelete } from '../../control-plane/state/rows.js';
import { mutateOwnerState, type OwnerRuntime } from '../../control-plane/state/runtime.js';
import type { OwnerStateSnapshot } from '../../control-plane/state/store.js';
import { createOwnerWorker } from '../../ops/owner-worker.js';
import { ServiceUnavailableError } from '../../http/errors.js';
import { fieldError, forbidden, notFound, validation } from './errors.js';
import { stageInsert, type BoardCommand, type BoardStateView } from './model.js';
import { canAdministerBoard } from './permissions.js';
import type { BoardActor } from './principal.js';

export const EXPORT_FORMAT = 'orchestrator-board-export/1';
export const EXPORT_DIR = 'board-exports';
export const EXPORT_TTL_MS = 7 * 86_400_000;
/** A file older than this without a row is the residue of a failed export. */
export const ORPHAN_AGE_MS = 3_600_000;
export const DEFAULT_STORAGE_ROOT = '/app/storage';

export const storageRootOf = (root: string | undefined) => root ?? process.env.DATA_ROOT ?? DEFAULT_STORAGE_ROOT;
export const exportPath = (root: string, storageKey: string) => join(root, storageKey);

const SECTIONS = [
  'projects',
  'boards',
  'columns',
  'labels',
  'cards',
  'deps',
  'leases',
  'evidence',
  'comments',
  'questions',
  'recipients',
  'messages',
  'handling',
  'imports',
  'events',
] as const;
export type ExportSection = (typeof SECTIONS)[number];
export type ExportCounts = Record<ExportSection, number>;
export type ExportDocument = { format: string; created_at: string; scope: 'project' | 'fleet'; counts: ExportCounts } & Record<
  ExportSection,
  Record<string, unknown>[]
>;

const snakeKey = (key: string) => key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);

/** A row with the column names as keys. */
export function columnNames(row: object): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) out[snakeKey(key)] = value === undefined ? null : value;
  return out;
}

const owned = <K extends OwnedTableName>(view: BoardStateView, name: K, field: string, values: readonly unknown[]) =>
  values.flatMap((value) => view.table(name).by(field as never, value as never)).map((row) => {
    const copy: Record<string, unknown> = { ...(row as object) };
    // Owner previews are not columns; the bodies come from SQL.
    delete copy.bodyPreview;
    delete copy.bodyLength;
    return columnNames(copy);
  });

const byId = (a: Record<string, unknown>, b: Record<string, unknown>) => String(a.id ?? '').localeCompare(String(b.id ?? ''));

/** Builds the export of the given projects from the draft and cold SQL. */
export async function buildBoardExport(
  view: BoardStateView,
  db: Pick<Database, 'select'>,
  scope: 'project' | 'fleet',
  projectIds: readonly number[],
  at: string,
): Promise<ExportDocument> {
  const projects = projectIds
    .map((id) => view.table('coordProjects').get(id))
    .filter((row): row is NonNullable<typeof row> => Boolean(row))
    .map((row) => ({ id: row.id, slug: row.slug, archived_at: row.archivedAt ?? null }));
  const boards = owned(view, 'boardBoards', 'projectId', projectIds);
  const boardIds = boards.map((row) => row.id as string);
  const questions = owned(view, 'boardQuestions', 'projectId', projectIds);
  const questionIds = questions.map((row) => row.id as string);
  const cold = async <T>(ids: readonly string[], read: (ids: string[]) => Promise<T[]>): Promise<Record<string, unknown>[]> =>
    ids.length ? (await read([...ids])).map((row) => columnNames(row as object)) : [];
  const messages = await cold(questionIds, (ids) =>
    db.select().from(schema.boardQuestionMessages).where(inArray(schema.boardQuestionMessages.questionId, ids)),
  );
  const events = projectIds.length
    ? (
        await db
          .select()
          .from(schema.coordProjectEvents)
          .where(
            and(
              inArray(schema.coordProjectEvents.projectId, [...projectIds]),
              or(
                eq(schema.coordProjectEvents.eventType, 'board'),
                and(eq(schema.coordProjectEvents.eventType, 'card'), eq(schema.coordProjectEvents.entityType, 'card')),
              ),
            ),
          )
      )
        .map((row) => columnNames(row))
        .sort((a, b) => Number(a.project_id) - Number(b.project_id) || Number(a.seq) - Number(b.seq))
    : [];
  const document = {
    format: EXPORT_FORMAT,
    created_at: at,
    scope,
    projects,
    boards: boards.sort(byId),
    columns: owned(view, 'boardColumns', 'boardId', boardIds).sort(byId),
    labels: owned(view, 'boardLabels', 'boardId', boardIds).sort(byId),
    cards: owned(view, 'boardCards', 'boardId', boardIds).sort(byId),
    deps: owned(view, 'boardCardDeps', 'boardId', boardIds).sort(byId),
    leases: (await cold(boardIds, (ids) => db.select().from(schema.boardLeases).where(inArray(schema.boardLeases.boardId, ids)))).sort(byId),
    evidence: (await cold(boardIds, (ids) => db.select().from(schema.boardEvidence).where(inArray(schema.boardEvidence.boardId, ids)))).sort(byId),
    comments: (await cold(boardIds, (ids) => db.select().from(schema.boardComments).where(inArray(schema.boardComments.boardId, ids)))).sort(byId),
    questions: questions.sort(byId),
    recipients: owned(view, 'boardQuestionRecipients', 'questionId', questionIds),
    messages: messages.sort(byId),
    handling: owned(view, 'boardAnswerHandling', 'messageId', messages.map((row) => row.id)),
    imports: owned(view, 'boardImports', 'projectId', projectIds).sort(byId),
    events,
  };
  const counts = Object.fromEntries(SECTIONS.map((section) => [section, document[section].length])) as ExportCounts;
  return { ...document, counts };
}

export interface BoardExportView {
  id: string;
  scope: 'project' | 'fleet';
  project: { id: number; slug: string } | null;
  counts: ExportCounts;
  size_bytes: number;
  sha256: string;
  created_at: string;
  expires_at: string;
}

function rethrowStorage(error: unknown, root: string): never {
  const code = (error as { code?: string } | null)?.code;
  if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS')
    throw new ServiceUnavailableError(
      `The board export store at ${join(root, EXPORT_DIR)} is not writable by the API. An operator fixes it once, on the host, with: mkdir -p <DATA_ROOT>/${EXPORT_DIR} && chown 10001:10001 <DATA_ROOT>/${EXPORT_DIR} && chmod 700 <DATA_ROOT>/${EXPORT_DIR}`,
      'board_export_store_unwritable',
    );
  throw error;
}

/** Writes the file atomically (temporary name, then rename), readable only by the API user. */
async function writeExportFile(root: string, storageKey: string, bytes: Buffer): Promise<void> {
  const path = exportPath(root, storageKey);
  const temporary = `${path}.partial`;
  try {
    await mkdir(join(root, EXPORT_DIR), { recursive: true, mode: 0o700 });
    await writeFile(temporary, bytes, { mode: 0o600 });
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    rethrowStorage(error, root);
  }
}

/**
 * Stages one export: the file is written while the command persists, together
 * with its `board_exports` row. Console only (`projects.manage`).
 */
export async function stageBoardExport(
  command: BoardCommand,
  deps: { db: Pick<Database, 'select'>; storageRoot?: string },
  input: { scope?: unknown; slug?: unknown },
): Promise<BoardExportView> {
  if (!canAdministerBoard(command.actor)) throw forbidden('Exports are for project managers.');
  const view = command.ctx.draft;
  const scope = input.scope ?? (input.slug === undefined ? undefined : 'project');
  if (scope !== 'project' && scope !== 'fleet')
    throw validation([fieldError('scope', 'required', 'scope is "project" (with slug) or "fleet".')]);
  let project: { id: number; slug: string } | null = null;
  let projectIds: number[];
  if (scope === 'project') {
    if (typeof input.slug !== 'string' || !input.slug.trim())
      throw validation([fieldError('slug', 'required', 'A project export names the project by its slug.')]);
    const row = view.table('coordProjects').by('slug', input.slug.trim()).find((candidate) => !candidate.archivedAt);
    if (!row) throw notFound('Project', input.slug);
    project = { id: row.id, slug: row.slug };
    projectIds = [row.id];
  } else {
    if (input.slug !== undefined) throw validation([fieldError('slug', 'format', 'A fleet export covers every project; leave slug out.')]);
    const ids = new Set<number>();
    for (const board of view.table('boardBoards').all()) ids.add(board.projectId);
    for (const question of view.table('boardQuestions').all()) ids.add(question.projectId);
    projectIds = [...ids].sort((a, b) => a - b);
  }
  const document = await buildBoardExport(view, deps.db, scope, projectIds, command.now);
  const bytes = gzipSync(Buffer.from(JSON.stringify(document)));
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const id = randomUUID();
  const storageKey = `${EXPORT_DIR}/${id}.json.gz`;
  const expiresAt = new Date(command.nowMs + EXPORT_TTL_MS).toISOString();
  stageInsert(command.ctx, 'boardExports', {
    id,
    scope,
    projectId: project?.id ?? null,
    createdById: command.actor.principalId,
    storageKey,
    sizeBytes: bytes.length,
    sha256,
    counts: document.counts,
    createdAt: command.now,
    expiresAt,
  });
  const root = storageRootOf(deps.storageRoot);
  command.ctx.write(() => writeExportFile(root, storageKey, bytes));
  return { id, scope, project, counts: document.counts, size_bytes: bytes.length, sha256, created_at: command.now, expires_at: expiresAt };
}

type ExportRow = StateRow<'boardExports'>;

export function exportView(view: BoardStateView, row: Readonly<ExportRow>) {
  const project = row.projectId === null ? null : view.table('coordProjects').get(row.projectId);
  return {
    id: row.id,
    scope: row.scope,
    project: project ? { id: project.id, slug: project.slug } : null,
    counts: row.counts,
    size_bytes: row.sizeBytes,
    sha256: row.sha256,
    created_by_id: row.createdById,
    created_at: row.createdAt,
    expires_at: row.expiresAt,
    download: `/admin/board/exports/${row.id}/download`,
  };
}

/** Exports that have not expired, newest first; with a project, that project's and the fleet's. */
export function listExports(view: BoardStateView, nowMs: number, projectId?: number) {
  return view
    .table('boardExports')
    .all()
    .filter((row) => Date.parse(row.expiresAt) > nowMs && (projectId === undefined || row.projectId === projectId || row.projectId === null))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id))
    .map((row) => exportView(view, row));
}

/** The file of an export for the download route; an expired export is gone. */
export function exportFile(snapshot: OwnerStateSnapshot, storageRoot: string | undefined, id: string, nowMs = Date.now()) {
  const row = snapshot.table('boardExports').get(id);
  if (!row || Date.parse(row.expiresAt) <= nowMs) throw notFound('Export', id);
  return {
    path: exportPath(storageRootOf(storageRoot), row.storageKey),
    filename: `board-export-${row.projectId === null ? 'fleet' : (snapshot.table('coordProjects').get(row.projectId)?.slug ?? row.projectId)}-${row.createdAt.slice(0, 10)}.json.gz`,
    size_bytes: row.sizeBytes,
    sha256: row.sha256,
  };
}

/** Audits a download as the admin event `board.export_downloaded`. */
export async function recordExportDownload(runtime: OwnerRuntime, actor: BoardActor, id: string): Promise<void> {
  const row = runtime.state.snapshot().table('boardExports').get(id);
  if (!row) throw notFound('Export', id);
  await mutateOwnerState(runtime, {
    kind: 'board.export.downloaded',
    payload: { export: id, actor: actor.principalId },
    prepare: (ctx) => {
      adminAudit(ctx, 'board.export_downloaded', {
        export_id: id,
        scope: row.scope,
        project_id: row.projectId,
        sha256: row.sha256,
        actor_id: actor.principalId,
      });
      return null;
    },
  });
}

async function removeFile(path: string): Promise<void> {
  await unlink(path).catch((error: { code?: string }) => {
    if (error?.code !== 'ENOENT') throw error;
  });
}

/** Ends an expired export: its row and its file, in one command. */
export async function expireExport(runtime: OwnerRuntime, storageRoot: string | undefined, id: string, nowMs: number): Promise<boolean> {
  const root = storageRootOf(storageRoot);
  const result = await mutateOwnerState(runtime, {
    kind: 'board.export.expire',
    payload: { export: id },
    prepare: (ctx) => {
      const row = ctx.draft.get('boardExports', id);
      if (!row || Date.parse(row.expiresAt) > nowMs) return false;
      stageDelete(ctx, 'boardExports', id);
      ctx.write(() => removeFile(exportPath(root, row.storageKey)));
      return true;
    },
  });
  return result === true;
}

/** Removes files in the export directory that no row names and that are older than an hour. */
export async function sweepOrphanExports(snapshot: OwnerStateSnapshot, storageRoot: string | undefined, nowMs = Date.now()): Promise<string[]> {
  const root = storageRootOf(storageRoot);
  const known = new Set(snapshot.table('boardExports').all().map((row) => row.storageKey));
  let names: string[];
  try {
    names = await readdir(join(root, EXPORT_DIR));
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') return [];
    throw error;
  }
  const removed: string[] = [];
  for (const name of names) {
    const key = `${EXPORT_DIR}/${name}`;
    if (known.has(key)) continue;
    const path = join(root, EXPORT_DIR, name);
    const info = await stat(path).catch(() => null);
    if (!info?.isFile() || nowMs - info.mtimeMs < ORPHAN_AGE_MS) continue;
    await removeFile(path);
    removed.push(key);
  }
  return removed;
}

/**
 * The retention sweep of `board_exports`: one owner worker whose obligations are
 * the rows' expiry times. Its run deletes the row, which retires the obligation.
 */
export function startBoardExportExpiry(
  runtime: OwnerRuntime,
  options: { storageRoot?: string; now?: () => number; error(error: unknown): void },
) {
  const now = options.now ?? Date.now;
  return createOwnerWorker(runtime, {
    name: 'board-export-expiry',
    tables: ['boardExports'],
    select: (snapshot) =>
      snapshot
        .table('boardExports')
        .all()
        .map((row) => ({ key: row.id, dueAt: Date.parse(row.expiresAt), revision: row.expiresAt })),
    async run(work) {
      await expireExport(runtime, options.storageRoot, work.key, Math.max(now(), work.dueAt));
    },
    error: options.error,
  });
}
