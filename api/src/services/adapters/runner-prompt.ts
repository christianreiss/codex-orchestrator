import { ApiError } from '../../http/errors.js';
import { ENGINE_KIMI, type Engine } from '../../util/engine.js';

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
