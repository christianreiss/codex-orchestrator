/**
 * The three tabs of API keys and how a URL selects one: `?tab=` (the default
 * tab stays out of the query) or, for links that predate the tabs, the hash of
 * the section they point at.
 *
 * Import-free so `node --test` loads it.
 */
export const API_KEYS_TABS = ["keys", "routing", "provider-keys"] as const;
export type ApiKeysTab = (typeof API_KEYS_TABS)[number];

export const API_KEYS_TAB_LABEL: Record<ApiKeysTab, string> = {
  keys: "Gateway keys",
  routing: "Routing",
  "provider-keys": "Provider keys",
};

export function isApiKeysTab(value: unknown): value is ApiKeysTab {
  return typeof value === "string" && (API_KEYS_TABS as readonly string[]).includes(value);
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
  if (/^provider-[a-z]+$/.test(id)) return "provider-keys";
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
