/**
 * Every retired admin URL and where it lives now.
 *
 * One pure function answers for all of them, and the catch-all route
 * (`routes/[...legacy]/+page.ts`) applies it. A retired URL therefore needs no
 * stub page of its own: SvelteKit only matches a route that has a component,
 * so per-URL redirect stubs used to rot as 2-line files across the tree.
 */

/** Section hashes and `?tab=` values from the retired Settings hub. */
const SETTINGS_SECTION_DESTINATIONS: Record<string, string> = {
  "api-state": "/api-keys?tab=routing#api-state",
  "openai-engine": "/api-keys?tab=routing#backend-settings",
  "engine-state": "/engines#engine-state",
  "claude-engine": "/api-keys?tab=routing#claude-engine",
  "agent-messaging": "/agent-messaging",
  "codex-model-defaults": "/engines#codex-defaults",
  "claude-model-defaults": "/engines#claude-defaults",
  "codex-version": "/engines#codex-version",
  "claude-version": "/engines#claude-version",
  "cdx-silent": "/engines#codex-defaults",
  quotas: "/limits#quota-enforcement",
  "claude-fleet-settings": "/engines#claude-client",
  // Rows of the current Settings page (auto-update, reverse-dns, insecure-approval, prune-policy, ...)
  // are not listed: the page itself opens the tab that holds the hash (settings-anchors.ts).
  "log-retention": "/settings#retention",
};

/** Maps a retired `/settings?tab=…#section` bookmark; null when the URL is a current Settings URL. */
export function settingsLegacyTarget(search: URLSearchParams, hash = ""): string | null {
  const section = decodeURIComponent(hash.replace(/^#/, ""));
  if (SETTINGS_SECTION_DESTINATIONS[section]) return SETTINGS_SECTION_DESTINATIONS[section]!;
  switch (search.get("tab")) {
    case "engines":
    case "codex":
    case "claude": return "/engines";
    case "fleet-policy": return "/settings";
    case "claude-config": return "/engines#claude-client";
    case "availability":
    case "general": return "/api-keys?tab=routing#service-availability";
    default: return null;
  }
}

const LIBRARY_TYPES = new Set(["skills", "subagents", "commands", "output-styles"]);

function withQuery(path: string, search: URLSearchParams, extra?: Record<string, string>): string {
  const merged = new URLSearchParams(search);
  for (const [key, value] of Object.entries(extra ?? {})) merged.set(key, value);
  const query = merged.toString();
  if (!query) return path;
  const [route, hash] = path.split("#");
  return `${route}${route!.includes("?") ? "&" : "?"}${query}${hash ? `#${hash}` : ""}`;
}

/** Hashes of the retired "Configure" panel; they are sections of API keys, "Who answers" now. */
const API_KEY_CONFIG_ANCHORS = new Set(["configuration", "service-availability", "api-state", "exposed-apis", "backend-settings", "claude-proxy", "claude-engine", "grok-proxy", "grok-engine", "kimi-proxy", "kimi-engine"]);

/** Provider keys was its own page; it is a tab of API keys now, with one group per provider (`#provider-<id>`). */
function providerKeysTarget(hash: string): string {
  return `/api-keys?tab=provider-keys${/^#provider-(openai|anthropic|xai|moonshot)$/.test(hash) ? hash : ""}`;
}

/** `/access` was one page with `#people`, `#api-keys` and `#secrets` sections; each is a page now. */
function accessTarget(search: URLSearchParams, hash: string): string {
  const section = decodeURIComponent(hash.replace(/^#/, ""));
  if (section === "secrets") return withQuery("/secrets", search);
  if (section === "api-keys") return withQuery("/api-keys", search);
  if (API_KEY_CONFIG_ANCHORS.has(section)) return `${withQuery("/api-keys", search, { tab: "routing" })}#${section}`;
  if (section === "people") return withQuery("/people", search);
  if (search.has("dialog")) return withQuery("/api-keys", search);
  return withQuery("/people", search);
}

/**
 * The retired Remote sessions view of `/agents` (PLAN WA6): its sessions are
 * rows of the one Agents list now. `?view=remote` becomes the list,
 * `?remote=<id>` stays (the list opens that daemon conversation) and
 * `?host=<id>` opens the Start agent sheet for that host. Returns the
 * canonical query and the host to start on, or null when nothing is retired.
 */
export function agentsDeepLink(search: URLSearchParams): { search: URLSearchParams; startHost: number | null } | null {
  const remoteView = search.get("view") === "remote";
  const host = search.get("host");
  if (!remoteView && host === null) return null;
  const next = new URLSearchParams(search);
  if (remoteView) next.delete("view");
  next.delete("host");
  const id = Number(host);
  return { search: next, startHost: Number.isInteger(id) && id > 0 ? id : null };
}

/**
 * The current location of a retired URL, or null when the path was never a
 * route. `pathname` is base-relative (no `/admin`).
 */
export function legacyTarget(pathname: string, search = new URLSearchParams(), hash = ""): string | null {
  const path = pathname.replace(/\/+$/, "") || "/";
  const segments = path.split("/").filter(Boolean);
  const [head = "", second, third] = segments;

  switch (head) {
    case "clients": return withQuery("/agents", search);
    case "topology": return withQuery("/agents", search, { view: "graph" });
    case "feedback": return withQuery("/reports", search);
    case "logs": return withQuery("/activity", search, { type: "changes" });
    case "access": return accessTarget(search, hash);
    case "provider-keys": return segments.length === 1 ? providerKeysTarget(hash) : null;
    case "users": return withQuery("/people", search);
    case "policies": return hash ? `/settings${hash}` : "/settings";
    case "quick-settings": return "/engines#defaults";
    case "instructions": return "/library/agent-rules";
    case "memories": return withQuery("/library", search, { type: "memories", ...(second === "new" ? { dialog: "new" } : {}) });
    case "hosts": return second === "new" ? "/hosts?add=1" : null;
    case "settings":
      if (second === "users") return "/people";
      return segments.length === 1 ? settingsLegacyTarget(search, hash) : null;
    case "account":
      if (second === "theme") return "/account#appearance";
      if (second === "devices") return "/account#devices";
      if (second === "password" || second === "passkeys") return "/account#security";
      return null;
    case "authoring": {
      if (second === "agents") return "/library/agent-rules";
      if (second === "memories") return withQuery("/library", search, { type: "memories" });
      if (second === "settings") return "/engines#claude-client";
      if (second && LIBRARY_TYPES.has(second)) return legacyTarget(`/${second}${third ? `/${third}` : ""}`, search, hash);
      return withQuery("/library", search, { type: "skills" });
    }
    case "projects": {
      if (!second) return null;
      const slug = encodeURIComponent(decodeURIComponent(second));
      switch (third) {
        case "todos": return `/projects/${slug}/board`;
        case "notes": return `/projects/${slug}/documents?kind=notes`;
        case "files": return `/projects/${slug}/documents?kind=files`;
        case "feedback": return `/projects/${slug}/reports`;
        default: return null;
      }
    }
    default:
      if (LIBRARY_TYPES.has(head)) {
        // "new" opens the form; a document that really is called that keeps its address under /library.
        if (second === "new") return withQuery("/library", search, { type: head, dialog: "new" });
        return second
          ? `/library/${head}/${second}`
          : withQuery("/library", search, { type: head });
      }
      return null;
  }
}
