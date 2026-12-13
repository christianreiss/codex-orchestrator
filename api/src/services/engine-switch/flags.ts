/**
 * The stored engine master switches (`versions` rows `<engine>_engine_disabled`,
 * a missing row means enabled) and the one rule that reads them. Kept apart
 * from engine-switch.ts so workers and usage pollers can read a snapshot's
 * switch without importing the switch's write path.
 */
import type { Engine } from '../../util/engine.js';
import { isTruthyFlagValue } from '../settings.js';

export const ENGINE_DISABLED_FLAGS: Readonly<Record<Engine, string>> = Object.freeze({
  codex: 'codex_engine_disabled',
  claude: 'claude_engine_disabled',
  grok: 'grok_engine_disabled', kimi: 'kimi_engine_disabled',
});

/** Whether the fleet switched `engine` off, by the value `readFleetEngineState` reads (trimmed, any case). */
export function engineDisabled(snapshot: { setting(key: string): string | null | undefined }, engine: Engine): boolean {
  return isTruthyFlagValue(snapshot.setting(ENGINE_DISABLED_FLAGS[engine]));
}
