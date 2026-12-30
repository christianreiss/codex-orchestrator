/**
 * Settings — svelte-query query/mutation builders.
 *
 * One read/write pair per setting. Each mutation invalidates the
 * matching ['settings', '<slug>'] query so the form re-reads the
 * authoritative server state. The WS `settings.changed` event also
 * invalidates ['settings'] hierarchically (see lib/ws/events.ts),
 * so cross-tab edits stay in sync.
 */
import type { Engine } from "../constants/engines";
import {
  createMutation,
  createQuery,
  useQueryClient,
  type CreateMutationOptions,
} from "@tanstack/svelte-query";
import { api } from "./client";
import { expectModelDefaults, expectModelTiers } from "./answer-shape.ts";
import type {
  ApiStateValue,
  ApiSurfaceRow,
  ApiSurfacesValue,
  ApiSurfaceUpdate,
  ApiKeysInChatValue,
  AutoUpdateValue,
  LaunchPickerValue,
  CdxSilentValue,
  ClaudeSettingsValue,
  ClaudeVersionLockValue,
  CodexVersionsCheckResult,
  EngineStateChange,
  EngineStateUpdate,
  EngineStateValue,
  EngineActiveValue,
  HostOverrideCounts,
  ModelDefaultsEngine,
  ModelDefaultsUpdate,
  ModelDefaultsValue,
  QuotaModeValue,
  ReverseDnsValue,
} from "./types";
import { claudeSettingsKeys } from "./claudeSettings";

/* ─────────────────────────────── helpers ─────────────────────────────── */

type MutationOpts<T, V> = Omit<CreateMutationOptions<T, Error, V, unknown>, "mutationFn">;

/**
 * An on/off setting, written as `{ [field]: value }`. The server answers with the state it stored, so the
 * switch moves with that answer and not only with the read that follows.
 */
function toggleMutation<T extends object>(queryKey: readonly unknown[], path: string, field: "disabled" | "enabled" | "silent", opts: MutationOpts<T, boolean>) {
  const qc = useQueryClient();
  return createMutation<T, Error, boolean>(() => ({
    mutationFn: (value) => api.post<T>(path, { [field]: value }),
    ...opts,
    onSuccess: (stored, ...rest) => {
      qc.setQueryData<T>(queryKey, (old) => ({ ...old, ...stored }));
      return opts.onSuccess?.(stored, ...rest);
    },
    onSettled: (...args) => {
      void qc.invalidateQueries({ queryKey });
      opts.onSettled?.(...args);
    },
  }));
}

/* ────────────────────────── 1. API state ─────────────────────────── */

export const apiStateQueryKey = ["settings", "api-state"] as const;

export function apiStateQuery() {
  return createQuery<ApiStateValue>(() => ({
    queryKey: apiStateQueryKey,
    queryFn: () => api.get<ApiStateValue>("/admin/api/state"),
  }));
}

export function apiStateMutation(opts: MutationOpts<ApiStateValue, boolean> = {}) {
  return toggleMutation(apiStateQueryKey, "/admin/api/state", "disabled", opts);
}

/* ─────────────── 1b. Exposed APIs (surface → backend) ─────────────── */

export const apiSurfacesQueryKey = ["settings", "api-surfaces"] as const;

export function apiSurfacesQuery() {
  return createQuery<ApiSurfacesValue>(() => ({
    queryKey: apiSurfacesQueryKey,
    queryFn: () => api.get<ApiSurfacesValue>("/admin/api/surfaces"),
  }));
}

export function apiSurfaceMutation(opts: MutationOpts<ApiSurfaceRow, ApiSurfaceUpdate> = {}) {
  const qc = useQueryClient();
  return createMutation<ApiSurfaceRow, Error, ApiSurfaceUpdate>(() => ({
    mutationFn: ({ surface, ...body }) => api.post<ApiSurfaceRow>(`/admin/api/surfaces/${surface}`, body),
    ...opts,
    onSettled: (...args) => {
      void qc.invalidateQueries({ queryKey: apiSurfacesQueryKey });
      opts.onSettled?.(...args);
    },
  }));
}

/* ──────────────── 1c. Fleet engine master switches ──────────────── */
// Not the per-API kill switches below (`/admin/{openai,claude,grok}/state`):
// those stop one exposed gateway; this turns a whole engine off for the fleet.

export const engineStateQueryKey = ["settings", "engine-state"] as const;
/** Under `settings` so `engine.state.changed` and `settings.changed` refresh it. */
export const engineActiveQueryKey = ["settings", "engine-active"] as const;

/** Which engines belong to the fleet; feeds `useFleetEngines` for every viewer. */
export function engineActiveQuery() {
  return createQuery<EngineActiveValue>(() => ({
    queryKey: engineActiveQueryKey,
    queryFn: () => api.get<EngineActiveValue>("/admin/engines/active"),
  }));
}

export function engineStateQuery() {
  return createQuery<EngineStateValue>(() => ({
    queryKey: engineStateQueryKey,
    queryFn: () => api.get<EngineStateValue>("/admin/engines/state"),
  }));
}

export function engineStateMutation(
  opts: MutationOpts<EngineStateChange, EngineStateUpdate> = {},
) {
  const qc = useQueryClient();
  return createMutation<EngineStateChange, Error, EngineStateUpdate>(() => ({
    mutationFn: ({ engine, enabled }) =>
      api.post<EngineStateChange>(`/admin/engines/${engine}/state`, { enabled }),
    ...opts,
    onSettled: (...args) => {
      void qc.invalidateQueries({ queryKey: engineStateQueryKey });
      // The switch reaches every engine-scoped setting (gateway backends, model
      // defaults badges, version cards), so the whole settings tree re-reads.
      void qc.invalidateQueries({ queryKey: ["settings"] });
      opts.onSettled?.(...args);
    },
  }));
}

/* ──────────────── 1d. Fleet engine destroy ──────────────── */
// Removes an (already suspended) engine from every host; see
// docs/interface-api.md → Engine destroy.

export interface EngineDestroyProgress {
  engine: string;
  request: { request_id: string; requested_at: string; requested_by: string | null } | null;
  counts: { pending: number; running: number; done: number; failed: number };
  hosts: Array<{ host_id: number; fqdn: string; status: string; residue: string[]; reported_at: string | null }>;
}

export const engineDestroyQueryKey = (engine: string) => ["settings", "engine-destroy", engine] as const;

export function engineDestroyQuery(engine: string) {
  return createQuery<EngineDestroyProgress>(() => ({
    queryKey: engineDestroyQueryKey(engine),
    queryFn: () => api.get<EngineDestroyProgress>(`/admin/engines/${engine}/destroy`),

  }));
}

export type EngineDestroyAction =
  | { engine: string; action: "request" }
  | { engine: string; action: "purge"; force: boolean }
  | { engine: string; action: "cancel" };

export function engineDestroyMutation(opts: MutationOpts<unknown, EngineDestroyAction> = {}) {
  const qc = useQueryClient();
  return createMutation<unknown, Error, EngineDestroyAction>(() => ({
    mutationFn: (a) => {
      const base = `/admin/engines/${a.engine}/destroy`;
      if (a.action === "request") return api.post<unknown>(base, { confirm: a.engine });
      if (a.action === "purge") return api.post<unknown>(`${base}/purge`, { force: a.force });
      return api.delete<unknown>(base);
    },
    ...opts,
    onSettled: (...args) => {
      void qc.invalidateQueries({ queryKey: ["settings"] });
      opts.onSettled?.(...args);
    },
  }));
}

/* ────────────────────── 3a. Claude settings ──────────────────────── */

export const claudeSettingsQueryKey = ["settings", "claude-settings"] as const;

export function claudeSettingsQuery() {
  return createQuery<ClaudeSettingsValue>(() => ({
    queryKey: claudeSettingsQueryKey,
    queryFn: () => api.get<ClaudeSettingsValue>("/admin/claude/settings"),
  }));
}

export function claudeSettingsMutation(
  opts: MutationOpts<ClaudeSettingsValue, Partial<ClaudeSettingsValue>> = {},
) {
  const qc = useQueryClient();
  return createMutation<ClaudeSettingsValue, Error, Partial<ClaudeSettingsValue>>(() => ({
    mutationFn: (payload) => api.post<ClaudeSettingsValue>("/admin/claude/settings", payload),
    ...opts,
    onSettled: (...args) => {
      void qc.invalidateQueries({ queryKey: claudeSettingsQueryKey });
      opts.onSettled?.(...args);
    },
  }));
}

/* ─────────────────────── 3b. Fleet model defaults ─────────────────────── */

export const modelDefaultsQueryKey = (engine: ModelDefaultsEngine) =>
  ["settings", "model-defaults", engine] as const;

export function modelDefaultsQuery(engine: ModelDefaultsEngine) {
  return createQuery<ModelDefaultsValue>(() => ({
    queryKey: modelDefaultsQueryKey(engine),
    queryFn: () => api.get<unknown>(`/admin/model-defaults/${engine}`).then(expectModelDefaults),
  }));
}

export function modelDefaultsMutation(
  engine: ModelDefaultsEngine,
  opts: MutationOpts<ModelDefaultsValue, ModelDefaultsUpdate> = {},
) {
  const qc = useQueryClient();
  return createMutation<ModelDefaultsValue, Error, ModelDefaultsUpdate>(() => ({
    mutationFn: (payload) =>
      api.post<ModelDefaultsValue>(`/admin/model-defaults/${engine}`, payload),
    ...opts,
    onSettled: (...args) => {
      void qc.invalidateQueries({ queryKey: modelDefaultsQueryKey(engine) });
      if (engine === "claude") {
        void qc.invalidateQueries({ queryKey: claudeSettingsKeys.config() });
      }
      opts.onSettled?.(...args);
    },
  }));
}

/* ─────────────────── 3c. Engine versions ─────────────────── */

// One answer for all four engines: the fleet's version choice and the newest release the server knows.
// The query only reads. It runs again whenever a setting changes, and a check stores its result as one:
// while the query itself was the check, an open Engines page checked without end (2026-12-27).
export const versionsQueryKey = ["settings", "versions"] as const;

export function versionsQuery() {
  return createQuery<CodexVersionsCheckResult>(() => ({
    queryKey: versionsQueryKey,
    queryFn: () => api.get<CodexVersionsCheckResult>("/admin/versions"),
  }));
}

/** Asks every engine's release source now. The answer has the shape of the read, so it is on screen at once. */
export function versionsCheckMutation(
  opts: MutationOpts<CodexVersionsCheckResult, void> = {},
) {
  const qc = useQueryClient();
  return createMutation<CodexVersionsCheckResult, Error, void>(() => ({
    mutationFn: () => api.post<CodexVersionsCheckResult>("/admin/versions/check"),
    ...opts,
    onSuccess: (found, ...rest) => {
      qc.setQueryData<CodexVersionsCheckResult>(versionsQueryKey, found);
      return opts.onSuccess?.(found, ...rest);
    },
    onSettled: (...args) => {
      void qc.invalidateQueries({ queryKey: versionsQueryKey });
      opts.onSettled?.(...args);
    },
  }));
}

/** Where each engine's fleet version policy is written (Codex predates the `/admin/<engine>/version` shape). */
const ENGINE_VERSION_ENDPOINT = {
  codex: "/admin/codex-version",
  claude: "/admin/claude/version",
  grok: "/admin/grok/version",
  kimi: "/admin/kimi/version",
} as const;

export type VersionEngine = keyof typeof ENGINE_VERSION_ENDPOINT;

export function engineVersionMutation(
  engine: VersionEngine,
  opts: MutationOpts<ClaudeVersionLockValue, string> = {},
) {
  const qc = useQueryClient();
  return createMutation<ClaudeVersionLockValue, Error, string>(() => ({
    mutationFn: (selection) =>
      api.post<ClaudeVersionLockValue>(ENGINE_VERSION_ENDPOINT[engine], { selection }),
    ...opts,
    onSettled: (...args) => {
      void qc.invalidateQueries({ queryKey: versionsQueryKey });
      opts.onSettled?.(...args);
    },
  }));
}

/* ────────────────────────── 4. Reverse DNS ───────────────────────── */

export const reverseDnsQueryKey = ["settings", "reverse-dns"] as const;

export function reverseDnsQuery() {
  return createQuery<ReverseDnsValue>(() => ({
    queryKey: reverseDnsQueryKey,
    queryFn: () => api.get<ReverseDnsValue>("/admin/reverse-dns"),
  }));
}

export function reverseDnsMutation(opts: MutationOpts<ReverseDnsValue, boolean> = {}) {
  return toggleMutation(reverseDnsQueryKey, "/admin/reverse-dns", "enabled", opts);
}

/* ─────────────────── 4b. Host override overview ──────────────────── */

export const hostOverridesQueryKey = ["settings", "host-overrides"] as const;

/** Counts only: which fleet settings individual hosts override. */
export function hostOverridesQuery() {
  return createQuery<HostOverrideCounts>(() => ({
    queryKey: hostOverridesQueryKey,
    queryFn: () => api.get<HostOverrideCounts>("/admin/settings/host-overrides"),
  }));
}

/* ────────────────────────── 4c. Launch picker ───────────────────── */

export const launchPickerQueryKey = ["settings", "launch-picker"] as const;

export function launchPickerQuery() {
  return createQuery<LaunchPickerValue>(() => ({
    queryKey: launchPickerQueryKey,
    queryFn: () => api.get<LaunchPickerValue>("/admin/launch-picker"),
  }));
}

export function launchPickerMutation(opts: MutationOpts<LaunchPickerValue, boolean> = {}) {
  return toggleMutation(launchPickerQueryKey, "/admin/launch-picker", "enabled", opts);
}

/* ────────────────────────── 5. Auto-update ───────────────────────── */

export const autoUpdateQueryKey = ["settings", "auto-update"] as const;

export function autoUpdateQuery() {
  return createQuery<AutoUpdateValue>(() => ({
    queryKey: autoUpdateQueryKey,
    queryFn: () => api.get<AutoUpdateValue>("/admin/auto-update"),
  }));
}

export function autoUpdateMutation(opts: MutationOpts<AutoUpdateValue, boolean> = {}) {
  return toggleMutation(autoUpdateQueryKey, "/admin/auto-update", "enabled", opts);
}

/* ─────────────────── 5b. Authorization posture ───────────────────── */

/** One thing `strict` would have refused while the fleet ran `compatible`. */
export interface WouldDenyRecord {
  role: string;
  capability: string;
  route: string;
  first_seen: string;
  last_seen: string;
}

export interface AuthorizationState {
  mode: "compatible" | "strict";
  updated_at: string | null;
  would_deny: WouldDenyRecord[];
}

export const authorizationQueryKey = ["settings", "authorization"] as const;

export function authorizationQuery() {
  return createQuery<AuthorizationState>(() => ({
    queryKey: authorizationQueryKey,
    queryFn: () => api.get<AuthorizationState>("/admin/authorization"),
  }));
}

export function authorizationMutation(
  opts: MutationOpts<AuthorizationState, "compatible" | "strict"> = {},
) {
  const qc = useQueryClient();
  return createMutation<AuthorizationState, Error, "compatible" | "strict">(() => ({
    mutationFn: (mode) => api.post<AuthorizationState>("/admin/authorization", { mode }),
    ...opts,
    onSuccess: (stored, ...rest) => {
      qc.setQueryData<AuthorizationState>(authorizationQueryKey, (old) => (old ? { ...old, ...stored } : stored));
      return opts.onSuccess?.(stored, ...rest);
    },
    onSettled: (...args) => {
      void qc.invalidateQueries({ queryKey: authorizationQueryKey });
      // The posture decides what the session may do, so the console's own
      // capability list is stale the moment it changes.
      void qc.invalidateQueries({ queryKey: ["auth", "status"] });
      opts.onSettled?.(...args);
    },
  }));
}

/* ────────────────────── 6. Codex silent mode ─────────────────────── */

export const cdxSilentQueryKey = ["settings", "cdx-silent"] as const;

export function cdxSilentQuery() {
  return createQuery<CdxSilentValue>(() => ({
    queryKey: cdxSilentQueryKey,
    queryFn: () => api.get<CdxSilentValue>("/admin/cdx-silent"),
  }));
}

export function cdxSilentMutation(opts: MutationOpts<CdxSilentValue, boolean> = {}) {
  return toggleMutation(cdxSilentQueryKey, "/admin/cdx-silent", "silent", opts);
}

/* ─────────────────── 6b. Model Class Check guidance ─────────────────── */

export const modelTierCheckQueryKey = ["settings", "model-tier-check"] as const;

export const subagentModelSelectionQueryKey = ["settings", "subagent-model-selection"] as const;
export function subagentModelSelectionQuery() {
  return createQuery<ApiKeysInChatValue>(() => ({
    queryKey: subagentModelSelectionQueryKey,
    queryFn: () => api.get<ApiKeysInChatValue>("/admin/subagent-model-selection"),
  }));
}
export function subagentModelSelectionMutation(opts: MutationOpts<ApiKeysInChatValue, boolean> = {}) {
  return toggleMutation(subagentModelSelectionQueryKey, "/admin/subagent-model-selection", "enabled", opts);
}

/** One registry model as the tier board places it (`GET /admin/model-tiers`). */
export interface ModelTierModel {
  engine: Engine;
  id: string;
  label: string;
  family: string;
  status: "active" | "deprecated" | "retired";
  /** The registry's tier; `tier` is the effective one with the operator's placement. */
  default_tier: number;
  tier: number;
  /** The family member whose placement this model takes while it has none of its own. */
  inherited_from?: { id: string; label: string } | null;
  /** An account-gated model (Claude `mythos`); absent on an ungated one. */
  entitlement?: "mythos";
}
export interface ModelTiersValue {
  levels: { tier: number; work: string }[];
  models: ModelTierModel[];
  updated_at: string | null;
}
/** Under "settings": `settings.changed` refreshes it after a save anywhere. */
export const modelTiersQueryKey = ["settings", "model-tiers"] as const;
export function modelTiersQuery() {
  return createQuery<ModelTiersValue>(() => ({
    queryKey: modelTiersQueryKey,
    queryFn: () => api.get<unknown>("/admin/model-tiers").then(expectModelTiers<ModelTiersValue>),
  }));
}
/** Replaces every placement: send each model's tier; the server keeps only deviations. */
export function modelTiersMutation(opts: MutationOpts<ModelTiersValue, Record<string, Record<string, number>>> = {}) {
  const qc = useQueryClient();
  return createMutation<ModelTiersValue, Error, Record<string, Record<string, number>>>(() => ({
    mutationFn: (tiers) => api.post<unknown>("/admin/model-tiers", { tiers }).then(expectModelTiers<ModelTiersValue>),
    ...opts,
    onSuccess: (value, ...rest) => {
      qc.setQueryData(modelTiersQueryKey, value);
      opts.onSuccess?.(value, ...rest);
    },
    onSettled: (...args) => {
      void qc.invalidateQueries({ queryKey: modelTiersQueryKey });
      opts.onSettled?.(...args);
    },
  }));
}

export function modelTierCheckQuery() {
  return createQuery<ApiKeysInChatValue>(() => ({
    queryKey: modelTierCheckQueryKey,
    queryFn: () => api.get<ApiKeysInChatValue>("/admin/model-tier-check"),
  }));
}

export function modelTierCheckMutation(opts: MutationOpts<ApiKeysInChatValue, boolean> = {}) {
  return toggleMutation(modelTierCheckQueryKey, "/admin/model-tier-check", "enabled", opts);
}

/* ─────────────────── 6a. API keys supplied in chat ─────────────────── */

export const apiKeysInChatQueryKey = ["settings", "api-keys-in-chat"] as const;

export function apiKeysInChatQuery() {
  return createQuery<ApiKeysInChatValue>(() => ({
    queryKey: apiKeysInChatQueryKey,
    queryFn: () => api.get<ApiKeysInChatValue>("/admin/api-keys-in-chat"),
  }));
}

export function apiKeysInChatMutation(opts: MutationOpts<ApiKeysInChatValue, boolean> = {}) {
  return toggleMutation(apiKeysInChatQueryKey, "/admin/api-keys-in-chat", "enabled", opts);
}

/* ───────────────────────── 8. Quota mode ─────────────────────────── */

export const quotaModeQueryKey = ["settings", "quota-mode"] as const;

export function quotaModeQuery() {
  return createQuery<QuotaModeValue>(() => ({
    queryKey: quotaModeQueryKey,
    queryFn: () => api.get<QuotaModeValue>("/admin/quota-mode"),
  }));
}

export function quotaModeMutation(opts: MutationOpts<QuotaModeValue, Partial<QuotaModeValue>> = {}) {
  const qc = useQueryClient();
  return createMutation<QuotaModeValue, Error, Partial<QuotaModeValue>>(() => ({
    mutationFn: (payload) => api.post<QuotaModeValue>("/admin/quota-mode", payload),
    ...opts,
    onSettled: (...args) => {
      void qc.invalidateQueries({ queryKey: quotaModeQueryKey });
      opts.onSettled?.(...args);
    },
  }));
}

/* Grok subscription gateway and fleet version controls. */
export const kimiSettingsQueryKey = ["settings", "kimi-settings"] as const;
export const grokSettingsQueryKey = ["settings", "grok-settings"] as const;
export interface GrokGatewaySettings { default_model: string; disabled?: boolean }
export interface KimiGatewaySettings { default_model: string; disabled?: boolean }
export function grokSettingsQuery() {
  return createQuery<GrokGatewaySettings>(() => ({ queryKey: grokSettingsQueryKey, queryFn: () => api.get<GrokGatewaySettings>("/admin/grok/settings") }));
}
export function kimiSettingsQuery() {
  return createQuery<KimiGatewaySettings>(() => ({ queryKey: kimiSettingsQueryKey, queryFn: () => api.get<KimiGatewaySettings>("/admin/kimi/settings") }));
}
export function grokSettingsMutation(opts: MutationOpts<GrokGatewaySettings, Pick<GrokGatewaySettings, "default_model">> = {}) {
  const qc = useQueryClient();
  return createMutation<GrokGatewaySettings, Error, Pick<GrokGatewaySettings, "default_model">>(() => ({ mutationFn: (value) => api.post<GrokGatewaySettings>("/admin/grok/settings", value), ...opts, onSettled: (...args) => { void qc.invalidateQueries({ queryKey: grokSettingsQueryKey }); opts.onSettled?.(...args); } }));
}
/* Per-model gateway gate: a disabled model leaves `/grok/v1/models` and 403s at inference. */
export function kimiSettingsMutation(opts: MutationOpts<KimiGatewaySettings, Pick<KimiGatewaySettings, "default_model">> = {}) {
  const qc = useQueryClient();
  return createMutation<KimiGatewaySettings, Error, Pick<KimiGatewaySettings, "default_model">>(() => ({ mutationFn: (value) => api.post<KimiGatewaySettings>("/admin/kimi/settings", value), ...opts, onSettled: (...args) => { void qc.invalidateQueries({ queryKey: kimiSettingsQueryKey }); opts.onSettled?.(...args); } }));
}
/* Per-model gateway gate: a disabled model leaves `/kimi/v1/models` and 403s at inference. */
export const grokModelsQueryKey = ["settings", "grok-models"] as const;
export const kimiModelsQueryKey = ["settings", "kimi-models"] as const;
export interface GrokGatewayModel { id: string; enabled: boolean; ownedBy?: string }
export interface KimiGatewayModel { id: string; enabled: boolean; ownedBy?: string }
export interface GrokModelToggle { model: string; enabled: boolean }
export interface KimiModelToggle { model: string; enabled: boolean }
export function grokModelsQuery() {
  return createQuery<{ models: GrokGatewayModel[] }>(() => ({ queryKey: grokModelsQueryKey, queryFn: () => api.get<{ models: GrokGatewayModel[] }>("/admin/grok/models") }));
}
export function kimiModelsQuery() {
  return createQuery<{ models: KimiGatewayModel[] }>(() => ({ queryKey: kimiModelsQueryKey, queryFn: () => api.get<{ models: KimiGatewayModel[] }>("/admin/kimi/models") }));
}
export function grokModelToggleMutation(opts: MutationOpts<GrokModelToggle, GrokModelToggle> = {}) {
  const qc = useQueryClient();
  return createMutation<GrokModelToggle, Error, GrokModelToggle>(() => ({ mutationFn: ({ model, enabled }) => api.post<GrokModelToggle>(`/admin/grok/models/${encodeURIComponent(model)}/toggle`, { enabled }), ...opts, onSettled: (...args) => {
    void qc.invalidateQueries({ queryKey: grokModelsQueryKey });
    void qc.invalidateQueries({ queryKey: grokSettingsQueryKey });
    opts.onSettled?.(...args);
  } }));
}
export function kimiModelToggleMutation(opts: MutationOpts<KimiModelToggle, KimiModelToggle> = {}) {
  const qc = useQueryClient();
  return createMutation<KimiModelToggle, Error, KimiModelToggle>(() => ({ mutationFn: ({ model, enabled }) => api.post<KimiModelToggle>(`/admin/kimi/models/${encodeURIComponent(model)}/toggle`, { enabled }), ...opts, onSettled: (...args) => {
    void qc.invalidateQueries({ queryKey: kimiModelsQueryKey });
    void qc.invalidateQueries({ queryKey: kimiSettingsQueryKey });
    opts.onSettled?.(...args);
  } }));
}

/* ─────────────────────── Hosts set up by agents ─────────────────────── */

export const hostSpawnQueryKey = ["settings", "host-spawn"] as const;
export interface HostSpawnValue { enabled: boolean; vip_required: boolean }

export function hostSpawnQuery() {
  return createQuery<HostSpawnValue>(() => ({ queryKey: hostSpawnQueryKey, queryFn: () => api.get<HostSpawnValue>("/admin/host-spawn/state") }));
}

export function hostSpawnMutation(opts: MutationOpts<HostSpawnValue, boolean> = {}) {
  return toggleMutation(hostSpawnQueryKey, "/admin/host-spawn/state", "enabled", opts);
}

/* ──────────────────── Claude account-move dialog ──────────────────── */

/** `enabled`: clx turns Claude Code's "belongs to another account" dialog off. */
export const claudeAccountDialogQueryKey = ["settings", "claude-account-dialog"] as const;

export function claudeAccountDialogQuery() {
  return createQuery<ApiKeysInChatValue>(() => ({
    queryKey: claudeAccountDialogQueryKey,
    queryFn: () => api.get<ApiKeysInChatValue>("/admin/claude-account-dialog"),
  }));
}

export function claudeAccountDialogMutation(opts: MutationOpts<ApiKeysInChatValue, boolean> = {}) {
  return toggleMutation(claudeAccountDialogQueryKey, "/admin/claude-account-dialog", "enabled", opts);
}

/* ─────────── Claude's own memory and its feedback questions ─────────── */

/** `enabled`: Claude keeps notes of its own on the hosts, beside the fleet's memory. */
export const claudeOwnMemoryQueryKey = ["settings", "claude-own-memory"] as const;

export function claudeOwnMemoryQuery() {
  return createQuery<ApiKeysInChatValue>(() => ({
    queryKey: claudeOwnMemoryQueryKey,
    queryFn: () => api.get<ApiKeysInChatValue>("/admin/claude-own-memory"),
  }));
}

export function claudeOwnMemoryMutation(opts: MutationOpts<ApiKeysInChatValue, boolean> = {}) {
  return toggleMutation(claudeOwnMemoryQueryKey, "/admin/claude-own-memory", "enabled", opts);
}

/** `enabled`: Claude Code asks how a session went and whether Anthropic may look at it. */
export const claudeFeedbackSurveyQueryKey = ["settings", "claude-feedback-survey"] as const;

export function claudeFeedbackSurveyQuery() {
  return createQuery<ApiKeysInChatValue>(() => ({
    queryKey: claudeFeedbackSurveyQueryKey,
    queryFn: () => api.get<ApiKeysInChatValue>("/admin/claude-feedback-survey"),
  }));
}

export function claudeFeedbackSurveyMutation(opts: MutationOpts<ApiKeysInChatValue, boolean> = {}) {
  return toggleMutation(claudeFeedbackSurveyQueryKey, "/admin/claude-feedback-survey", "enabled", opts);
}

/* ─────────────────────── Claude auto-compact ─────────────────────── */

export type ClaudeAutoCompactWindow = "auto" | number;
export interface ClaudeAutoCompactValue {
  mode: "auto" | "per_model" | "unmanaged";
  models: Record<string, ClaudeAutoCompactWindow>;
}

export const claudeAutoCompactQueryKey = ["settings", "claude-auto-compact"] as const;

export function claudeAutoCompactQuery() {
  return createQuery<ClaudeAutoCompactValue>(() => ({
    queryKey: claudeAutoCompactQueryKey,
    queryFn: () => api.get<ClaudeAutoCompactValue>("/admin/claude-auto-compact"),
  }));
}

export function claudeAutoCompactMutation(opts: MutationOpts<ClaudeAutoCompactValue, ClaudeAutoCompactValue> = {}) {
  const qc = useQueryClient();
  return createMutation<ClaudeAutoCompactValue, Error, ClaudeAutoCompactValue>(() => ({
    mutationFn: (value) => api.post<ClaudeAutoCompactValue>("/admin/claude-auto-compact", value),
    ...opts,
    onSettled: (...args) => {
      void qc.invalidateQueries({ queryKey: claudeAutoCompactQueryKey });
      opts.onSettled?.(...args);
    },
  }));
}
