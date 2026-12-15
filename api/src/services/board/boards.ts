/**
 * Creating a board and changing its settings: board administration, which is
 * `projects.manage` (and the system, for provisioning and import).
 */
import { randomUUID } from 'node:crypto';
import type { Row } from '../../control-plane/state/catalog.js';
import { BoardError, fieldError, forbidden, validation, type FieldError } from './errors.js';
import { stageBoardEvent } from './feed.js';
import { stageInsert, stageUpdate, type BoardCommand, type BoardRow, type ProjectRow } from './model.js';
import { canAdministerBoard } from './permissions.js';
import { boardTemplate } from './templates/index.js';
import { BOARD_TEMPLATES } from './templates/free.js';
import { LEASE } from './constants.js';

export interface CreateBoardInput {
  slug?: unknown;
  title?: unknown;
  template?: unknown;
  preset?: unknown;
  lease_ttl_seconds?: unknown;
  disconnect_grace_seconds?: unknown;
  /** Kept ids for an import of an older board. */
  id?: string;
  source?: { kind: string; id: string };
}

function seconds(field: string, value: unknown, min: number, max: number, errors: FieldError[]): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    errors.push(fieldError(field, 'format', `${field} is a whole number of seconds from ${min} to ${max}, or null for the default.`));
    return undefined;
  }
  return value;
}

export function createBoard(command: BoardCommand, project: ProjectRow, input: CreateBoardInput): BoardRow {
  if (!canAdministerBoard(command.actor)) throw forbidden('Creating a board is for project managers.');
  const errors: FieldError[] = [];
  const slug = input.slug === undefined ? 'default' : input.slug;
  if (typeof slug !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(slug))
    errors.push(fieldError('slug', 'format', 'slug is 1 to 64 lower-case letters, digits and dashes.'));
  const title = input.title === undefined ? 'Board' : input.title;
  if (typeof title !== 'string' || !title.trim() || title.length > 255)
    errors.push(fieldError('title', 'format', 'title is text of 1 to 255 characters.'));
  const templateName = input.template ?? 'free';
  if (templateName !== 'free' && templateName !== 'evidence')
    errors.push(fieldError('template', 'format', 'template is "free" or "evidence".'));
  const preset = input.preset ?? (templateName === 'free' ? 'software' : null);
  if (preset !== null && (typeof preset !== 'string' || templateName !== 'free' || !Object.hasOwn(BOARD_TEMPLATES, preset)))
    errors.push(fieldError('preset', 'format', `preset is one of ${Object.keys(BOARD_TEMPLATES).join(', ')} on a free board.`));
  const ttl = seconds('lease_ttl_seconds', input.lease_ttl_seconds, LEASE.minTtl, LEASE.maxTtl, errors);
  const grace = seconds('disconnect_grace_seconds', input.disconnect_grace_seconds, LEASE.minGrace, LEASE.maxGrace, errors);
  if (errors.length) throw validation(errors);
  const view = command.ctx.draft;
  if (view.table('boardBoards').by('projectId', project.id).some((row) => row.slug === slug))
    throw new BoardError('precondition_failed', `The project already has a board "${slug as string}".`);
  const template = boardTemplate(templateName as string);
  const id = input.id ?? randomUUID();
  const row = {
    id,
    projectId: project.id,
    slug: slug as string,
    title: (title as string).trim(),
    template: template.name,
    preset: preset as string | null,
    nextCardNumber: 1,
    leaseTtlSeconds: ttl ?? null,
    disconnectGraceSeconds: grace ?? null,
    revision: 1,
    sourceKind: input.source?.kind ?? null,
    sourceId: input.source?.id ?? null,
    archivedAt: null,
    createdAt: command.now,
    updatedAt: command.now,
  } satisfies Row<'boardBoards'>;
  stageInsert(command.ctx, 'boardBoards', row);
  const lanes = template.seedColumns(preset as string | null);
  const ids = new Map(lanes.map((lane) => [lane.key, randomUUID()]));
  lanes.forEach((lane, index) =>
    stageInsert(command.ctx, 'boardColumns', {
      id: ids.get(lane.key)!,
      boardId: id,
      projectId: project.id,
      columnKey: lane.key,
      title: lane.title,
      meaning: lane.meaning,
      position: index,
      kind: lane.kind,
      wipLimit: lane.wipLimit,
      allowedRoles: lane.allowedRoles,
      defaultNextColumnId: lane.next ? (ids.get(lane.next) ?? null) : null,
      color: lane.color,
      userWritable: lane.userWritable ? 1 : 0,
      templateLocked: lane.templateLocked ? 1 : 0,
      createdAt: command.now,
      updatedAt: command.now,
    }),
  );
  stageBoardEvent(command, {
    projectId: project.id,
    type: 'board.created',
    entityType: 'board',
    entityId: id,
    data: { board_id: id, slug: row.slug, template: row.template, preset: row.preset, lanes: lanes.map((lane) => lane.key) },
  });
  return command.ctx.draft.get('boardBoards', id)!;
}

export function updateBoardSettings(
  command: BoardCommand,
  board: BoardRow,
  input: { title?: unknown; lease_ttl_seconds?: unknown; disconnect_grace_seconds?: unknown },
): BoardRow {
  if (!canAdministerBoard(command.actor)) throw forbidden('Board settings are for project managers.');
  const errors: FieldError[] = [];
  const patch: Partial<Row<'boardBoards'>> = {};
  const changes: Record<string, { from: unknown; to: unknown }> = {};
  if (input.title !== undefined) {
    if (typeof input.title !== 'string' || !input.title.trim() || input.title.length > 255)
      errors.push(fieldError('title', 'format', 'title is text of 1 to 255 characters.'));
    else {
      patch.title = input.title.trim();
      changes.title = { from: board.title, to: patch.title };
    }
  }
  const ttl = seconds('lease_ttl_seconds', input.lease_ttl_seconds, LEASE.minTtl, LEASE.maxTtl, errors);
  if (ttl !== undefined) {
    patch.leaseTtlSeconds = ttl;
    changes.lease_ttl_seconds = { from: board.leaseTtlSeconds, to: ttl };
  }
  const grace = seconds('disconnect_grace_seconds', input.disconnect_grace_seconds, LEASE.minGrace, LEASE.maxGrace, errors);
  if (grace !== undefined) {
    patch.disconnectGraceSeconds = grace;
    changes.disconnect_grace_seconds = { from: board.disconnectGraceSeconds, to: grace };
  }
  if (!errors.length && !Object.keys(changes).length) errors.push(fieldError('settings', 'required', 'Nothing to change.'));
  if (errors.length) throw validation(errors);
  const updated = stageUpdate(command.ctx, 'boardBoards', board.id, {
    ...patch,
    revision: board.revision + 1,
    updatedAt: command.now,
  }) as BoardRow;
  stageBoardEvent(command, {
    projectId: board.projectId,
    type: 'board.settings_changed',
    entityType: 'board',
    entityId: board.id,
    data: { changes, revision: updated.revision },
  });
  return updated;
}
