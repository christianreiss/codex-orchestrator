import type { RegistrationInput } from './shared.js';
import type { ToolDeps } from '../mcp-tools.js';
import type { Host } from '../../db/schema.js';
import { PROJECT_BOARD_ROLES } from '../project-board-roles.js';
import { boardToolDefinitions, boardToolNames } from '../board/ops/mcp-inputs.js';
import { boardActorFromMcp } from '../board/principal.js';
import { boardDisabled, boardModuleEnabled } from '../board/module.js';
import { ServiceUnavailableError } from '../../http/errors.js';

/** The 1.0 board tools, kept as adapters until the usage counter shows them unused (P8). */
export const LEGACY_BOARD_TOOLS = [
  'project_board_list',
  'project_card_create',
  'project_card_claim',
  'project_card_move',
  'project_card_release',
  'project_card_update',
  'project_card_get',
] as const;

const DEPRECATED = (replacement: string) => `Deprecated: use ${replacement}. `;


/** Board tool names, for the listing gate in `mcp-tools.ts`. */
export const BOARD_TOOL_NAMES: ReadonlySet<string> = boardToolNames();

/**
 * The strict project board (card #3): `board_*`, `question_*` and `inbox_*`,
 * one tool per MCP op of the registry, plus the 1.0 tools as adapters.
 *
 * One handler set serves Codex, Claude, Grok and Kimi. Identity comes from the
 * native principal the cxx broker forwards, never from arguments: reads need
 * only the host, writes an agent session with an address (else
 * `board_identity_required`). While `project_board_enabled` is off the tools
 * are not listed and answer `board_disabled`; `board_get` and
 * `project_board_list` answer `status: "disabled"`.
 */
export function boardTools(deps: Pick<ToolDeps, 'board' | 'changelog' | 'boardUsage'>): RegistrationInput[] {
  const board = deps.board;
  if (!board) return [];
  const inputs: RegistrationInput[] = [];

  for (const tool of boardToolDefinitions()) {
    inputs.push({
      definition: { name: tool.name, description: tool.description, inputSchema: tool.inputSchema },
      handler: async (args, host) => {
        const runtime = board.ownerRuntime();
        if (!boardModuleEnabled(runtime.state.snapshot())) {
          if (tool.name === 'board_get') return { status: 'disabled', template: null, columns: [], derived_lanes: [] };
          throw boardDisabled();
        }
        const actor = boardActorFromMcp(runtime, host.id, { required: tool.op.kind === 'write' });
        // A project that never had a board gets its default board on first use.
        // A dry-run provisions nothing.
        if (typeof args['slug'] === 'string' && args['dry_run'] !== true) await board.ensureBoard(args['slug']);
        const result = await board.run(tool.name, actor, args);
        return tool.name === 'board_get' ? { status: 'available', ...(result as Record<string, unknown>) } : result;
      },
    });
  }

  // ── the 1.0 tools ──────────────────────────────────────────────────────────
  // Registration only describes handlers; the adapters are reached when a tool runs.
  const counted = (name: string, run: (args: Record<string, unknown>, host: Host) => Promise<unknown> | unknown) =>
    async (args: Record<string, unknown>, host: Host) => {
      deps.boardUsage?.record(name, host.id);
      return run(args, host);
    };
  const requireBoard = () => {
    if (!board.compat.enabled())
      throw new ServiceUnavailableError(
        'The project board is not enabled for this fleet. An operator turns it on in the console under Projects. `project_todo_*` works regardless.',
        'project_board_disabled',
      );
  };

  inputs.push({
    definition: {
      name: 'project_board_list',
      description:
        DEPRECATED('board_get and board_cards_search') +
        'See the work and who holds it. Every argument is optional: the compact fleet directory gives project, board_slug, column keys and counts, and your own claims. Pass `slug` for the detailed cards and holders of one project. Filter with `column`, `role`, `mine` or `unclaimed`. Listing never changes a claim. Never fails when the module is off: it answers `status: "disabled"`.',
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
          // Every 1.0 board handler read engine off its arguments; the closed schema keeps accepting it, and it is ignored.
          engine: { type: 'string' },
        },
        additionalProperties: false,
      },
    },
    handler: counted('project_board_list', (args, host) => board.compat.listBoards(args, board.compat.mcpCaller(host, args))),
  });

  inputs.push({
    definition: {
      name: 'project_card_create',
      description:
        DEPRECATED('board_card_create') +
        'Put a new piece of work on the board, in the intake lane unless `column` names another. `labels` group cards; `due_at` is an RFC3339 instant and `depends_on` the card numbers this one waits on. `role` and `priority` are accepted and not stored: the board orders lanes by prio and position.',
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
          // Every 1.0 board handler read engine off its arguments; the closed schema keeps accepting it, and it is ignored.
          engine: { type: 'string' },
        },
        additionalProperties: false,
        required: ['slug', 'title'],
      },
    },
    handler: counted('project_card_create', async (args, host) => {
      requireBoard();
      return board.compat.createCard(args, board.compat.mcpCaller(host, args));
    }),
  });

  inputs.push({
    definition: {
      name: 'project_card_claim',
      description:
        DEPRECATED('board_claim_acquire') +
        'Take a card before you work on it, declaring your role. Needs an authenticated agent session (cxx with Agent Messaging on). The claim is a lease bound to this session: it stays yours while you are connected and lapses one grace period (default an hour) after you disconnect. Release it when you stop. Pass `client_request_id` and a retry returns your original claim. If somebody else holds the card you get `claimed: false` with their name and host, and the card refuses your changes until it is free.',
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
          // Every 1.0 board handler read engine off its arguments; the closed schema keeps accepting it, and it is ignored.
          engine: { type: 'string' },
        },
        additionalProperties: false,
        required: ['slug', 'card', 'role'],
      },
    },
    handler: counted('project_card_claim', async (args, host) => {
      requireBoard();
      return board.compat.claimCard(args, board.compat.mcpCaller(host, args));
    }),
  });

  inputs.push({
    definition: {
      name: 'project_card_move',
      description:
        DEPRECATED('board_card_transition') +
        'Move a card to another column by key or title. On a free board any lane is allowed; a role or WIP mismatch moves the card and comes back as `advisories`. A card somebody else holds answers `claimed: false` with the holder. Moving into the terminal lane ends your claim.',
      inputSchema: {
        type: 'object',
        properties: {
          slug: { type: 'string' },
          card: { type: ['string', 'integer'] },
          column: { type: 'string' },
          role: { type: 'string', enum: [...PROJECT_BOARD_ROLES] },
          note: { type: 'string' },
          // Every 1.0 board handler read engine off its arguments; the closed schema keeps accepting it, and it is ignored.
          engine: { type: 'string' },
        },
        additionalProperties: false,
        required: ['slug', 'card', 'column'],
      },
    },
    handler: counted('project_card_move', async (args, host) => {
      requireBoard();
      return board.compat.moveCard(args, board.compat.mcpCaller(host, args));
    }),
  });

  inputs.push({
    definition: {
      name: 'project_card_release',
      description:
        DEPRECATED('board_claim_release') +
        'Give the card back the moment you stop working on it. Releasing advances the card; where it lands, highest precedence first: (1) `column`, if you name one; (2) where it is, if `resolution` is "handoff"; (3) the blocked lane, if `resolution` is "blocked", with `note` as the reason; (4) the terminal lane, if `resolution` is "done"; (5) otherwise the next column this lane points at; (6) where it is, if the lane points nowhere.',
      inputSchema: {
        type: 'object',
        properties: {
          slug: { type: 'string' },
          card: { type: ['string', 'integer'] },
          column: { type: 'string' },
          resolution: { type: 'string', enum: ['done', 'blocked', 'handoff'] },
          note: { type: 'string' },
          // Every 1.0 board handler read engine off its arguments; the closed schema keeps accepting it, and it is ignored.
          engine: { type: 'string' },
        },
        additionalProperties: false,
        required: ['slug', 'card'],
      },
    },
    handler: counted('project_card_release', async (args, host) => {
      requireBoard();
      return board.compat.releaseCard(args, board.compat.mcpCaller(host, args));
    }),
  });

  inputs.push({
    definition: {
      name: 'project_card_update',
      description:
        DEPRECATED('board_card_update') +
        'Edit a card in place: title, detail, labels, due date, dependencies or blocked reason. Only the fields you pass change; `depends_on` replaces the set and `[]` clears it. `priority` is accepted and not stored. A card somebody else holds answers `claim_busy`.',
      inputSchema: {
        type: 'object',
        properties: {
          slug: { type: 'string' },
          card: { type: ['string', 'integer'] },
          title: { type: 'string' },
          detail: { type: 'string' },
          labels: { type: 'array', items: { type: 'string' } },
          priority: { type: 'integer' },
          blocked_reason: { type: ['string', 'null'] },
          due_at: { type: ['string', 'null'] },
          depends_on: { type: 'array', items: { type: 'integer' } },
          // Every 1.0 board handler read engine off its arguments; the closed schema keeps accepting it, and it is ignored.
          engine: { type: 'string' },
        },
        additionalProperties: false,
        required: ['slug', 'card'],
      },
    },
    handler: counted('project_card_update', async (args, host) => {
      requireBoard();
      return board.compat.updateCard(args, board.compat.mcpCaller(host, args));
    }),
  });

  inputs.push({
    definition: {
      name: 'project_card_get',
      description:
        DEPRECATED('board_cards_get') +
        'One card in full: its content, its column, who holds it, and the last twenty things that happened to it.',
      inputSchema: {
        type: 'object',
        properties: {
          slug: { type: 'string' },
          card: { type: ['string', 'integer'] },
          worktree_path: { type: 'string' },
          username: { type: 'string' },
          // Every 1.0 board handler read engine off its arguments; the closed schema keeps accepting it, and it is ignored.
          engine: { type: 'string' },
        },
        additionalProperties: false,
        required: ['slug', 'card'],
      },
    },
    handler: counted('project_card_get', async (args, host) => {
      requireBoard();
      const out = await board.compat.getCard(args, board.compat.mcpCaller(host, args));
      // The card's newest changelog entries, while the changelog is on.
      const cardId = (out['card'] as { id?: unknown } | undefined)?.id;
      if (deps.changelog && typeof cardId === 'string' && (await deps.changelog.getEnabled().catch(() => false))) {
        const found = await deps.changelog.list(String(out['project'] ?? args['slug']), { cardId, limit: 5, preview: true });
        out['changelog'] = found.entries;
      }
      return out;
    }),
  });

  return inputs;
}
