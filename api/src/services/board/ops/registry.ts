/**
 * Every board operation, in one list. Transports (MCP tools, console routes)
 * and the dry-run parity test read only this.
 *
 * Adding operations (P3 evidence, P4 questions, P6 import and export): put
 * them in their own `ops/<slice>.ts` as a `readonly BoardOp[]` and add one
 * spread line below. Names are unique; `boardOp` refuses a duplicate at load.
 */
import { BoardError } from '../errors.js';
import { CORE_OPS } from './core.js';
import { QUESTION_OPS } from './questions.js';
import { TRANSFER_OPS } from './transfer.js';
import { SETTINGS_OPS } from './settings.js';
import type { BoardOp } from './types.js';

export const BOARD_OPS: readonly BoardOp[] = [
  ...CORE_OPS,
  // P3: ...EVIDENCE_OPS,
  ...QUESTION_OPS,
  ...TRANSFER_OPS,
  ...SETTINGS_OPS,
];

const byName = new Map<string, BoardOp>();
for (const op of BOARD_OPS) {
  if (byName.has(op.name)) throw new Error(`Duplicate board op ${op.name}`);
  byName.set(op.name, op);
}

export function boardOp(name: string): BoardOp {
  const op = byName.get(name);
  if (!op) throw new BoardError('unknown_board_op', `There is no board operation "${name}".`);
  return op;
}

export function boardOpNames(): string[] {
  return [...byName.keys()];
}
