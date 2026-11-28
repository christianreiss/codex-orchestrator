/**
 * The gateway API model shared by the API keys page: which key namespace and
 * admin URL belong to each surface, the three "Answered by" choices, how a key
 * resolves its route against its API's defaults, and whether an API (or one
 * key's route on it) is serving.
 *
 * Import-free at runtime (type imports are erased) so `node --test` loads it
 * without the `$lib` alias or svelte-query.
 */
import type {
  AdminApiKey,
  ApiBackendEngine,
  ApiFallback,
  ApiKeyEngine,
  ApiSource,
  ApiSurfaceId,
  ApiSurfaceRow,
} from "../../api/types";

/** One gateway API: its surface id, its key namespace and where its keys are managed. */
export interface GatewaySurface {
  surface: ApiSurfaceId;
  /** Key namespace (`/admin/<keys>/keys`); predates the surface naming. */
  keys: ApiKeyEngine;
  /** Short name for filters and headings. */
  label: string;
  /** Admin prefix of the key routes. */
  adminPath: string;
}

/** The one surface ↔ key namespace ↔ admin URL map, in surface order. */
export const GATEWAY_SURFACES: readonly GatewaySurface[] = [
  { surface: "openai", keys: "openai", label: "OpenAI", adminPath: "/admin/openai" },
  { surface: "anthropic", keys: "claude", label: "Anthropic", adminPath: "/admin/claude" },
  { surface: "grok", keys: "grok", label: "Grok", adminPath: "/admin/grok" },
  { surface: "kimi", keys: "kimi", label: "Kimi Code", adminPath: "/admin/kimi" },
];

const bySurface = (surface: ApiSurfaceId) => GATEWAY_SURFACES.find((entry) => entry.surface === surface)!;
const byKeys = (keys: ApiKeyEngine) => GATEWAY_SURFACES.find((entry) => entry.keys === keys)!;

/** Surface of a key namespace. */
export const keySurface = (keys: ApiKeyEngine): ApiSurfaceId => byKeys(keys).surface;
/** Key namespace of a surface. */
export const surfaceKeys = (surface: ApiSurfaceId): ApiKeyEngine => bySurface(surface).keys;
/** Admin prefix of a key namespace (`/admin/claude` for the Anthropic API). */
export const keyAdminPath = (keys: ApiKeyEngine): string => byKeys(keys).adminPath;
/** Short API name of a key namespace (Anthropic for `claude`). */
export const keyApiLabel = (keys: ApiKeyEngine): string => byKeys(keys).label;
/** Short API name of a surface. */
export const surfaceLabel = (surface: ApiSurfaceId): string => bySurface(surface).label;

/** The three ways an API or a key can be answered. */
export type Answer = "emulated" | "upstream" | "upstream-fallback";

export const ANSWER_LABEL: Record<Answer, string> = {
  emulated: "Subscription",
  upstream: "Provider API key",
  "upstream-fallback": "Provider API key, then subscription",
};

export const ANSWER_OPTIONS: ReadonlyArray<{ value: Answer; label: string }> = [
  { value: "emulated", label: ANSWER_LABEL.emulated },
  { value: "upstream", label: ANSWER_LABEL.upstream },
  { value: "upstream-fallback", label: ANSWER_LABEL["upstream-fallback"] },
];

export function isAnswer(value: unknown): value is Answer {
  return value === "emulated" || value === "upstream" || value === "upstream-fallback";
}

/**
 * The answer a stored source and fallback mean, as the server reads them: only
 * `emulated` beside `upstream` is a fallback; a missing source is `emulated`.
 */
export function answerOf(source: ApiSource | null | undefined, fallback: ApiFallback | string | null | undefined): Answer {
  if (source !== "upstream") return "emulated";
  return fallback === "emulated" ? "upstream-fallback" : "upstream";
}

/** The source and fallback that store an answer. */
export function routeOf(answer: Answer): { source: ApiSource; fallback: ApiFallback } {
  if (answer === "emulated") return { source: "emulated", fallback: null };
  return { source: "upstream", fallback: answer === "upstream-fallback" ? "emulated" : null };
}

/** "Subscription", "Provider API key" or "Provider API key, then subscription". */
export function answeredByLabel(source: ApiSource | null | undefined, fallback: ApiFallback | string | null | undefined): string {
  return ANSWER_LABEL[answerOf(source, fallback)];
}

/** Whether the answer reaches a provider (and bills its account). */
export const usesProvider = (answer: Answer) => answer !== "emulated";
/** Whether a subscription engine can answer (the default engine applies). */
export const usesSubscription = (answer: Answer) => answer !== "upstream";

/** A resolved route: who answers, which engine runs the subscription leg, and what is pinned. */
export interface EffectiveRoute {
  answer: Answer;
  source: ApiSource;
  fallback: ApiFallback;
  /** The engine of the subscription leg; null when not known yet. */
  backend: ApiBackendEngine | null;
  /** The key pins its own source and fallback. */
  pinned: boolean;
  /** The key pins its own engine. */
  backendPinned: boolean;
}

/**
 * How a gateway key is routed on its API. A key without a source takes source
 * and fallback from the API and ignores its own fallback; a key with a source
 * uses its own fallback and ignores the API's. The engine pin is separate.
 */
export function effectiveRoute(
  key: Pick<AdminApiKey, "source" | "fallback" | "backend_engine">,
  surface: Pick<ApiSurfaceRow, "source" | "fallback" | "backend"> | undefined,
): EffectiveRoute {
  const pinned = key.source === "emulated" || key.source === "upstream";
  const answer = pinned ? answerOf(key.source, key.fallback) : answerOf(surface?.source, surface?.fallback);
  const { source, fallback } = routeOf(answer);
  return {
    answer,
    source,
    fallback,
    backend: key.backend_engine ?? surface?.backend ?? null,
    pinned,
    backendPinned: Boolean(key.backend_engine),
  };
}

/** The engine whose master switch gates an API's provider path (OpenAI by Codex, and so on). */
export function providerEngine(row: Pick<ApiSurfaceRow, "provider_engine" | "identity_backend">): ApiBackendEngine {
  return row.provider_engine ?? row.identity_backend;
}

/**
 * The engine a route depends on for the fleet-wide "switched off" rule: the
 * provider's engine for a provider-only route, else the subscription engine.
 */
export function routeEngine(route: Pick<EffectiveRoute, "answer" | "backend">, row: Pick<ApiSurfaceRow, "provider_engine" | "identity_backend"> | undefined): ApiBackendEngine | null {
  if (route.answer === "upstream") return row ? providerEngine(row) : null;
  return route.backend;
}

export type StatusTone = "ok" | "degraded" | "off" | "unknown";

export interface SurfaceStatus {
  tone: StatusTone;
  /** Short state in words, for a list or a badge. */
  label: string;
  /** One sentence on why, for a title or a hint. */
  detail: string;
  /** True when a request can be answered, false when it cannot, null when unknown. */
  serving: boolean | null;
}

export interface StatusContext {
  /** The global API kill switch; undefined while unknown. */
  allTrafficOff: boolean | undefined;
  /** Fleet master switch of an engine; undefined while unknown. */
  engineEnabled: (engine: ApiBackendEngine) => boolean | undefined;
  /** Still loading (rather than failed) when something is unknown. */
  pending?: boolean;
  /** Display name of an engine. */
  engineLabel?: (engine: ApiBackendEngine) => string;
}

/**
 * Whether an API is serving, for its own default route or for one key's route.
 * "Unknown" never claims the API is serving. Under a fallback either leg is
 * enough; on the identity backend (default engine = the provider's engine) an
 * engine switched off stops both legs.
 */
export function surfaceStatus(
  row: Pick<ApiSurfaceRow, "disabled" | "source" | "fallback" | "backend" | "identity_backend" | "provider_engine" | "provider_label" | "provider_keys" | "base_path">,
  ctx: StatusContext,
  route: Pick<EffectiveRoute, "answer" | "backend"> = { answer: answerOf(row.source, row.fallback), backend: row.backend },
): SurfaceStatus {
  const engineName = ctx.engineLabel ?? ((engine: ApiBackendEngine) => engine);
  const provider = row.provider_label ?? "the provider";
  const unknown = (): SurfaceStatus => ({
    tone: "unknown",
    label: ctx.pending ? "Checking…" : "Status unavailable",
    detail: ctx.pending ? "Loading the API status." : "The API status could not be read.",
    serving: null,
  });
  if (ctx.allTrafficOff === true) return { tone: "off", label: "All traffic off", detail: "All API traffic is disabled.", serving: false };
  if (row.disabled) return { tone: "off", label: "Disabled", detail: `${row.base_path} is switched off.`, serving: false };
  if (ctx.allTrafficOff === undefined) return unknown();

  const backend = route.backend;
  const subscription = backend ? ctx.engineEnabled(backend) : undefined;
  const subscriptionOff = (label: string): SurfaceStatus => ({
    tone: "off",
    label,
    detail: `${backend ? engineName(backend) : "The engine"} is switched off fleet-wide.`,
    serving: false,
  });
  if (route.answer === "emulated") {
    if (subscription === true) return { tone: "ok", label: "Enabled", detail: `Answered by a ${backend ? engineName(backend) : "subscription"} subscription.`, serving: true };
    if (subscription === false) return subscriptionOff("Default engine off");
    return unknown();
  }

  const usable = row.provider_keys?.usable ?? 0;
  const gate = providerEngine(row);
  const gateOn = ctx.engineEnabled(gate);
  // The provider leg: a usable key and the provider's engine switched on.
  const upstream: boolean | undefined = usable === 0 || gateOn === false ? false : gateOn;
  const why = usable === 0 ? `No usable ${provider} key is stored.` : `${engineName(gate)} is switched off fleet-wide, which also stops the ${provider} key path.`;
  if (upstream === true) return { tone: "ok", label: "Enabled, provider API key", detail: `Forwarded to ${provider} with a stored provider key.`, serving: true };
  if (route.answer === "upstream") {
    if (upstream === false) return { tone: "off", label: usable === 0 ? "No usable provider key" : "Engine off", detail: why, serving: false };
    return unknown();
  }
  // Provider API key, then subscription.
  if (upstream === undefined) return subscription === true ? { tone: "ok", label: "Enabled", detail: "A provider key or the subscription answers.", serving: true } : unknown();
  if (subscription === true) return { tone: "degraded", label: "Enabled, subscription answers", detail: `${why} The ${engineName(backend!)} subscription answers instead and spends its quota.`, serving: true };
  if (subscription === false) return { tone: "off", label: usable === 0 ? "No usable provider key, engine off" : "Engine off", detail: `${why} ${engineName(backend!)} is switched off too, so the fallback cannot answer.`, serving: false };
  return unknown();
}

/** The subset of `ApiError` the wording needs; duck-typed to stay import-free. */
export type RoutingError = { message?: string; code?: string; status?: number } | null | undefined;

/** One sentence per documented refusal of a key edit. */
export function routingErrorText(error: RoutingError, engineLabel = "That engine"): string {
  if (!error) return "";
  switch (error.code) {
    case "engine_disabled":
      return `${engineLabel} is switched off fleet-wide. Choose another engine or turn it back on under Engines.`;
    case "not_found":
      return "This key no longer exists; it was probably revoked elsewhere. The list has been refreshed.";
    default:
      return error.message || "The change was not saved.";
  }
}
