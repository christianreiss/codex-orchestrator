import { PROJECT_BOARD_ROLES } from '../project-board-roles.js';
import { ServiceUnavailableError } from '../../http/errors.js';
import type { RegistrationInput } from './shared.js';
import type { ToolDeps } from '../mcp-tools.js';

/** Project board: `project_board_list`, `project_card_*`. `project_card_get` also reads the changelog. */
export function projectBoardTools(deps: Pick<ToolDeps, 'board' | 'changelog'>): RegistrationInput[] {
  const inputs: RegistrationInput[] = [];
  // Project board — cards as the unit of coordinated work. Optional like
  // `secrets`: absent means these tools are neither listed nor callable. The
  // runtime switch is separate — `project_board_enabled` gates what the service
  // will serve, this only decides whether the tools exist at all. The
  // `project_todo_*` tools above are unaffected either way: they are a view of
  // the same cards and they predate the module.
  if (deps.board) {
    const board = deps.board;
    const requireBoard = async (): Promise<void> => {
      if (!(await board.getEnabled())) {
        throw new ServiceUnavailableError(
          'The project board is not enabled for this fleet. An operator turns it on in the console under Projects. `project_todo_*` works regardless.',
          'project_board_disabled',
        );
      }
    };

    inputs.push({
      definition: {
        name: 'project_board_list',
        description:
          'See the work and who holds it. Call this FIRST — every argument is optional, so it answers before you know anything: the compact fleet directory gives project, board_slug, column keys and counts, and your own claims. Pass `slug` for the detailed cards, and holders of one project. A card filter also returns detailed boards across projects. Filter with `column`, `role`, `mine` or `unclaimed`. Pass `worktree_path` and `username` so your own claims are recognised as yours. Listing never changes a claim. `your_claims` is what you currently hold anywhere on that board. Never fails when the module is off: it answers `status: "disabled"` so you can tell that apart from a board with nothing on it.',
        inputSchema: {
          type: 'object',
          properties: {
            slug: { type: 'string' },
            column: { type: 'string' },
            role: { type: 'string', enum: [...PROJECT_BOARD_ROLES] },
            mine: { type: 'boolean' },
            unclaimed: { type: 'boolean' },
            worktree_path: { type: 'string' },
            username: { type: 'string' },
            // Every board handler reads this off args; it was never declared,
            // so closing the schema without it would start rejecting it.
            engine: { type: 'string' },
          },
          additionalProperties: false,
        },
      },
      // Deliberately no requireBoard(): a discovery tool that throws when the
      // module is off teaches an agent nothing, and `status` already says so.
      handler: async (args, host, engine) =>
        await board.listBoards({ ...args, engine: engine ?? args['engine'] }, host),
    });

    inputs.push({
      definition: {
        name: 'project_card_create',
        description:
          'Put a new piece of work on the board. Without `column` it lands in the intake lane, which is where work waits to be picked up. `role` records who you think should do it and is advice, not an assignment — claiming is what actually takes a card. Use `priority` to sort a lane (higher first) and `labels` to group. `due_at` is an RFC3339 instant, and `depends_on` takes the card numbers this one waits on: a card whose dependencies are unfinished comes back `ready: false` with `waiting_on`, and claiming it still works but says so.',
        inputSchema: {
          type: 'object',
          properties: {
            slug: { type: 'string' },
            title: { type: 'string' },
            detail: { type: 'string' },
            column: { type: 'string' },
            role: { type: 'string', enum: [...PROJECT_BOARD_ROLES] },
            labels: { type: 'array', items: { type: 'string' } },
            priority: { type: 'integer' },
            due_at: { type: 'string' },
            depends_on: { type: 'array', items: { type: 'integer' } },
            // Every board handler reads this off args; it was never declared,
            // so closing the schema without it would start rejecting it.
            engine: { type: 'string' },
          },
          additionalProperties: false,
          required: ['slug', 'title'],
        },
      },
      handler: async (args, host, engine) => {
        await requireBoard();
        return await board.createCard({ ...args, engine: engine ?? args['engine'] }, host);
      },
    });

    inputs.push({
      definition: {
        name: 'project_card_claim',
        description:
          'Take a card before you start working on it, declaring the role you are working in. `card` accepts the short number or the card id. Pass `worktree_path` and `username`: they bind the claim to your agent session. A claim does not expire: it stays yours while your connection is down and after your session ends, until you release it or an operator frees it. With an authenticated native session, `worktree_path` must be that session\'s bound location — the `git_root` or `cwd` last set by `agent_context_update`, else the launch directory — and `username`/`engine` its own; a difference is refused as `card_identity_mismatch` naming the differing `fields`. Pass `client_request_id` and a retry returns your original claim instead of reading as a second contender. If somebody else holds it you get `claimed: false` with their name and host — that is the board declining to record the claim, not stopping you: nothing prevents you working on it, but unclaimed work is invisible to every other agent.',
        inputSchema: {
          type: 'object',
          properties: {
            slug: { type: 'string' },
            card: { type: ['string', 'integer'] },
            role: { type: 'string', enum: [...PROJECT_BOARD_ROLES] },
            worktree_path: { type: 'string' },
            username: { type: 'string' },
            note: { type: 'string' },
            client_request_id: { type: 'string' },
            // Every board handler reads this off args; it was never declared,
            // so closing the schema without it would start rejecting it.
            engine: { type: 'string' },
          },
          additionalProperties: false,
          required: ['slug', 'card', 'role'],
        },
      },
      handler: async (args, host, engine) => {
        await requireBoard();
        return await board.claimCard(args, host, engine ?? null);
      },
    });

    inputs.push({
      definition: {
        name: 'project_card_move',
        description:
          'Move a card to another column, naming it by column key or title. This never refuses: moving into a lane your role does not match, or past a WIP limit, still moves the card and comes back with an `advisories` list saying so, which is also recorded. Moving into the terminal lane releases your claim, because a card nobody is working on should not stay claimed. Prefer `project_card_release` when you are finishing a step — it advances the card for you.',
        inputSchema: {
          type: 'object',
          properties: {
            slug: { type: 'string' },
            card: { type: ['string', 'integer'] },
            column: { type: 'string' },
            role: { type: 'string', enum: [...PROJECT_BOARD_ROLES] },
            note: { type: 'string' },
            // Every board handler reads this off args; it was never declared,
            // so closing the schema without it would start rejecting it.
            engine: { type: 'string' },
          },
          additionalProperties: false,
          required: ['slug', 'card', 'column'],
        },
      },
      handler: async (args, host, engine) => {
        await requireBoard();
        return await board.moveCard({ ...args, engine: engine ?? args['engine'] }, host);
      },
    });

    inputs.push({
      definition: {
        name: 'project_card_release',
        description:
          'Give the card back the moment you stop working on it, rather than simply stopping — a claim you forget blocks that card for everyone until an operator frees it. Releasing ADVANCES the card on its own, so you do not have to know what comes next. Where it lands, highest precedence first: (1) `column`, if you name one; (2) where it already is, if `resolution` is "handoff" — a handoff means somebody picks it up where it is, not that the work moved on; (3) the blocked lane, if `resolution` is "blocked", with `note` recorded as the reason; (4) the terminal lane, if `resolution` is "done"; (5) otherwise the next column this lane points at, which is what a bare release does; (6) and if this lane points nowhere, it stays put.',
        inputSchema: {
          type: 'object',
          properties: {
            slug: { type: 'string' },
            card: { type: ['string', 'integer'] },
            column: { type: 'string' },
            resolution: { type: 'string', enum: ['done', 'blocked', 'handoff'] },
            note: { type: 'string' },
            // Every board handler reads this off args; it was never declared,
            // so closing the schema without it would start rejecting it.
            engine: { type: 'string' },
          },
          additionalProperties: false,
          required: ['slug', 'card'],
        },
      },
      handler: async (args, host, engine) => {
        await requireBoard();
        return await board.releaseCard({ ...args, engine: engine ?? args['engine'] }, host);
      },
    });

    inputs.push({
      definition: {
        name: 'project_card_update',
        description:
          'Edit a card in place: its title, its detail, its labels, its priority, its due date, what it depends on, or the reason it is blocked. Only the fields you pass change; `depends_on` replaces the whole set, and `[]` clears it. This does not move the card and does not touch its claim.',
        inputSchema: {
          type: 'object',
          properties: {
            slug: { type: 'string' },
            card: { type: ['string', 'integer'] },
            title: { type: 'string' },
            detail: { type: 'string' },
            labels: { type: 'array', items: { type: 'string' } },
            priority: { type: 'integer' },
            // null clears either field, as the service and its error text promise.
            blocked_reason: { type: ['string', 'null'] },
            due_at: { type: ['string', 'null'] },
            depends_on: { type: 'array', items: { type: 'integer' } },
            // Every board handler reads this off args; it was never declared,
            // so closing the schema without it would start rejecting it.
            engine: { type: 'string' },
          },
          additionalProperties: false,
          required: ['slug', 'card'],
        },
      },
      handler: async (args, host, engine) => {
        await requireBoard();
        return await board.updateCard({ ...args, engine: engine ?? args['engine'] }, host);
      },
    });

    inputs.push({
      definition: {
        name: 'project_card_get',
        description:
          'One card in full: its content, its current column, who holds it, and the last twenty things that happened to it. Pass `worktree_path` and `username` so your own claim is recognised as yours.',
        inputSchema: {
          type: 'object',
          properties: {
            slug: { type: 'string' },
            card: { type: ['string', 'integer'] },
            worktree_path: { type: 'string' },
            username: { type: 'string' },
            // Every board handler reads this off args; it was never declared,
            // so closing the schema without it would start rejecting it.
            engine: { type: 'string' },
          },
          additionalProperties: false,
          required: ['slug', 'card'],
        },
      },
      handler: async (args, host, engine) => {
        await requireBoard();
        const out = await board.getCard({ ...args, engine: engine ?? args['engine'] }, host);
        // The card's newest changelog entries, while the changelog is on.
        const cardId = (out['card'] as { id?: unknown } | undefined)?.id;
        if (deps.changelog && typeof cardId === 'string' && (await deps.changelog.getEnabled().catch(() => false))) {
          const found = await deps.changelog.list(String(out['project'] ?? args['slug']), {
            cardId,
            limit: 5,
            preview: true,
          });
          out['changelog'] = found.entries;
        }
        return out;
      },
    });
  }
  return inputs;
}
