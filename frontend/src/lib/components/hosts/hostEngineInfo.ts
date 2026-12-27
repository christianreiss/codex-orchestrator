/**
 * Plain information about a host's engines for the detail page: stale
 * credentials, the host agent's version and engines switched off fleet-wide.
 * Each engine's own facts (credentials, CLI version and target) sit on its row
 * in Engines (`engineRowNote`). Nothing here is a warning and nothing is counted. The host repairs credentials and versions itself on its
 * next run (cxx fetches and seeds auth, updates itself), so they are facts to
 * read, never a call to action. Not used on the list.
 */
import {
  hostCxxWrapperState,
  hostEngines,
  hostHasRequiredAuth,
  hostStatusKind,
} from "#lib/api/hosts.ts";
import { engineLabel } from "#lib/constants/engines.ts";
import type { HostDetail, HostEngine } from "#lib/api/types.ts";

export interface EngineInfoNote {
  id: string;
  text: string;
}

export function hostEngineInfo(host: HostDetail, disabledEngines: readonly string[] = [], now?: number): EngineInfoNote[] {
  const notes: EngineInfoNote[] = [];
  const assigned = hostEngines(host);
  const active = assigned.filter((engine) => !disabledEngines.includes(engine));

  // A never-contacted host's missing credentials are covered by its install step; a missing digest
  // belongs to its engine's row (`engineRowNote`), so only the fleet-wide staleness is said here.
  if (hostStatusKind(host, now) !== "not-installed" && host.authed !== false && host.auth_outdated) {
    notes.push({ id: "auth-stale", text: "Credentials are older than the fleet's. The host updates them on its next run." });
  }

  let wrapperOutdated = false;
  for (const engine of active) {
    // Readiness already weighs host pins, fleet locks and targets; a raw compare with the fleet's latest would not.
    const readiness = host.engine_readiness?.[engine as HostEngine];
    for (const reason of readiness?.reasons ?? []) {
      if (reason === "wrapper_outdated" || reason === "wrapper_unknown") wrapperOutdated = true;
    }
  }
  if (wrapperOutdated) notes.push({ id: "agent-outdated", text: "Host agent (cxx) is not at the target version" });

  const wrapper = hostCxxWrapperState(host);
  if (wrapper.drift) notes.push({ id: "agent-drift", text: `Host agent versions differ between engines: ${wrapper.display}` });

  // Sessions here use a Claude account while no usage reading arrives (the accounts row says the same,
  // status-terms `account_now.usage_silent`): muted, the readings may be behind (2026-12-15).
  const silent = host.claude_usage_silence ?? [];
  if (silent.length) {
    const names = silent.map((entry) => entry.account_label);
    const list = names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
    notes.push({ id: "claude-usage-silent", text: `This host reports no usage for ${list}; readings may be behind` });
  }

  for (const engine of assigned.filter((e) => disabledEngines.includes(e))) {
    notes.push({ id: `${engine}-fleet-off`, text: `${engineLabel(engine)} is switched off fleet-wide, so this host does not run or sync it` });
  }
  return notes;
}

const DIGEST: Record<HostEngine, keyof HostDetail> = {
  codex: "canonical_digest",
  claude: "claude_canonical_digest",
  grok: "grok_canonical_digest",
  kimi: "kimi_canonical_digest",
};
const INSTALLED: Record<HostEngine, keyof HostDetail> = {
  codex: "client_version",
  claude: "claude_client_version",
  grok: "grok_client_version",
  kimi: "kimi_client_version",
};
const PINNED: Record<HostEngine, keyof HostDetail> = {
  codex: "client_version_override",
  claude: "claude_client_version_override",
  grok: "grok_client_version_override",
  kimi: "kimi_client_version_override",
};
const text = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);

/**
 * One engine's facts on its row in Engines: the CLI version with its target (or
 * the host's pin), and whether credentials have arrived. The version facts have
 * this one home; the exception row shows only the setting. A host that never
 * connected says nothing about credentials: its install step covers that.
 */
export function engineRowNote(host: HostDetail, engine: HostEngine, now?: number): string {
  const assigned = hostEngines(host).includes(engine);
  const version = text(host[INSTALLED[engine]]);
  const pin = text(host[PINNED[engine]]);
  const target = text(host.engine_readiness?.[engine]?.cli_target);
  const parts: Array<string | null> = [
    version ? `Version ${version}` : assigned ? "Version not reported yet" : "Not installed",
    pin ? (pin === version ? "pinned" : `pinned to ${pin}`) : target && target !== version ? `target ${target}` : null,
  ];
  if (assigned && hostStatusKind(host, now) !== "not-installed" && !text(host[DIGEST[engine]])) parts.push("No credentials yet");
  return parts.filter(Boolean).join(" · ");
}
