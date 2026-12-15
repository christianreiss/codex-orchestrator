import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { RouteContext } from '../../index.js';
import { badRequest } from '../../../http/errors.js';
import { raw } from '../../../http/reply.js';
import { AdminEventsService } from '../../../services/admin-events.js';
import { BoardService } from '../../../services/board/index.js';
import { BoardError } from '../../../services/board/errors.js';
import { PROJECT_BOARD_ENABLED_FLAG } from '../../../services/board/module.js';
import { publishImportProgress } from '../../../services/board/events.js';
import { exportFile, recordExportDownload } from '../../../services/board/export.js';
import { consoleActor, runConsoleOp } from '../../../services/board/ops/http-handlers.js';
import { sharedLegacyToolUse } from '../../../services/board/compat/usage.js';
import { SettingsService } from '../../../services/settings.js';
import { wsPublisher } from '../../../ws/publisher.js';

/**
 * Console surface of the project board (card #3).
 *
 * - `GET|POST /admin/project-board/state`: the fleet switch
 *   `project_board_enabled`, with the board counts and the usage counter of the
 *   1.0 tools (the module state lives outside `/admin/projects/…`, where `board`
 *   would read as a project slug).
 * - `POST /admin/board/op/{read,participate,manage}/:name`: every console op of
 *   the registry, one route per tier (`ops/http-handlers.ts`).
 * - `GET /admin/board/exports/:id/download`: an export file, audited.
 *
 * The 1.0 board page's card routes (`/admin/projects/:slug/board/cards*`) are
 * gone: the console reads and changes the board through the op routes. The
 * page URL `/admin/projects/:slug/board` is served by the SPA fallback.
 */

const stateSchema = z.object({
  enabled: z.union([z.boolean(), z.literal(0), z.literal(1), z.enum(['0', '1', 'true', 'false'])]),
});

export async function registerAdminBoardRoutes(app: FastifyInstance, ctx: RouteContext): Promise<void> {
  const board = new BoardService({ db: ctx.db, storageRoot: ctx.env.DATA_ROOT, progress: publishImportProgress });
  const settings = new SettingsService(ctx.db);
  const events = new AdminEventsService(ctx.db);
  const usage = sharedLegacyToolUse(settings, (err) => app.log.warn({ err }, 'board legacy tool counter'));

  async function moduleState() {
    const snapshot = board.ownerRuntime().state.snapshot();
    const meta = await settings.getWithMeta(PROJECT_BOARD_ENABLED_FLAG);
    const boards = snapshot.table('boardBoards').all().filter((row) => !row.archivedAt);
    const cards = snapshot.table('boardCards').all().filter((row) => !row.archivedAt);
    const leased = new Set(snapshot.table('boardLeases').all().filter((row) => !row.releasedAt).map((row) => row.cardId));
    return {
      enabled: await settings.getFlag(PROJECT_BOARD_ENABLED_FLAG, false),
      boards: boards.length,
      cards: cards.length,
      claimed: cards.filter((card) => leased.has(card.id)).length,
      updated_at: meta.updatedAt,
      legacy_tool_use: await usage.read(),
    };
  }

  app.get('/admin/project-board/state', { preHandler: app.requireAdmin }, async () => moduleState());

  app.post('/admin/project-board/state', { preHandler: app.requireAdmin }, async (req) => {
    const parsed = stateSchema.safeParse(req.body ?? {});
    if (!parsed.success) throw badRequest(parsed.error.issues[0]);
    const value = parsed.data.enabled;
    const enabled = value === true || value === 1 || value === '1' || value === 'true';
    await settings.setFlag(PROJECT_BOARD_ENABLED_FLAG, enabled, { publish: false });
    wsPublisher.publish('settings.changed', { kind: 'project_board', enabled });
    wsPublisher.publish('project_board.module_toggled', { enabled });
    await events.record({ type: 'project_board.module_toggled', payload: { enabled, admin_user_id: req.admin?.user?.id ?? null } });
    return moduleState();
  });

  const opName = (req: FastifyRequest) => String((req.params as { name?: unknown }).name ?? '');
  app.post('/admin/board/op/read/:name', { preHandler: app.requireAdmin }, async (req) =>
    runConsoleOp(board, 'read', opName(req), consoleActor(req), req.body ?? {}),
  );
  app.post('/admin/board/op/participate/:name', { preHandler: app.requireAdmin }, async (req) =>
    runConsoleOp(board, 'participate', opName(req), consoleActor(req), req.body ?? {}),
  );
  app.post('/admin/board/op/manage/:name', { preHandler: app.requireAdmin }, async (req) =>
    runConsoleOp(board, 'manage', opName(req), consoleActor(req), req.body ?? {}),
  );

  app.get('/admin/board/exports/:id/download', { preHandler: app.requireAdmin }, async (req, reply) => {
    const id = String((req.params as { id?: unknown }).id ?? '');
    const runtime = board.ownerRuntime();
    const file = exportFile(runtime.state.snapshot(), ctx.env.DATA_ROOT, id);
    const info = await stat(file.path).catch(() => {
      throw new BoardError('not_found', 'The export file is gone.', { ids: [id] });
    });
    await recordExportDownload(runtime, consoleActor(req), id);
    return raw(reply)
      .code(200)
      .header('content-type', 'application/gzip')
      .header('content-length', String(info.size))
      .header('content-disposition', `attachment; filename="${file.filename}"`)
      .header('x-content-sha256', file.sha256)
      .send(createReadStream(file.path));
  });

}
