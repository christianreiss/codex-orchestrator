/**
 * The fleet's answer to Claude Code's account-move guard (`versions` row
 * `claude_skip_account_dialog`), served to Claude hosts as
 * `engine_options.claude_skip_account_dialog` and turned by clx (0.9.242+)
 * into `env.CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG = "1"` in its per-run
 * `--settings` overlay.
 *
 * Why: Claude Code 2.1.339 records which account and organization started a
 * session (a `session-owner` transcript record) and asks before the session
 * continues under another login ("This session belongs to another account").
 * 2.1.341 makes `claude -p` refuse such a resume. Pool account moves (lease
 * rotation, live switch) are exactly that, so without this every move asks
 * interactively and every unattended resume stops.
 *
 * Measured on 2.1.341 with a transcript whose owner was rewritten to another
 * pool account: `-p --resume` is refused without the variable and continues the
 * same session with it set in flag-settings `env`; the interactive dialog
 * appears without it and does not with it.
 *
 * On by default (an unset row reads as on); only an explicitly stored `'0'`
 * turns it off, and then Claude Code asks again.
 */
import type { SettingsService } from './settings.js';

export const CLAUDE_SKIP_ACCOUNT_DIALOG_KEY = 'claude_skip_account_dialog';

export async function loadClaudeSkipAccountDialog(settings: Pick<SettingsService, 'getFlag'>): Promise<boolean> {
  return settings.getFlag(CLAUDE_SKIP_ACCOUNT_DIALOG_KEY, true);
}
