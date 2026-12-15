/**
 * The usage counter of the 1.0 board tools (card #3 P5, design D7 / N4).
 *
 * There is no per-tool MCP access log, so the adapters count their own calls:
 * `{tool: {count, last_called_at, last_host_id}}` in the `versions` key
 * `board_legacy_tool_use`. Calls are counted in memory and written at most once
 * a minute (and on shutdown) through the settings path without a publish, and
 * the key is one of the quiet `versions` keys (`ws/publisher.ts`), so no
 * console refreshes on it. Board settings show it; the adapters are removed
 * (P8) after 14 days without a call and the owner's go.
 */
import type { SettingsService } from '../../settings.js';
import { withOwnerBackgroundScope } from '../../../control-plane/state/runtime.js';

export const LEGACY_TOOL_USE_KEY = 'board_legacy_tool_use';
export const LEGACY_TOOL_USE_FLUSH_MS = 60_000;

export interface LegacyToolUse {
  count: number;
  last_called_at: string;
  last_host_id: number | null;
}
export type LegacyToolUseMap = Record<string, LegacyToolUse>;

export function parseLegacyToolUse(raw: string | null | undefined): LegacyToolUseMap {
  if (!raw) return {};
  try {
    const value = JSON.parse(raw) as unknown;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    const out: LegacyToolUseMap = {};
    for (const [tool, entry] of Object.entries(value as Record<string, unknown>)) {
      const row = entry as Partial<LegacyToolUse> | null;
      if (!row || typeof row.count !== 'number' || typeof row.last_called_at !== 'string') continue;
      out[tool] = { count: row.count, last_called_at: row.last_called_at, last_host_id: typeof row.last_host_id === 'number' ? row.last_host_id : null };
    }
    return out;
  } catch {
    return {};
  }
}

/** Adds counted calls to a stored map. */
export function mergeLegacyToolUse(stored: LegacyToolUseMap, pending: LegacyToolUseMap): LegacyToolUseMap {
  const out: LegacyToolUseMap = { ...stored };
  for (const [tool, entry] of Object.entries(pending)) {
    const before = out[tool];
    out[tool] = {
      count: (before?.count ?? 0) + entry.count,
      last_called_at: before && before.last_called_at > entry.last_called_at ? before.last_called_at : entry.last_called_at,
      last_host_id: before && before.last_called_at > entry.last_called_at ? before.last_host_id : entry.last_host_id,
    };
  }
  return out;
}

export class LegacyToolUseCounter {
  private pending: LegacyToolUseMap = {};
  private timer: NodeJS.Timeout | null = null;
  private flushing: Promise<void> = Promise.resolve();

  constructor(
    private readonly settings: Pick<SettingsService, 'getRaw' | 'set'>,
    private readonly options: { flushMs?: number; now?: () => Date; error?: (error: unknown) => void } = {},
  ) {}

  /** Counts one call; the write follows within a minute. */
  record(tool: string, hostId: number | null): void {
    const now = (this.options.now?.() ?? new Date()).toISOString();
    const before = this.pending[tool];
    this.pending[tool] = { count: (before?.count ?? 0) + 1, last_called_at: now, last_host_id: hostId };
    // The timer starts inside an MCP request; its write is the system's own,
    // never a continuation of that request's principal and proofs.
    this.timer ??= withOwnerBackgroundScope(() =>
      setTimeout(() => {
        this.timer = null;
        void withOwnerBackgroundScope(() => this.flush());
      }, this.options.flushMs ?? LEGACY_TOOL_USE_FLUSH_MS),
    );
    this.timer.unref?.();
  }

  /** Writes what was counted since the last write. */
  flush(): Promise<void> {
    this.flushing = this.flushing.then(async () => {
      const pending = this.pending;
      if (!Object.keys(pending).length) return;
      this.pending = {};
      try {
        const stored = parseLegacyToolUse(await this.settings.getRaw(LEGACY_TOOL_USE_KEY));
        await this.settings.set(LEGACY_TOOL_USE_KEY, JSON.stringify(mergeLegacyToolUse(stored, pending)), { publish: false });
      } catch (error) {
        // Put the calls back; the next flush tries again.
        this.pending = mergeLegacyToolUse(pending, this.pending);
        this.options.error?.(error);
      }
    });
    return this.flushing;
  }

  /** The stored counts plus what is still in memory. */
  async read(): Promise<LegacyToolUseMap> {
    return mergeLegacyToolUse(parseLegacyToolUse(await this.settings.getRaw(LEGACY_TOOL_USE_KEY)), this.pending);
  }

  async close(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.flush();
  }
}

let shared: LegacyToolUseCounter | null = null;

/** The process's counter: the MCP route counts into it, the board worker flushes it on shutdown. */
export function sharedLegacyToolUse(settings: Pick<SettingsService, 'getRaw' | 'set'>, error?: (error: unknown) => void): LegacyToolUseCounter {
  return (shared ??= new LegacyToolUseCounter(settings, { error }));
}

/** Flushes and forgets the process's counter (shutdown, tests). */
export async function closeSharedLegacyToolUse(): Promise<void> {
  const counter = shared;
  shared = null;
  await counter?.close();
}
