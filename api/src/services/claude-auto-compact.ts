/**
 * The fleet's Claude Code auto-compact choice (`versions` row
 * `claude_auto_compact`), served to Claude hosts as
 * `engine_options.claude_auto_compact` and put by clx (0.9.241+) into its
 * per-run `--settings` overlay (Claude Code's flag settings).
 *
 * Why the overlay and not the deep-merged settings.json: Claude Code 2.1.337
 * offers to lower the auto-compact window (launch notice "Autocompact now
 * defaults to …" and an in-session offer) and remembers the answer per account
 * UUID in ~/.claude.json. In its code both prompts are skipped while the
 * window comes from a settings source other than user settings; a flag-settings
 * value is such a source. That the prompts then stay away is read from the
 * code, not yet observed on a real launch.
 *
 * Shape, measured with `/autocompact` on 2.1.337: a top-level
 * `autoCompactWindow: "auto"` in flag settings is ignored (a lower layer's
 * number still wins), a per-model `modelSettings.<id>.autoCompactWindow:
 * "auto"` is honoured and resolves to the model's tuned window. So the
 * fragment always names every offered Claude model.
 *
 * Modes: `auto` (default) sets every offered model to auto; `per_model` does
 * that and overrides the listed ones; `unmanaged` sends nothing, so Claude Code
 * and the user decide. While the fleet manages it, the overlay outranks user,
 * project and local settings and `native_settings` windows for those models.
 */
import { ValidationError } from '../http/errors.js';
import type { SettingsService } from './settings.js';
import { claudeCanonicalModelId, claudeOfferedModels } from './claude-models.js';
import type { ModelEntitlement } from './model-entitlements.js';

export const CLAUDE_AUTO_COMPACT_KEY = 'claude_auto_compact';
export const CLAUDE_AUTO_COMPACT_MIN = 100_000;
export const CLAUDE_AUTO_COMPACT_MAX = 1_000_000;

export type ClaudeAutoCompactWindow = 'auto' | number;
export interface ClaudeAutoCompact {
  mode: 'auto' | 'per_model' | 'unmanaged';
  /** `per_model` only: canonical model id → window. */
  models: Record<string, ClaudeAutoCompactWindow>;
}

export const CLAUDE_AUTO_COMPACT_DEFAULT: ClaudeAutoCompact = { mode: 'auto', models: {} };

const MODEL_ID = /^[a-z0-9][a-z0-9.\-[\]]{0,99}$/i;

function windowOf(value: unknown): ClaudeAutoCompactWindow | null {
  if (value === 'auto') return 'auto';
  if (typeof value === 'number' && Number.isInteger(value) && value >= CLAUDE_AUTO_COMPACT_MIN && value <= CLAUDE_AUTO_COMPACT_MAX) return value;
  return null;
}

/** Validates an admin body; throws a 422 naming the bad field. */
export function parseClaudeAutoCompact(body: unknown): ClaudeAutoCompact {
  const input = (body ?? {}) as { mode?: unknown; models?: unknown };
  if (input.mode !== 'auto' && input.mode !== 'per_model' && input.mode !== 'unmanaged')
    throw new ValidationError('mode must be auto, per_model or unmanaged', { param: 'mode' });
  const models: Record<string, ClaudeAutoCompactWindow> = {};
  if (input.mode === 'per_model') {
    if (typeof input.models !== 'object' || input.models === null || Array.isArray(input.models))
      throw new ValidationError('models must be an object of model id to window', { param: 'models' });
    for (const [model, value] of Object.entries(input.models)) {
      if (!MODEL_ID.test(model)) throw new ValidationError(`invalid model id ${JSON.stringify(model)}`, { param: `models.${model}` });
      const window = windowOf(value);
      if (window === null)
        throw new ValidationError(`window must be "auto" or a whole number from ${CLAUDE_AUTO_COMPACT_MIN} to ${CLAUDE_AUTO_COMPACT_MAX}`, { param: `models.${model}` });
      models[claudeCanonicalModelId(model)] = window;
    }
  }
  return { mode: input.mode, models };
}

/** Reads a stored value; anything unreadable is the default, never an error. */
export function readClaudeAutoCompact(raw: string | null | undefined): ClaudeAutoCompact {
  if (!raw) return CLAUDE_AUTO_COMPACT_DEFAULT;
  try {
    return parseClaudeAutoCompact(JSON.parse(raw));
  } catch {
    return CLAUDE_AUTO_COMPACT_DEFAULT;
  }
}

/** The settings fragment for the clx overlay; null leaves auto-compact to the user. */
export function claudeAutoCompactFragment(choice: ClaudeAutoCompact, entitlements: readonly ModelEntitlement[] = []): Record<string, unknown> | null {
  if (choice.mode === 'unmanaged') return null;
  // An open account gate adds its models (Mythos) to the managed set.
  const windows: Record<string, ClaudeAutoCompactWindow> = Object.fromEntries(claudeOfferedModels(new Set(entitlements)).map((model) => [model, 'auto']));
  if (choice.mode === 'per_model') Object.assign(windows, choice.models);
  return { modelSettings: Object.fromEntries(Object.entries(windows).map(([model, window]) => [model, { autoCompactWindow: window }])) };
}

export async function loadClaudeAutoCompact(settings: Pick<SettingsService, 'getRaw'>): Promise<ClaudeAutoCompact> {
  return readClaudeAutoCompact(await settings.getRaw(CLAUDE_AUTO_COMPACT_KEY));
}
