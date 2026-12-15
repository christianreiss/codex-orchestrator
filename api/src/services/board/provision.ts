/**
 * Every project has a board once something uses it (card #3 P5).
 *
 * The import brings over the boards of the 1.0 release. A project that never
 * had one (created after the upgrade, or never touched by the 1.0 board) gets
 * its default board on first use: inside the write that needs it, or, for a
 * read, in a small system command of its own. A project whose 1.0 board is
 * not imported yet (the boot import failed for it) has no board here: its
 * board calls answer `board_disabled` until a manager runs the import again,
 * so nothing is written beside data that has still to come over.
 */
import { BoardError } from './errors.js';
import { unimportedBoards } from './import-coco.js';
import { createBoard } from './boards.js';
import { type BoardCommand, type BoardRow, type BoardStateView, type ProjectRow } from './model.js';
import { SYSTEM_ACTOR } from './principal.js';

export type BoardReadiness = 'ready' | 'none' | 'pending_import';

/** Whether the project has a board, needs one, or waits for the import of its 1.0 board. */
export function boardReadiness(view: BoardStateView, projectId: number): BoardReadiness {
  if (view.table('boardBoards').by('projectId', projectId).some((row) => !row.archivedAt)) return 'ready';
  return unimportedBoards(view, projectId).length ? 'pending_import' : 'none';
}

export function importPending(project: Pick<ProjectRow, 'slug'>): BoardError {
  return new BoardError(
    'board_disabled',
    `The board of project ${project.slug} is not available yet: its board from the previous release has not been imported.`,
    {
      details: {
        reason: 'import_pending',
        next_step:
          'An operator runs "Import from the previous board" in the project board settings; project_todo_* keeps working meanwhile.',
      },
    },
  );
}

/**
 * The project's default board inside the running command, created when the
 * project has none. Refuses a project whose 1.0 board waits for its import.
 */
export function ensureProjectBoard(command: BoardCommand, project: ProjectRow, preset: string | null = null): BoardRow | null {
  const readiness = boardReadiness(command.ctx.draft, project.id);
  if (readiness === 'ready') return null;
  if (readiness === 'pending_import') throw importPending(project);
  return createBoard(
    { ...command, actor: SYSTEM_ACTOR },
    project,
    preset === 'evidence' ? { template: 'evidence' } : { template: 'free', ...(preset ? { preset } : {}) },
  );
}
