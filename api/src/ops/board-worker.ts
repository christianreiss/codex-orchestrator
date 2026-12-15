import type { FastifyInstance } from 'fastify';
import type { Database } from '../db/client.js';
import type { Env } from '../env.js';
import type { Keyring } from '../security/keyring.js';
import { requireOwnerRuntime } from '../control-plane/state/runtime.js';
import { BoardService } from '../services/board/index.js';
import { publishImportProgress, registerBoardEvents } from '../services/board/events.js';
import { registerBoardQuestionNotices } from '../services/board/notices.js';
import { closeSharedLegacyToolUse } from '../services/board/compat/usage.js';

/**
 * The board at boot (card #3 P5). Registered after the routes and the
 * WebSocket server, so the import's live progress reaches the console:
 *
 *   - the commit listener that publishes `board.*` WebSocket events;
 *   - the `BOARD-QUESTION/1` notice sink (Agent Messaging);
 *   - `BoardService.start()` in the background: the import of every 1.0 board
 *     not imported yet (one command per project, reported live as
 *     `board.import.progress`), the export orphan sweep and the export expiry.
 *     Until a project's import ran, its board calls answer `board_disabled`
 *     and `project_todo_*` uses the 1.0 tables.
 *
 * On close it stops the expiry, removes the listeners and writes the usage
 * counter of the 1.0 tools.
 */
export function startBoardWorker(app: FastifyInstance, db: Database, env: Env, keyring: Keyring): void {
  const runtime = requireOwnerRuntime(db);
  const stopEvents = registerBoardEvents(runtime);
  const stopNotices = registerBoardQuestionNotices(keyring);
  const board = new BoardService({ db, runtime, storageRoot: env.DATA_ROOT, progress: publishImportProgress });
  const started = board
    .start({ error: (err, context) => app.log.error({ err }, `board: ${context} failed`) })
    .then((result) => {
      const failed = result.imports.filter((outcome) => !outcome.ok).length;
      if (result.imports.length)
        app.log.info({ imported: result.imports.length - failed, failed }, 'board: imported the previous release\'s boards');
      return result;
    })
    .catch((err) => {
      app.log.error({ err }, 'board: start failed');
      return null;
    });
  app.addHook('onClose', async () => {
    const result = await started;
    await result?.close();
    stopNotices();
    stopEvents();
    await closeSharedLegacyToolUse();
  });
}
