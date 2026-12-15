/**
 * Import of the 1.0 boards and the full export (P6). Console only, for
 * project managers (`projects.manage`); no MCP tool.
 */
import type { Json } from '../../../control-plane/commands.js';
import { forbidden, notFound } from '../errors.js';
import { listExports, stageBoardExport } from '../export.js';
import {
  COCO_SOURCE,
  previewCocoImport,
  projectsWithCocoBoards,
  stageCocoImport,
  stageImportRecord,
} from '../import-coco.js';
import type { StateRow } from '../../../control-plane/state/catalog.js';
import { projectBySlug } from '../model.js';
import { ImportProgress } from '../import-progress.js';
import { canAdministerBoard } from '../permissions.js';
import type { BoardActor } from '../principal.js';
import { object, S, writeInput } from './schema.js';
import type { BoardDeps, BoardOp } from './types.js';

const json = (value: unknown): Json => JSON.parse(JSON.stringify(value)) as Json;

function requireManager(actor: BoardActor, what: string): void {
  if (!canAdministerBoard(actor)) throw forbidden(`${what} is for project managers.`);
}

function importSummary(row: Readonly<StateRow<'boardImports'>>) {
  const report = (row.report ?? {}) as { counts?: unknown; error?: unknown };
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    board_id: row.boardId,
    created_by_id: row.createdById,
    created_at: row.createdAt,
    executed_at: row.executedAt,
    counts: report.counts ?? null,
    error: report.error ?? null,
  };
}

export const TRANSFER_OPS: readonly BoardOp[] = [
  {
    name: 'board_import_preview',
    kind: 'read',
    tier: 'manage',
    surfaces: ['console'],
    title: 'Preview import from the previous board',
    description:
      'What importing the previous release\'s board would do: cards created, updated and unchanged, conflicts with their reason, renumbered cards and the claims that become leases. Writes nothing. Without slug, every project that has a previous board.',
    input: object({ slug: S.slug }),
    async run(context, input) {
      requireManager(context.actor, 'Previewing an import');
      const projects =
        input.slug === undefined ? projectsWithCocoBoards(context.snapshot) : [projectBySlug(context.view, input.slug)];
      const progress = new ImportProgress(context.progress, { trigger: 'console', dryRun: true, total: projects.length });
      progress.started();
      const reports = [];
      for (const [position, project] of projects.entries()) {
        progress.project(position + 1, project);
        try {
          const report = await previewCocoImport(context.runtime, context.actor, project.id, context.nowMs);
          progress.result(position + 1, project, report);
          reports.push(report);
        } catch (error) {
          progress.failed(position + 1, project, error);
          progress.done();
          throw error;
        }
      }
      progress.done();
      return json(input.slug === undefined ? { dry_run: true, kind: COCO_SOURCE, projects: reports } : { dry_run: true, ...reports[0] });
    },
  },
  {
    name: 'board_import_execute',
    kind: 'write',
    tier: 'manage',
    surfaces: ['console'],
    title: 'Import from the previous board',
    description:
      'Imports the previous release\'s board of the project, or brings over what changed there since the last import. Cards changed on both boards are reported as conflicts and left alone. Repeatable: a second run over unchanged data changes nothing.',
    input: writeInput({ slug: S.slug }, ['slug']),
    prepare(command, input) {
      const project = projectBySlug(command.ctx.draft, input.slug);
      const report = stageCocoImport(command, project);
      const importId = stageImportRecord(command, report, { trigger: 'console' });
      return json({ import_id: importId, ...report });
    },
  },
  {
    name: 'board_import_report',
    kind: 'read',
    tier: 'manage',
    surfaces: ['console'],
    title: 'Import reports',
    description: 'The imports of a project, newest first, and the full report of one (the newest unless import_id names another).',
    input: object({ slug: S.slug, import_id: { type: 'string', maxLength: 36 } }, ['slug']),
    run(context, input) {
      requireManager(context.actor, 'Reading import reports');
      const project = projectBySlug(context.view, input.slug);
      const rows = [...context.view.table('boardImports').by('projectId', project.id)].sort(
        (a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id),
      );
      let chosen = rows[0];
      if (input.import_id !== undefined) {
        chosen = rows.find((row) => row.id === input.import_id);
        if (!chosen) throw notFound('Import', String(input.import_id));
      }
      return json({ imports: rows.map(importSummary), report: chosen ? { ...importSummary(chosen), report: chosen.report } : null });
    },
  },
  {
    name: 'board_export_create',
    kind: 'write',
    tier: 'manage',
    surfaces: ['console'],
    title: 'Create export',
    description:
      'Writes a full export (orchestrator-board-export/1, gzip JSON) of one project (scope project, with slug) or of every board (scope fleet). Kept for seven days.',
    input: writeInput({ slug: S.slug, scope: { type: 'string', enum: ['project', 'fleet'] } }),
    prepare(command, input, deps: BoardDeps & { storageRoot?: string }) {
      return stageBoardExport(command, deps, input).then(json);
    },
  },
  {
    name: 'board_exports_list',
    kind: 'read',
    tier: 'manage',
    surfaces: ['console'],
    title: 'Exports',
    description: 'Exports that have not expired, newest first, with size, sha256 and expiry. With slug, that project\'s and the fleet exports.',
    input: object({ slug: S.slug }),
    run(context, input) {
      requireManager(context.actor, 'Listing exports');
      const projectId = input.slug === undefined ? undefined : projectBySlug(context.view, input.slug).id;
      return json({ exports: listExports(context.view, context.nowMs, projectId) });
    },
  },
];
