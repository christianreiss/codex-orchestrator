/**
 * MCP tool definitions of the board, read off the op registry (card #3 P5).
 * Every op whose surfaces include `mcp` is one tool with the op's name and
 * input schema; writes get the contract note. The handlers live in
 * `services/mcp-tools/board.ts`.
 */
import { BOARD_OPS } from './registry.js';
import type { BoardOp } from './types.js';

export const WRITE_NOTE =
  ' Writes need request_id (8 to 64 of A-Z a-z 0-9 . _ : -, a UUID per intent): retry an uncertain call with the same id to get the stored result (replayed: true); a new intent gets a new id. dry_run: true checks rights, rules and inputs without writing. Errors are structured: code, message, field_errors with next_step, retryable.';

const LEASE_NOTE =
  ' Changes to a card need expected_revision (the revision you read) and your lease proof {lease_id, generation} from board_claim_acquire.';

const LEASED = new Set(['board_card_update', 'board_card_transition', 'board_card_reorder', 'board_evidence_add']);

export interface BoardToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly op: BoardOp;
}

/** The ops agents call as MCP tools, in registry order. */
export function boardMcpOps(): BoardOp[] {
  return BOARD_OPS.filter((op) => op.surfaces.includes('mcp'));
}

export function boardToolDefinitions(): BoardToolDefinition[] {
  return boardMcpOps().map((op) => ({
    name: op.name,
    description: op.description + (LEASED.has(op.name) ? LEASE_NOTE : '') + (op.kind === 'write' ? WRITE_NOTE : ''),
    inputSchema: op.input,
    op,
  }));
}

/** Names of the board tools, for the listing gate. */
export function boardToolNames(): ReadonlySet<string> {
  return new Set(boardMcpOps().map((op) => op.name));
}
