/**
 * Plain information about a host's engines for the detail page: credentials,
 * versions and engines switched off fleet-wide. Nothing here is a warning and
 * nothing is counted. The host repairs credentials and versions itself on its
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
import type { HostDetail, HostEngine, HostEngineReadinessReason } from "#lib/api/types.ts";

export interface EngineInfoNote {
  id: string;
  text: string;
}

const READINESS_TEXT: Partial<Record<HostEngineReadinessReason, string>> = {
  cli_outdated: "is not at the target version",
  cli_unknown: "version or target is unknown",
};

export function hostEngineInfo(host: HostDetail, disabledEngines: readonly string[] = [], now?: number): EngineInfoNote[] {
  const notes: EngineInfoNote[] = [];
  const assigned = hostEngines(host);
  const active = assigned.filter((engine) => !disabledEngines.includes(engine));

  // A never-contacted host's missing credentials are covered by its install step.
  if (hostStatusKind(host, now) !== "not-installed") {
    if (host.authed === false) notes.push({ id: "auth-none", text: "No credentials received yet. They arrive on the host's next run." });
    else if (host.auth_outdated) notes.push({ id: "auth-stale", text: "Credentials are older than the fleet's. The host updates them on its next run." });
    else if (!hostHasRequiredAuth(host)) notes.push({ id: "auth-partial", text: "Some engines have no credentials yet. They arrive on the host's next run." });
  }

  let wrapperOutdated = false;
  for (const engine of active) {
    // Readiness already weighs host pins, fleet locks and targets; a raw compare with the fleet's latest would not.
    const readiness = host.engine_readiness?.[engine as HostEngine];
    for (const reason of readiness?.reasons ?? []) {
      if (reason === "wrapper_outdated" || reason === "wrapper_unknown") wrapperOutdated = true;
      const text = READINESS_TEXT[reason];
      if (text) notes.push({ id: `${engine}-${reason}`, text: `${engineLabel(engine)} CLI ${text}` });
    }
  }
  if (wrapperOutdated) notes.push({ id: "agent-outdated", text: "Host agent (cxx) is not at the target version" });

  const wrapper = hostCxxWrapperState(host);
  if (wrapper.drift) notes.push({ id: "agent-drift", text: `Host agent versions differ between engines: ${wrapper.display}` });

  for (const engine of assigned.filter((e) => disabledEngines.includes(e))) {
    notes.push({ id: `${engine}-fleet-off`, text: `${engineLabel(engine)} is switched off fleet-wide, so this host does not run or sync it` });
  }
  return notes;
}
