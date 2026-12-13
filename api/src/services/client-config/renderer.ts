import type { Host } from '../../db/schema.js';
import type { NormalizedSettings } from '../config-normalizer.js';

/** What a render needs to know beyond the settings themselves. */
export interface RenderContext {
  /** True for a per-host render (managed MCP injected, host gates apply). */
  forHost: boolean;
  host: Host | null;
  /** Codex only: whether `[profiles.*]` tables go into config.toml (false when profiles ship as files). */
  profileTables?: boolean;
}

/**
 * The part of a config render that differs per engine. The four engines share
 * the surrounding pipeline (host overrides, posture, managed MCP, digest) in
 * `client-config.ts`; everything file-format-specific sits behind this.
 */
export interface EngineRenderer {
  /** Authoring-only checks an admin write runs before normalization. */
  validateAuthoring?(raw: unknown): void;
  /** `stored` reads a saved document (historical migrations apply); `codexUpgrades` is Codex only. */
  normalize(raw: unknown, opts?: { stored?: boolean; codexUpgrades?: Readonly<Record<string, string>> }): NormalizedSettings;
  /** Applied to a host's normalized settings just before the managed MCP entries are injected. */
  prepareManaged?(normalized: NormalizedSettings): NormalizedSettings;
  /** True when a host render returns the settings with managed MCP entries injected rather than the normalized ones. */
  echoesManagedSettings?: boolean;
  /** The file body. */
  render(settings: NormalizedSettings, ctx: RenderContext): string;
  /** Merge ownership the wrapper needs beside the body; undefined when the engine ships none. */
  ownedPaths?(settings: NormalizedSettings, ctx: RenderContext): string[] | undefined;
}
