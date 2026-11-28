/**
 * Gateway key endpoints.
 *
 * Namespaced per API: the backend exposes parallel routes under
 * `/admin/openai/...` (OpenAI), `/admin/claude/...` (Anthropic),
 * `/admin/grok/...` and `/admin/kimi/...`. The prefixes stay literal here so
 * the API's frontend-path-coverage test can resolve every call to a route;
 * `gateway-model.ts` keeps the same map for the UI.
 * `backend_engine`, `source` and `fallback` route each key independently.
 */
import { api } from "./client";
import type {
  AdminApiKey,
  AdminApiKeyCreated,
  ApiKeyEngine,
  CreateApiKeyPayload,
  UpdateApiKeyPayload,
} from "./types";

const PREFIX: Record<ApiKeyEngine, string> = {
  openai: "/admin/openai",
  claude: "/admin/claude",
  grok: "/admin/grok",
  kimi: "/admin/kimi",
};

/** Stable query keys; mirrors the WS invalidation entries in `lib/ws/events.ts`. */
export const keyQueryKeys = {
  list: (engine: ApiKeyEngine) => ["keys", engine, "list"] as const,
  state: (engine: ApiKeyEngine) => ["keys", engine, "state"] as const,
};

export const keysApi = {
  list: (engine: ApiKeyEngine) =>
    api.get<AdminApiKey[]>(`${PREFIX[engine]}/keys`),

  create: (engine: ApiKeyEngine, payload: CreateApiKeyPayload) =>
    api.post<AdminApiKeyCreated>(`${PREFIX[engine]}/keys`, payload),

  /** Edit name and routing in place (`keys.manage`); returns the record. */
  update: (engine: ApiKeyEngine, id: number, payload: UpdateApiKeyPayload) =>
    api.patch<AdminApiKey>(`${PREFIX[engine]}/keys/${id}`, payload),

  toggle: (engine: ApiKeyEngine, id: number, active: boolean) =>
    api.post<{ message?: string }>(`${PREFIX[engine]}/keys/${id}/toggle`, {
      active,
    }),

  remove: (engine: ApiKeyEngine, id: number) =>
    api.delete<{ message?: string }>(`${PREFIX[engine]}/keys/${id}`),
};

/** Pretty label for the engine — used by toast copy + section headers. */
export function engineLabel(engine: ApiKeyEngine): string {
  return { openai: "OpenAI", claude: "Claude", grok: "Grok", kimi: "Kimi Code" }[engine];
}

/** Coerce DB-flavoured truthy values into a real boolean. */
export function isActive(record: AdminApiKey): boolean {
  const v = record.is_active;
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return v !== 0;
  return false;
}
