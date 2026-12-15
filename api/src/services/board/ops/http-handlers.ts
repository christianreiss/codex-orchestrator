/**
 * Console handlers of the board ops (card #3 P5, design 4.2): one route per
 * tier, `POST /admin/board/op/<tier>/:name`, with the op input as body. The
 * route's capability gates the tier; an op of another tier is unknown there
 * (404 `unknown_board_op`), so the static route inventory stays truthful.
 * The per-op role rules apply inside, with the console user's board role.
 */
import type { FastifyRequest } from 'fastify';
import type { Json } from '../../../control-plane/commands.js';
import { BoardError } from '../errors.js';
import { boardActorFromAdmin, type BoardActor } from '../principal.js';
import { boardDisabled, boardModuleEnabled } from '../module.js';
import type { BoardService } from '../index.js';
import type { BoardWriteOutcome } from '../contract.js';
import { boardOp } from './registry.js';
import type { OpTier } from './types.js';

/** The console user of a request as a board actor. */
export function consoleActor(req: FastifyRequest): BoardActor {
  const user = req.admin?.user;
  if (!user) throw new BoardError('forbidden', 'A console session is required.');
  return boardActorFromAdmin({ id: user.id, name: user.name, accessLevel: user.accessLevel });
}

/** Runs one console op of the given tier. */
export async function runConsoleOp(
  board: BoardService,
  tier: OpTier,
  name: string,
  actor: BoardActor,
  body: unknown,
): Promise<Json | BoardWriteOutcome> {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw new BoardError('validation_failed', 'The body is the op input, a JSON object.');
  const op = boardOp(name);
  if (op.tier !== tier || !op.surfaces.includes('console'))
    throw new BoardError('unknown_board_op', `There is no ${tier} board operation "${name}".`);
  if (!boardModuleEnabled(board.ownerRuntime().state.snapshot())) throw boardDisabled();
  const input = body as Record<string, unknown>;
  // A project without a board gets its default board first; not on a dry-run,
  // not for the import (it brings the previous board) and not for board_create.
  if (typeof input.slug === 'string' && input.dry_run !== true && !name.startsWith('board_import_') && name !== 'board_create')
    await board.ensureBoard(input.slug);
  return board.run(name, actor, input, tier);
}
