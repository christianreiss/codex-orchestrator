import { SECURITY_PRESETS, type SecurityLevels } from '../../src/services/agent-security-levels.js';

/** The levels of a built-in preset, as a copy a test may change. */
export function presetLevels(id: string): SecurityLevels {
  const preset = SECURITY_PRESETS.find((each) => each.id === id);
  if (!preset) throw new Error(`unknown security preset: ${id}`);
  return { ...preset.levels };
}
