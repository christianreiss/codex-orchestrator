import type { Engine } from "../constants/engines";
import { createMutation, createQuery, type QueryClient } from "@tanstack/svelte-query";
import { api, type ApiError } from "./client";

export interface SetupCheck {
  id: string;
  label: string;
  ok: boolean;
  critical: boolean;
  detail: string;
}

export interface SetupAction {
  id: string;
  complete: boolean;
  label: string;
  href: string;
}

/** Wizard step ids, in order. Mirrors SETUP_WIZARD_STEPS on the server. */
export const SETUP_STEPS = [
  "infrastructure",
  "owner",
  "engines",
  "auth",
  "defaults",
  "policy",
  "modules",
  "collaboration",
  "host",
] as const;

export type SetupStep = (typeof SETUP_STEPS)[number];

export function isSetupStep(value: unknown): value is SetupStep {
  return typeof value === "string" && (SETUP_STEPS as readonly string[]).includes(value);
}

export interface SetupWizardState {
  completed_at: string | null;
  dismissed_at: string | null;
  last_step: SetupStep | null;
  /** `[]` is a real answer ("no engines yet"); `null` means "not asked". */
  engines: (Engine)[] | null;
}

export interface SetupStatus {
  critical_complete: boolean;
  owner_created: boolean;
  setup_complete: boolean;
  checks: SetupCheck[];
  configured_engines: string[];
  /**
   * The engines this fleet runs: the wizard answer when one exists, else the
   * server's `DEFAULT_HOST_ENGINES`. Optional only while an older API is served;
   * read it through `defaultEnginesOf`.
   */
  default_engines?: (Engine)[];
  canonical_auth: { codex: boolean; claude: boolean; grok?: boolean; kimi?: boolean };
  /**
   * Each engine's stored credentials. Optional only while an older API is
   * served; read it through `credentialStateOf`.
   */
  credentials?: Partial<Record<Engine, CredentialState>>;
  /**
   * Whether the auth runner can check each engine's credentials, from its last
   * `/health` probe; never a credential's verdict. Optional only while an older
   * API is served; read it through `runnerHealthyFor`.
   */
  runner_health?: Partial<Record<Engine, "ok" | "fail" | "unconfigured" | null>>;
  hosts: { total: number; synced: number };
  public_base_url: string | null;
  warnings: string[];
  next_actions: SetupAction[];
  wizard: SetupWizardState;
}

/**
 * `verified` — served; `pending` — stored, waiting for its first check;
 * `failed` — failed its check, needs a new sign-in; `none` — never added.
 */
export type CredentialState = "verified" | "pending" | "failed" | "none";

/** The engine's credential state, falling back to `canonical_auth` on an older API. */
export function credentialStateOf(status: SetupStatus, engine: Engine): CredentialState {
  return status.credentials?.[engine] ?? (status.canonical_auth[engine] ? "verified" : "none");
}

/**
 * Whether the auth runner can check this engine's credentials. A probe that
 * has not run yet is not a failure; an older API without per-engine health
 * falls back to its combined `runner` check.
 */
export function runnerHealthyFor(status: SetupStatus, engine: Engine): boolean {
  const health = status.runner_health;
  if (!health) return status.checks.find((check) => check.id === "runner")?.ok ?? true;
  const state = health[engine];
  return state !== "fail" && state !== "unconfigured";
}

/** Engines to pre-select for a new host; codex when the server says nothing. */
export function defaultEnginesOf(status: SetupStatus | null | undefined): (Engine)[] {
  const engines = status?.default_engines;
  return engines && engines.length > 0 ? [...engines] : ["codex"];
}

/**
 * Wizard step that resolves a checklist action. `null` for actions that have
 * no wizard step (none today; kept total so new ids fall through safely).
 */
export function stepForAction(id: string): SetupStep | null {
  if (id.startsWith("auth_")) return "auth";
  if (id === "fleet_defaults") return "defaults";
  if (id === "first_host" || id === "first_sync") return "host";
  return null;
}

export interface SetupWizardUpdate {
  last_step?: SetupStep;
  engines?: (Engine)[];
  completed?: boolean;
  dismissed?: boolean;
}

export const setupKeys = {
  all: () => ["setup"] as const,
  status: () => ["setup", "status"] as const,
};

export const setupStatusOptions = {
  queryKey: setupKeys.status(),
  queryFn: () => api.get<SetupStatus>("/admin/setup/status"),
  staleTime: 10_000,
};

export function setupStatusQuery(enabled = true) {
  return createQuery<SetupStatus>(() => ({ ...setupStatusOptions, enabled }));
}

/**
 * Records wizard position and completion. Every actual answer the wizard
 * collects is written by the endpoint that owns it; this only moves the
 * bookmark.
 *
 * Only host WS events (`host.updated` / `host.created`) invalidate
 * `["setup","status"]`; `settings.changed` is deliberately not published for
 * progress writes, so callers that change any other real state must
 * invalidate it themselves. `invalidateSetup` below is the one-liner for that.
 */
export function createSetupWizardMutation(qc: QueryClient) {
  return createMutation<SetupWizardState, ApiError, SetupWizardUpdate>(() => ({
    mutationFn: (vars) => api.post<SetupWizardState>("/admin/setup/wizard", vars),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: setupKeys.status() });
    },
  }));
}

/**
 * "Check again" on the Infrastructure step: the server probes the auth
 * runner's `/health` now (it never sends a credential). The caller re-reads
 * the status afterwards, whether or not the probe succeeded.
 */
export function createProbeRunnerMutation() {
  return createMutation<unknown, ApiError, void>(() => ({
    mutationFn: () => api.post<unknown>("/admin/setup/runner-health", {}),
  }));
}

/** Call after any mutation whose result the setup checklist reflects. */
export function invalidateSetup(qc: QueryClient): void {
  void qc.invalidateQueries({ queryKey: setupKeys.status() });
}
