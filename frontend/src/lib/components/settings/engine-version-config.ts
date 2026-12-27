/** What differs between the four engine version groups, and the stored version choice in words. */
import type { CodexVersionsCheckResult, CodexVersionsSummary } from "#lib/api/types.ts";
import type { VersionEngine } from "#lib/api/settings.ts";

export interface EngineVersionConfig {
  /** Placeholder of the exact version. */
  example: string;
  /** Oldest version the fleet accepts, when the engine has one; an older saved pin is raised to it. */
  minVersion?: string;
  /** Where `POST /admin/versions/check` reports the stored choice and the newest release. */
  summary: Extract<keyof CodexVersionsCheckResult, `${string}versions`>;
  available: Extract<keyof CodexVersionsCheckResult, `${string}available_client`>;
  /** Prefix of the engine's fields in the overview's `versions`. */
  overview: string;
}

export const ENGINE_VERSION_CONFIG: Record<VersionEngine, EngineVersionConfig> = {
  codex: { example: "0.180.0", summary: "versions", available: "available_client", overview: "cdx" },
  claude: { example: "2.1.358", summary: "claude_versions", available: "claude_available_client", overview: "claude" },
  grok: { example: "1.0.50", minVersion: "1.0.50", summary: "grok_versions", available: "grok_available_client", overview: "grok" },
  kimi: { example: "2.5.3", minVersion: "2.5.3", summary: "kimi_versions", available: "kimi_available_client", overview: "kimi" },
};

export type VersionPolicy = {
  mode: "latest" | "exact" | null;
  /** The pinned version, or the minimum a host is raised to; empty while the fleet follows the newest release or sets nothing. */
  version: string;
  text: string;
};

/** The stored choice as its row says it. A number without a pin is only a minimum: hosts never go back to it. */
export function versionPolicy(summary: CodexVersionsSummary): VersionPolicy {
  const version = summary.client_version_lock ?? summary.client_version ?? "";
  if (version === "latest" || version === "auto") return { mode: "latest", version: "", text: "Latest" };
  if (version && summary.client_version_enforce_exact) return { mode: "exact", version, text: `Pinned to ${version}` };
  return { mode: null, version, text: version ? `${version} or newer` : "Not set" };
}
