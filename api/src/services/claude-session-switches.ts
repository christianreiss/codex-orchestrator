/**
 * Two fleet switches for what Claude Code does beside the work, each a `versions`
 * row rendered into the hosts' `settings.json` (`client-config/claude.ts`) as an
 * owned path, so clx removes it again with the next sync after the switch is back
 * on. While a switch is on the fleet sends nothing and the user's own value stays.
 *
 * `claude_own_memory` (on unless stored as `'0'`): Claude Code keeps notes of its
 * own on each host. Off sends `autoMemoryEnabled: false`, which removes the memory
 * section from its prompt and the loaded `MEMORY.md`; the files stay. On by default,
 * because off also stops loading the notes a user already has.
 *
 * `claude_feedback_survey` (off unless stored as `'1'`): Claude Code asks how a
 * session went, also after compacting, and then whether Anthropic may look at the
 * transcript. Off sends `env.CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY = "1"`, its
 * documented switch. `feedbackSurveyRate: 0` is not used: the question after
 * compacting does not read it (code of 2.1.110; 2.1.358 ships no readable code).
 * `DISABLE_TELEMETRY` and its kin also silence it but take feature flags with them.
 */
import type { SettingsService } from './settings.js';

export const CLAUDE_OWN_MEMORY_KEY = 'claude_own_memory';
export const CLAUDE_FEEDBACK_SURVEY_KEY = 'claude_feedback_survey';
export const CLAUDE_DISABLE_FEEDBACK_SURVEY_ENV = 'CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY';

export interface ClaudeSessionSwitches {
  ownMemory: boolean;
  feedbackSurvey: boolean;
}

type Flags = Pick<SettingsService, 'getFlag'>;

export async function loadClaudeOwnMemory(settings: Flags): Promise<boolean> {
  return settings.getFlag(CLAUDE_OWN_MEMORY_KEY, true);
}

export async function loadClaudeFeedbackSurvey(settings: Flags): Promise<boolean> {
  return settings.getFlag(CLAUDE_FEEDBACK_SURVEY_KEY, false);
}

export async function loadClaudeSessionSwitches(settings: Flags): Promise<ClaudeSessionSwitches> {
  const [ownMemory, feedbackSurvey] = await Promise.all([loadClaudeOwnMemory(settings), loadClaudeFeedbackSurvey(settings)]);
  return { ownMemory, feedbackSurvey };
}

/** Adds what a switched-off feature needs to a rendered partial and the paths it owns. */
export function applyClaudeSessionSwitches(
  rendered: { partial: Record<string, unknown>; owned_paths: string[] },
  switches: ClaudeSessionSwitches,
): void {
  const { partial, owned_paths: owned } = rendered;
  if (!switches.ownMemory) {
    partial['autoMemoryEnabled'] = false;
    if (!owned.includes('autoMemoryEnabled')) owned.push('autoMemoryEnabled');
  }
  if (!switches.feedbackSurvey) {
    partial['env'] = { ...(partial['env'] as Record<string, unknown> | undefined), [CLAUDE_DISABLE_FEEDBACK_SURVEY_ENV]: '1' };
    const path = `env.${CLAUDE_DISABLE_FEEDBACK_SURVEY_ENV}`;
    // An explicitly empty native `env` is owned as a whole and already covers it.
    if (!owned.includes('env') && !owned.includes(path)) owned.push(path);
  }
}
