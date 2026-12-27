/**
 * The tabs of API keys and how a URL selects one: `?tab=` (the default tab stays out of the query) or
 * the hash of the section a link names. The providers share one tab, a group each, so links from the
 * time when every provider had its own (`?tab=xai`) open that tab at the provider's group.
 *
 * Import-free so `node --test` loads it.
 */
export const PROVIDERS = ["openai", "anthropic", "xai", "moonshot"] as const;
export type Provider = (typeof PROVIDERS)[number];

export const API_KEYS_TABS = ["keys", "routing", "provider-keys"] as const;
export type ApiKeysTab = (typeof API_KEYS_TABS)[number];

export const API_KEYS_TAB_LABEL: Record<ApiKeysTab, string> = { keys: "App keys", routing: "Who answers", "provider-keys": "Provider keys" };

export const isApiKeysTab = (value: unknown): value is ApiKeysTab => (API_KEYS_TABS as readonly unknown[]).includes(value);
export const isProvider = (value: unknown): value is Provider => (PROVIDERS as readonly unknown[]).includes(value);

/** Section ids on the Who answers tab, including those of the retired Configure panel. */
const ROUTING_ANCHORS = new Set([
  "configuration", "service-availability", "api-state", "api-state-toggle", "exposed-apis", "backend-settings",
  "claude-proxy", "claude-engine", "grok-proxy", "grok-engine", "kimi-proxy", "kimi-engine",
]);

/** The provider a `#provider-<id>` hash names. */
export function providerForHash(hash: string): Provider | null {
  const id = /^#?provider-([a-z]+)$/.exec(hash)?.[1];
  return isProvider(id) ? id : null;
}

/** The tab that holds the section a hash names, or null when it names none. */
export function apiKeysTabForHash(hash: string): ApiKeysTab | null {
  let id = hash.replace(/^#/, "");
  try { id = decodeURIComponent(id); } catch { /* keep the raw id */ }
  if (ROUTING_ANCHORS.has(id)) return "routing";
  if (providerForHash(id)) return "provider-keys";
  return id === "api-keys" ? "keys" : null;
}

/** The tab a URL shows. A provider's own old tab value is the Provider keys tab. */
export function resolveApiKeysTab(requested: string): ApiKeysTab {
  if (isApiKeysTab(requested)) return requested;
  return isProvider(requested) ? "provider-keys" : "keys";
}

/** The query string ("" or "?…") for `tab`, keeping every other parameter. */
export function apiKeysTabSearch(search: URLSearchParams, tab: ApiKeysTab): string {
  const next = new URLSearchParams(search);
  if (tab === "keys") next.delete("tab");
  else next.set("tab", tab);
  const query = next.toString();
  return query ? `?${query}` : "";
}

/** The path below the admin base of a provider's keys: `/api-keys?tab=provider-keys#provider-openai`. */
export function providerKeysPath(provider: string | null | undefined): string {
  return `/api-keys?tab=provider-keys${isProvider(provider) ? `#provider-${provider}` : ""}`;
}
