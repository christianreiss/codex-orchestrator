import { ApiError } from '../../http/errors.js';
import { ENGINE_CLAUDE, ENGINE_KIMI, type Engine } from '../../util/engine.js';

/** Far above any real conversation; the runner refuses more. */
const MAX_PROMPT_PARTS = 2_000;

/**
 * The rendered transcript as one part per turn, for a Claude runner turn. The
 * runner sends each part as a content block of its own, so the provider finds
 * the earlier turns of a follow-up request in its prompt cache; as one growing
 * text nothing of it was ever read back. The separator leads its part: a turn
 * then renders the same whatever follows it. Absent for a single turn, which
 * needs no split, and for the other engines, whose CLIs take only text.
 */
export function promptParts(engine: Engine, lines: readonly string[]): { prompt_parts?: string[] } {
  if (engine !== ENGINE_CLAUDE || lines.length < 2 || lines.length > MAX_PROMPT_PARTS) return {};
  return { prompt_parts: lines.map((line, index) => (index === 0 ? line : `\n${line}`)) };
}

/**
 * Refuse a Kimi prompt with a NUL character before auth and exec. Its size is
 * not bounded here: the runner's Kimi (2.11.0) reads it from a private file.
 */
export function assertRunnerPrompt(engine: Engine, prompt: string, system?: string | null): void {
  if (engine !== ENGINE_KIMI) return;
  if (prompt.includes('\0') || system?.includes('\0')) {
    throw new ApiError('Kimi prompts must not contain NUL characters', {
      status: 400, code: 'invalid_prompt', type: 'invalid_request_error', param: 'prompt',
    });
  }
}
