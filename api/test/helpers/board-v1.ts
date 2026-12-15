/**
 * The 1.0 board API as the adapters serve it (card #3 P5), with the call shapes
 * the 1.0 `ProjectBoardService` had, so tests written against 1.0 keep
 * reading the same. A `host` argument is an MCP caller (its native session,
 * when the call runs inside `withNativePrincipal`); `null` is the console,
 * acting as an owner.
 */
import type { Database } from '../../src/db/client.js';
import type { Host } from '../../src/db/schema.js';
import { BoardService } from '../../src/services/board/index.js';
import { boardActorFromAdmin } from '../../src/services/board/principal.js';
import type { V1Caller } from '../../src/services/board/compat/project-card-v1.js';

export const OWNER_CONSOLE = { id: 1, name: 'Owner', accessLevel: 'owner' };

export function boardV1(db: Database) {
  const service = new BoardService({ db });
  const compat = service.compat;
  const caller = (host: Pick<Host, 'id'> | null, args: Record<string, unknown> = {}): V1Caller =>
    host ? compat.mcpCaller(host, args) : compat.adminCaller(boardActorFromAdmin(OWNER_CONSOLE));
  const slugOf = (args: Record<string, unknown>) => String(args['slug']);
  return {
    service,
    listBoards: (args: Record<string, unknown>, host: Host | null) => compat.listBoards(args, caller(host, args)),
    summaryFor: (slug: string, host: Host, args: Record<string, unknown> = {}) => compat.summaryFor(slug, caller(host, args)),
    createCard: (args: Record<string, unknown>, host: Host | null) => compat.createCard(args, caller(host, args)),
    claimCard: (args: Record<string, unknown>, host: Host) => compat.claimCard(args, caller(host, args)),
    moveCard: (args: Record<string, unknown>, host: Host | null) => compat.moveCard(args, caller(host, args)),
    releaseCard: (args: Record<string, unknown>, host: Host | null) => compat.releaseCard(args, caller(host, args)),
    updateCard: (args: Record<string, unknown>, host: Host | null) => compat.updateCard(args, caller(host, args)),
    getCard: (args: Record<string, unknown>, host: Host | null) => compat.getCard(args, caller(host, args)),
    archiveCard: (args: Record<string, unknown>) => compat.archiveCard(args, caller(null)),
    adminBoard: async (slug: string) => {
      await service.ensureBoard(slug);
      return compat.adminBoard(slug, caller(null));
    },
    adminForceRelease: (slug: string, card: unknown, reason: string | null) => compat.forceRelease(slug, card, reason, caller(null)),
    todoCreate: (slug: string, payload: { title: string; detail: string }, hostId: number | null) => service.todos.create(slug, payload, hostId),
    todoUpdate: (slug: string, id: number, payload: { title: string; detail: string }, hostId: number | null) => service.todos.update(slug, id, payload, hostId),
    todoSetDone: (slug: string, id: number, done: boolean, hostId: number | null) => service.todos.setDone(slug, id, done, hostId),
    todoRowsFor: (projectId: number) => service.todos.rowsFor(projectId),
    ensureBoard: (args: Record<string, unknown>) => service.ensureBoard(slugOf(args)),
  };
}
