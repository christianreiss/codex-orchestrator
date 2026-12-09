/**
 * Hosts feature — svelte-query builders for the host list + per-host detail
 * routes, plus mutations for every toggle / version / model / lifecycle
 * action exposed under /admin/hosts/{id}/*.
 *
 * Each mutation factory exposes optimistic-update plumbing so the host
 * detail toggles flip instantly in the UI and roll back if the request
 * fails (using svelte-query's onMutate / onError / onSettled).
 */
import {
  createQuery,
  createMutation,
  type QueryClient,
  type QueryFunctionContext,
  type QueryKey,
} from "@tanstack/svelte-query";
import { api, ApiError } from "./client";
import { isInsecureWindowActive } from "./insecure-window";
import { engineLabel } from "../constants/engines";
import type {
  HostsListResponse,
  HostDetailResponse,
  HostAgentsExtra,
  HostSecretScope,
  HostListItem,
  HostDetail,
  HostInstallerPayload,
  HostRegisterPayload,
  HostQuickRegisterPayload,
  HostRegisterResponse,
  HostInstallerResponse,
  HostEngine,
} from "./types";

// --- query keys -----------------------------------------------------------

export const hostsKeys = {
  all: () => ["hosts"] as const,
  list: () => ["hosts", "list"] as const,
  detail: (id: number | string) => ["hosts", "detail", String(id)] as const,
  // Under ["hosts"], so the `host.updated` event refreshes it; deliberately not
  // under `detail`, whose optimistic updates cancel and rewrite that prefix.
  agentsExtra: (id: number | string) => ["hosts", "agents-extra", String(id)] as const,
  secretScope: (id: number | string) => ["hosts", "secret-scope", String(id)] as const,
  insecure: () => ["hosts", "insecure"] as const,
};

// --- queries --------------------------------------------------------------

export function withPresenceReceipt<T extends HostListItem>(host: T, previous?: HostListItem, received = Date.now()): T {
  const observed = Date.parse(host.presence_observed_at ?? "");
  const prior = Date.parse(previous?.presence_observed_at ?? "");
  const repeated = Number.isFinite(observed) && Number.isFinite(prior) && observed <= prior;
  return { ...host, presence_received_at: repeated ? previous?.presence_received_at ?? received : received };
}

/** The host list's query options, for a caller that also needs `enabled`. */
export function hostsListQueryOptions() {
  return {
    queryKey: hostsKeys.list(),
    queryFn: async ({ client, queryKey }: QueryFunctionContext): Promise<HostsListResponse> => {
      const previous = client.getQueryData<HostsListResponse>(queryKey);
      const response = await api.get<HostsListResponse>("/admin/hosts");
      const received = Date.now();
      return { ...response, hosts: response.hosts.map(host => withPresenceReceipt(host, previous?.hosts.find(h => h.id === host.id), received)) };
    },
  };
}

export function hostsListQuery() {
  return createQuery<HostsListResponse>(hostsListQueryOptions());
}

export function hostDetailQuery(
  id: number | string,
) {
  return createQuery<HostDetailResponse>({
    queryKey: hostsKeys.detail(id),
    queryFn: async ({ client, queryKey }) => {
      const previous = client.getQueryData<HostDetailResponse>(queryKey);
      const response = await api.get<HostDetailResponse>(`/admin/hosts/${id}/detail`);
      return { ...response, host: withPresenceReceipt(response.host, previous?.host) };
    },

    enabled: id !== undefined && id !== null && String(id) !== "",

  });
}

// --- create / delete ------------------------------------------------------

export function createRegisterHostMutation() {
  return createMutation<HostRegisterResponse, ApiError, HostRegisterPayload>({
    mutationFn: (payload) =>
      api.post<HostRegisterResponse>("/admin/hosts/register", payload),
  });
}

export function createQuickRegisterMutation() {
  return createMutation<
    HostRegisterResponse,
    ApiError,
    HostQuickRegisterPayload
  >({
    mutationFn: (payload) =>
      api.post<HostRegisterResponse>("/admin/hosts/quick-register", payload),
  });
}

export function createDeleteHostMutation(qc: QueryClient) {
  return createMutation<void, ApiError, { id: number | string }>({
    mutationFn: ({ id }) => api.delete<void>(`/admin/hosts/${id}`),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: hostsKeys.all() });
    },
  });
}

export function createReleaseIpBindingMutation(qc: QueryClient) {
  return createMutation<
    { host: HostDetail },
    ApiError,
    { id: number | string }
  >({
    mutationFn: ({ id }) =>
      api.post<{ host: HostDetail }>(`/admin/hosts/${id}/release-ip-binding`),
    onSuccess: (_data, vars) => {
      void qc.invalidateQueries({ queryKey: hostsKeys.detail(vars.id) });
      void qc.invalidateQueries({ queryKey: hostsKeys.list() });
    },
  });
}

export function createMintInstallerMutation(qc: QueryClient) {
  return createMutation<
    HostInstallerResponse,
    ApiError,
    { id: number | string } & HostInstallerPayload
  >({
    mutationFn: ({ id, engines, curl_insecure }) => {
      const payload: HostInstallerPayload = {};
      if (engines && engines.length) payload.engines = engines;
      if (typeof curl_insecure === "boolean") payload.curl_insecure = curl_insecure;
      return api.post<HostInstallerResponse>(
        `/admin/hosts/${id}/installer`,
        Object.keys(payload).length ? payload : undefined,
      );
    },
    onSuccess: (_data, vars) => {
      void qc.invalidateQueries({ queryKey: hostsKeys.detail(vars.id) });
      void qc.invalidateQueries({ queryKey: hostsKeys.list() });
    },
  });
}

export function createHostEnginesMutation(qc: QueryClient) {
  return createMutation<
    { host: HostDetail },
    ApiError,
    { id: number | string; engines: HostEngine[] },
    { previous?: HostDetailResponse }
  >({
    mutationFn: ({ id, engines }) =>
      api.post<{ host: HostDetail }>(`/admin/hosts/${id}/engines`, { engines }),
    onMutate: async ({ id, engines }) => {
      await qc.cancelQueries({ queryKey: hostsKeys.detail(id) });
      const previous = qc.getQueryData<HostDetailResponse>(
        hostsKeys.detail(id),
      );
      if (previous?.host) {
        qc.setQueryData<HostDetailResponse>(hostsKeys.detail(id), {
          ...previous,
          host: {
            ...previous.host,
            engines: engines.join(","),
            engines_list: engines,
          },
        });
      }
      return { previous };
    },
    onError: (_err, vars, ctx) => {
      if (ctx?.previous) qc.setQueryData(hostsKeys.detail(vars.id), ctx.previous);
    },
    onSettled: (_d, _e, vars) => {
      void qc.invalidateQueries({ queryKey: hostsKeys.detail(vars.id) });
      void qc.invalidateQueries({ queryKey: hostsKeys.list() });
      void qc.invalidateQueries({ queryKey: ["agent-messaging"] });
    },
  });
}

// --- generic optimistic boolean-toggle factory ----------------------------

type BoolToggleField =
  | "secure"
  | "vip"
  | "roaming"
  | "auto_update"
  | "curl_insecure"
  | "browseros_mcp"
  | "allow";

type ToggleEndpointPath =
  | "secure"
  | "vip"
  | "roaming"
  | "auto-update"
  | "curl-insecure"
  | "browseros-mcp"
  | "agent-messaging";

interface ToggleConfig {
  endpoint: ToggleEndpointPath;
  /** Field on HostDetail to flip in the cache. */
  detailField: keyof HostDetail;
  /** Body key sent to the backend. */
  bodyKey: BoolToggleField | "enabled";
  /** Other feature roots whose state changes with this host toggle. */
  extraInvalidations?: QueryKey[];
}

interface ToggleVars {
  id: number | string;
  value: boolean;
}

/**
 * Build a mutation that optimistically toggles a boolean field on a host.
 *
 * onMutate snapshots the cached detail entry, writes the new value, and
 * returns the previous value so onError can roll it back. onSettled forces
 * a refresh from the server.
 */
function makeBoolToggle(qc: QueryClient, cfg: ToggleConfig) {
  return createMutation<
    unknown,
    ApiError,
    ToggleVars,
    { previous?: HostDetailResponse }
  >({
    mutationFn: ({ id, value }) =>
      api.post(`/admin/hosts/${id}/${cfg.endpoint}`, { [cfg.bodyKey]: value }),
    onMutate: async ({ id, value }) => {
      await qc.cancelQueries({ queryKey: hostsKeys.detail(id) });
      const previous = qc.getQueryData<HostDetailResponse>(
        hostsKeys.detail(id),
      );
      if (previous && previous.host) {
        qc.setQueryData<HostDetailResponse>(hostsKeys.detail(id), {
          ...previous,
          host: { ...previous.host, [cfg.detailField]: value } as HostDetail,
        });
      }
      return { previous };
    },
    onError: (_err, vars, ctx) => {
      if (ctx?.previous) {
        qc.setQueryData(hostsKeys.detail(vars.id), ctx.previous);
      }
    },
    onSettled: (_data, _err, vars) => {
      void qc.invalidateQueries({ queryKey: hostsKeys.detail(vars.id) });
      void qc.invalidateQueries({ queryKey: hostsKeys.list() });
      for (const queryKey of cfg.extraInvalidations ?? []) {
        void qc.invalidateQueries({ queryKey });
      }
    },
  });
}

export function createSecureToggleMutation(qc: QueryClient) {
  return makeBoolToggle(qc, {
    endpoint: "secure",
    detailField: "secure",
    bodyKey: "secure",
    extraInvalidations: [["agent-messaging"]],
  });
}

export function createVipToggleMutation(qc: QueryClient) {
  return makeBoolToggle(qc, {
    endpoint: "vip",
    detailField: "vip",
    bodyKey: "vip",
  });
}

export function createRoamingToggleMutation(qc: QueryClient) {
  return makeBoolToggle(qc, {
    endpoint: "roaming",
    detailField: "allow_roaming_ips",
    bodyKey: "allow",
  });
}

export function createAutoUpdateToggleMutation(qc: QueryClient) {
  return createMutation<
    unknown,
    ApiError,
    ToggleVars,
    { previous?: HostDetailResponse }
  >({
    mutationFn: ({ id, value }) =>
      api.post(`/admin/hosts/${id}/auto-update`, { override: value }),
    onMutate: async ({ id, value }) => {
      await qc.cancelQueries({ queryKey: hostsKeys.detail(id) });
      const previous = qc.getQueryData<HostDetailResponse>(
        hostsKeys.detail(id),
      );
      if (previous && previous.host) {
        qc.setQueryData<HostDetailResponse>(hostsKeys.detail(id), {
          ...previous,
          host: {
            ...previous.host,
            auto_update_override: value,
            effective_auto_update_enabled: value,
          },
        });
      }
      return { previous };
    },
    onError: (_err, vars, ctx) => {
      if (ctx?.previous)
        qc.setQueryData(hostsKeys.detail(vars.id), ctx.previous);
    },
    onSettled: (_d, _e, vars) => {
      void qc.invalidateQueries({ queryKey: hostsKeys.detail(vars.id) });
      void qc.invalidateQueries({ queryKey: hostsKeys.list() });
    },
  });
}

export function createCurlInsecureToggleMutation(qc: QueryClient) {
  return makeBoolToggle(qc, {
    endpoint: "curl-insecure",
    detailField: "curl_insecure",
    bodyKey: "allow",
  });
}

export function createBrowserOsMcpToggleMutation(qc: QueryClient) {
  return makeBoolToggle(qc, {
    endpoint: "browseros-mcp",
    detailField: "browseros_mcp_enabled",
    bodyKey: "browseros_mcp",
  });
}

// --- version / model / reverse-dns / agents-version ----------------------

export function createReverseDnsMutation(qc: QueryClient) {
  return createMutation<
    unknown,
    ApiError,
    { id: number | string; mode: "global" | "enabled" | "disabled" }
  >({
    mutationFn: ({ id, mode }) =>
      api.post(`/admin/hosts/${id}/reverse-dns`, { mode }),
    onSuccess: (_d, vars) => {
      void qc.invalidateQueries({ queryKey: hostsKeys.detail(vars.id) });
      void qc.invalidateQueries({ queryKey: hostsKeys.list() });
    },
  });
}

export function createModelOverrideMutation(qc: QueryClient) {
  return createMutation<
    unknown,
    ApiError,
    {
      id: number | string;
      engine?: "codex" | "claude" | "grok" | "kimi";
      model?: string | null;
      reasoning_effort?: string | null;
    }
  >({
    mutationFn: ({ id, engine, model, reasoning_effort }) => {
      // Each key is only included when the caller actually means to touch
      // it, so a reasoning-effort-only save can't silently clear the model
      // override (and vice versa) — the backend treats an omitted key as
      // "leave alone" and an explicit `null` as "clear", so collapsing
      // `undefined` into a forced `null` here would corrupt that contract.
      const body =
        engine === "kimi"
          ? { ...(model !== undefined ? { kimi_model_override: model } : {}), ...(reasoning_effort !== undefined ? { kimi_reasoning_effort_override: reasoning_effort } : {}) }
          : engine === "grok"
          ? { ...(model !== undefined ? { grok_model_override: model } : {}), ...(reasoning_effort !== undefined ? { grok_reasoning_effort_override: reasoning_effort } : {}) }
          : engine === "claude"
          ? { ...(model !== undefined ? { claude_model_override: model } : {}) }
          : {
              ...(model !== undefined ? { model_override: model } : {}),
              ...(reasoning_effort !== undefined ? { reasoning_effort_override: reasoning_effort } : {}),
            };
      return api.post(`/admin/hosts/${id}/model`, body);
    },
    onSuccess: (_d, vars) => {
      void qc.invalidateQueries({ queryKey: hostsKeys.detail(vars.id) });
      void qc.invalidateQueries({ queryKey: hostsKeys.list() });
    },
  });
}

export function createCodexVersionMutation(qc: QueryClient) {
  return createMutation<
    unknown,
    ApiError,
    { id: number | string; version: string | null }
  >({
    mutationFn: ({ id, version }) =>
      api.post(`/admin/hosts/${id}/codex-version`, { selection: version }),
    onSuccess: (_d, vars) => {
      void qc.invalidateQueries({ queryKey: hostsKeys.detail(vars.id) });
      void qc.invalidateQueries({ queryKey: hostsKeys.list() });
    },
  });
}

export function createClaudeVersionMutation(qc: QueryClient) {
  return createMutation<
    unknown,
    ApiError,
    { id: number | string; version: string | null }
  >({
    mutationFn: ({ id, version }) =>
      api.post(`/admin/hosts/${id}/claude-version`, {
        selection: version,
      }),
    onSuccess: (_d, vars) => {
      void qc.invalidateQueries({ queryKey: hostsKeys.detail(vars.id) });
      void qc.invalidateQueries({ queryKey: hostsKeys.list() });
    },
  });
}

export function createGrokVersionMutation(qc: QueryClient) {
  return createMutation<unknown, ApiError, { id: number | string; version: string | null }>({
    mutationFn: ({ id, version }) => api.post(`/admin/hosts/${id}/grok-version`, { selection: version }),
    onSuccess: (_data, vars) => {
      void qc.invalidateQueries({ queryKey: hostsKeys.detail(vars.id) });
      void qc.invalidateQueries({ queryKey: hostsKeys.list() });
    },
  });
}

export function createKimiVersionMutation(qc: QueryClient) {
  return createMutation<unknown, ApiError, { id: number | string; version: string | null }>({
    mutationFn: ({ id, version }) => api.post(`/admin/hosts/${id}/kimi-version`, { selection: version }),
    onSuccess: (_data, vars) => {
      void qc.invalidateQueries({ queryKey: hostsKeys.detail(vars.id) });
      void qc.invalidateQueries({ queryKey: hostsKeys.list() });
    },
  });
}

export function createAgentsVersionMutation(qc: QueryClient) {
  return createMutation<
    unknown,
    ApiError,
    { id: number | string; document_id: number | null }
  >({
    mutationFn: ({ id, document_id }) =>
      api.post(`/admin/hosts/${id}/agents-version`, {
        selection: document_id,
      }),
    onSuccess: (_d, vars) => {
      void qc.invalidateQueries({ queryKey: hostsKeys.detail(vars.id) });
    },
  });
}

// --- per-host agent instructions ------------------------------------------

export function hostAgentsExtraQuery(id: number | string) {
  return createQuery<HostAgentsExtra>({
    queryKey: hostsKeys.agentsExtra(id),
    queryFn: () => api.get<HostAgentsExtra>(`/admin/hosts/${id}/agents-extra`),
    enabled: String(id) !== "",
  });
}

export function createHostAgentsExtraMutation(qc: QueryClient) {
  return createMutation<HostAgentsExtra, ApiError, { id: number | string; content: string | null }>({
    mutationFn: ({ id, content }) => api.put<HostAgentsExtra>(`/admin/hosts/${id}/agents-extra`, { content }),
    onSuccess: (data, vars) => {
      qc.setQueryData(hostsKeys.agentsExtra(vars.id), data);
    },
  });
}

// --- per-host secret scope -----------------------------------------------

export function hostSecretScopeQuery(id: number | string) {
  return createQuery<HostSecretScope>({
    queryKey: hostsKeys.secretScope(id),
    queryFn: () => api.get<HostSecretScope>(`/admin/hosts/${id}/secret-scope`),
    enabled: String(id) !== "",
  });
}

export function createHostSecretScopeMutation(qc: QueryClient) {
  return createMutation<HostSecretScope, ApiError, { id: number | string; scope: string[] | null }>({
    mutationFn: ({ id, scope }) => api.put<HostSecretScope>(`/admin/hosts/${id}/secret-scope`, { scope }),
    onSuccess: (data, vars) => {
      qc.setQueryData(hostsKeys.secretScope(vars.id), data);
    },
  });
}

/** One entry per line or comma; blanks dropped. The server normalizes and validates. */
export function parseSecretScopeDraft(text: string): string[] {
  return text
    .split(/[\n,]/)
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
}

// --- helpers --------------------------------------------------------------

// Pure, so the Overview's "Needs you" signals can share it (dashboard/needs-you-signals.ts).
export { isInsecureWindowActive };

/** Engine list as canonical lowercase strings. */
export function hostEngines(
  h: Pick<HostListItem, "engines_list" | "engines">,
): string[] {
  const list = Array.isArray(h.engines_list) ? h.engines_list : [];
  if (list.length > 0) return list as string[];
  if (typeof h.engines === "string" && h.engines.trim() !== "") {
    return h.engines
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

export interface HostCxxWrapperState {
  display: string;
  drift: boolean;
}

/** A shared cxx binary is reported through the engine telemetry fields. */
export function hostCxxWrapperState(
  host: Pick<HostListItem, "engines_list" | "engines" | "wrapper_version" | "claude_wrapper_version" | "grok_wrapper_version" | "kimi_wrapper_version">,
): HostCxxWrapperState {
  const versions = { codex: host.wrapper_version, claude: host.claude_wrapper_version, grok: host.grok_wrapper_version, kimi: host.kimi_wrapper_version };
  const enabled = hostEngines(host).filter((engine): engine is HostEngine => engine in versions);
  const reported = enabled.map((engine) => versions[engine] ?? null);
  const drift = reported.some(Boolean) && new Set(reported).size > 1;
  if (drift) return { display: `${enabled.map((engine) => `${engineLabel(engine)} ${versions[engine] ?? "—"}`).join(" · ")} (migration drift)`, drift: true };
  return { display: reported.find(Boolean) ?? "—", drift: false };
}

export type HostStatusKind = "online" | "offline" | "auth-missing";

function parseHostTime(value: string | null | undefined): number | null {
  if (!value) return null;
  const ts = Date.parse(value);
  return Number.isNaN(ts) ? null : ts;
}

export function hostLatestRefresh(
  host: Pick<HostListItem, "last_refresh" | "claude_last_refresh" | "grok_last_refresh" | "kimi_last_refresh">,
): string | null {
  const values = [host.last_refresh, host.claude_last_refresh, host.grok_last_refresh, host.kimi_last_refresh];
  return values.filter((value): value is string => parseHostTime(value) !== null)
    .sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? null;
}

/** Last genuine authenticated contact, distinct from connection state. */
export function hostLastSeenMs(host: Partial<HostListItem>): number | null {
  return parseHostTime(host.last_contact_at);
}

export function hostLastSeen(host: Partial<HostListItem>): string | null {
  const ms = hostLastSeenMs(host);
  return ms === null ? null : new Date(ms).toISOString();
}

export function hostHasRequiredAuth(
  host: Pick<HostListItem, "engines_list" | "engines" | "canonical_digest" | "claude_canonical_digest" | "grok_canonical_digest" | "kimi_canonical_digest" | "authed">,
): boolean {
  if (host.authed === false) return false;
  const engines = hostEngines(host);
  return (engines.length ? engines : ["codex"]).every((engine) => {
    if (engine === "grok") return Boolean(host.grok_canonical_digest);
    if (engine === "kimi") return Boolean(host.kimi_canonical_digest);
    if (engine === "claude") return Boolean(host.claude_canonical_digest);
    if (engine === "codex") return Boolean(host.canonical_digest);
    return true;
  });
}

export function hostStatusKind(host: HostListItem, nowMs = Date.now()): HostStatusKind {
  const raw = (host.status ?? "").toLowerCase();
  if (raw === "offline" || raw === "stale" || raw === "disabled") return "offline";
  if (host.presence !== "online") return "offline";
  if (host.presence_source === "connection") return "online";
  const observed = parseHostTime(host.presence_observed_at);
  const now = observed !== null && host.presence_received_at !== undefined
    ? observed + Math.max(0, nowMs - host.presence_received_at) : nowMs;
  const heartbeat = parseHostTime(host.presence_heartbeat_at);
  const seconds = host.presence_fresh_seconds ?? 45;
  if (heartbeat !== null && heartbeat <= now && Number.isFinite(seconds) && seconds > 0 && now - heartbeat < seconds * 1000) return "online";
  return "offline";
}

export function hostStatusLabel(host: HostListItem): string {
  const kind = hostStatusKind(host);
  if (kind === "online") return "Online";
  if (kind === "auth-missing") return "Auth missing";
  return "Offline";
}

/** Classify a host into one of the filter-chip buckets. */
export type HostFilterId =
  | "all"
  | "online"
  | "offline"
  | "secure"
  | "insecure"
  | "unprovisioned"
  | "vip"
  | "roaming";

export function hostMatchesFilter(
  host: HostListItem,
  filter: HostFilterId,
  nowMs = Date.now(),
): boolean {
  switch (filter) {
    case "all":
      return true;
    case "online":
      return hostStatusKind(host, nowMs) === "online";
    case "offline":
      return hostStatusKind(host, nowMs) === "offline";
    case "secure":
      return host.secure === true;
    case "insecure":
      return host.secure === false || isInsecureWindowActive(host);
    case "unprovisioned":
      return !hostHasRequiredAuth(host);
    case "vip":
      return host.vip === true;
    case "roaming":
      return host.allow_roaming_ips === true;
    default:
      return true;
  }
}
