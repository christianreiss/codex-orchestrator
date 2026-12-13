/**
 * The tabs of API keys and how a URL selects one: `?tab=` (the default tab
 * stays out of the query) or, for links that predate the tabs, the hash of the
 * section they point at. Each provider has its own tab, so OpenAI and
 * Anthropic keys never share a table; the retired `?tab=provider-keys` opens
 * the provider a `#provider-<id>` hash names, else the first one shown.
 *
 * Import-free so `node --test` loads it.
 */
import type { Engine } from "../../constants/engines";
export const PROVIDER_TABS = ["openai", "anthropic", "xai", "moonshot"] as const;
export type ProviderTab = (typeof PROVIDER_TABS)[number];

export const API_KEYS_TABS = ["keys", "routing", ...PROVIDER_TABS] as const;
export type ApiKeysTab = (typeof API_KEYS_TABS)[number];

/** The tab value of the single Provider keys tab before it was split per provider. */
export const LEGACY_PROVIDER_TAB = "provider-keys";

export const API_KEYS_TAB_LABEL: Record<ApiKeysTab, string> = {
  keys: "Gateway keys",
  routing: "Routing",
  openai: "OpenAI keys",
  anthropic: "Anthropic keys",
  xai: "xAI keys",
  moonshot: "Moonshot AI keys",
};

/** The fleet engine a provider tab belongs to; a switched-off engine hides its tab (INT-1). */
export const PROVIDER_TAB_ENGINE: Record<ProviderTab, Engine> = {
  openai: "codex",
  anthropic: "claude",
  xai: "grok",
  moonshot: "kimi",
};

export function isApiKeysTab(value: unknown): value is ApiKeysTab {
  return typeof value === "string" && (API_KEYS_TABS as readonly string[]).includes(value);
}

export function isProviderTab(value: unknown): value is ProviderTab {
  return typeof value === "string" && (PROVIDER_TABS as readonly string[]).includes(value);
}

/** Section ids on the Routing tab, including those of the retired Configure panel. */
const ROUTING_ANCHORS = new Set([
  "configuration", "service-availability", "api-state", "api-state-toggle", "exposed-apis", "backend-settings",
  "claude-proxy", "claude-engine", "grok-proxy", "grok-engine", "kimi-proxy", "kimi-engine",
]);

/** The tab that holds the section a hash names, or null when it names none. */
export function apiKeysTabForHash(hash: string): ApiKeysTab | null {
  let id = hash.replace(/^#/, "");
  try { id = decodeURIComponent(id); } catch { /* keep the raw id */ }
  if (ROUTING_ANCHORS.has(id)) return "routing";
  const provider = /^provider-([a-z]+)$/.exec(id)?.[1];
  if (isProviderTab(provider)) return provider;
  if (id === "api-keys") return "keys";
  return null;
}

/** The query string ("" or "?…") for `tab`, keeping every other parameter. */
export function apiKeysTabSearch(search: URLSearchParams, tab: ApiKeysTab): string {
  const next = new URLSearchParams(search);
  if (tab === "keys") next.delete("tab");
  else next.set("tab", tab);
  const query = next.toString();
  return query ? `?${query}` : "";
}

/** The path below the admin base of a provider's key tab: `/api-keys?tab=openai`. */
export function providerKeysPath(provider: string | null | undefined): string {
  return `/api-keys?tab=${isProviderTab(provider) ? provider : LEGACY_PROVIDER_TAB}`;
}

/**
 * The tab a URL shows. `shown` is the provider tabs whose engine is on, in
 * order. A provider tab of a switched-off engine still opens (it then says the
 * engine is off) so a link never lands somewhere else silently; the legacy
 * Provider keys tab opens its hash's provider or the first one shown.
 */
export function resolveApiKeysTab(requested: string, hash: string, shown: readonly ProviderTab[]): ApiKeysTab {
  if (isApiKeysTab(requested)) return requested;
  if (requested === LEGACY_PROVIDER_TAB) {
    const fromHash = apiKeysTabForHash(hash);
    if (fromHash && isProviderTab(fromHash)) return fromHash;
    return shown[0] ?? "openai";
  }
  return "keys";
}
