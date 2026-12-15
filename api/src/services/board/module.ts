/**
 * The board module switch and the 1.0 tool usage counter (card #3 P5).
 *
 * `project_board_enabled` (a `versions` flag, default off) gates the board
 * tools and routes: while it is off the `board_*`, `question_*` and `inbox_*`
 * tools are not listed and answer `board_disabled`, `board_get` and
 * `project_board_list` answer `status: "disabled"`. `project_todo_*` and the
 * project summary's counts never depend on it.
 */
import { isTruthyFlagValue } from '../settings.js';
import type { OwnerStateSnapshot } from '../../control-plane/state/store.js';
import { BoardError } from './errors.js';

export const PROJECT_BOARD_ENABLED_FLAG = 'project_board_enabled';

export function boardModuleEnabled(snapshot: Pick<OwnerStateSnapshot, 'setting'>): boolean {
  return isTruthyFlagValue(snapshot.setting(PROJECT_BOARD_ENABLED_FLAG));
}

export function boardDisabled(): BoardError {
  return new BoardError('board_disabled', 'The project board is not enabled for this fleet.', {
    details: {
      reason: 'module_off',
      next_step: 'An operator turns the board on in the console under Projects. project_todo_* works regardless.',
    },
  });
}
