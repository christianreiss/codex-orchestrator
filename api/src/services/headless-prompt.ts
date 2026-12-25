import { ValidationError } from '../http/errors.js';

export const KIMI_PROMPT_MAX_BYTES = 100_000;

/**
 * A host's Kimi older than 2.11.0 takes the prompt only as one argument, and
 * the server does not know which one will run it. The bound is in bytes, as
 * execve counts them.
 */
export function assertHeadlessPrompt(engine: string, prompt: string): void {
  if (engine === 'kimi' && Buffer.byteLength(prompt, 'utf8') > KIMI_PROMPT_MAX_BYTES) {
    throw new ValidationError('Kimi prompt exceeds 100000 UTF-8 bytes', { param: 'prompt' });
  }
}
