/**
 * The hosts list's own row matches (HOSTS-18): the "No credentials yet" attribute filter and the
 * search. Pure; `node --test` loads it with the console's extension-less import hook.
 */
import type { HostListItem } from "#lib/api/types.ts";

const DIGEST = { codex: "canonical_digest", claude: "claude_canonical_digest", grok: "grok_canonical_digest", kimi: "kimi_canonical_digest" } as const;

/**
 * "No credentials yet" (`flag=unprovisioned`): an engine of this host that is on fleet-wide has no
 * canonical credential yet. An engine switched off fleet-wide is suspended, so its missing
 * credential is not counted; a host with no fleet-on engine never matches. `listed` is the host's
 * engine list (`hostEngines`); empty means the Codex default.
 */
export function hostLacksCredentials(host: HostListItem, listed: readonly string[], fleetEnabled: readonly string[]): boolean {
  const engines = (listed.length ? listed : ["codex"]).filter((engine) => fleetEnabled.includes(engine));
  if (engines.length === 0) return false;
  if (host.authed === false) return true;
  return engines.some((engine) => engine in DIGEST && !host[DIGEST[engine as keyof typeof DIGEST]]);
}

/** The list search: name, id, addresses, status (with its label) and every engine's installed and pinned version. */
export function hostMatchesQuery(host: HostListItem, query: string, statusLabel: string): boolean {
  const hay = [
    host.fqdn,
    String(host.id),
    host.ip4,
    host.ip6,
    host.client_version,
    host.client_version_override,
    host.claude_client_version,
    host.claude_client_version_override,
    host.grok_client_version,
    host.grok_client_version_override,
    host.kimi_client_version,
    host.kimi_client_version_override,
    host.status,
    statusLabel,
  ];
  return hay.some((value) => (value ?? "").toLowerCase().includes(query));
}
