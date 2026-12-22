/**
 * The gateway API model shared by the API keys page: which key namespace and
 * admin URL belong to each surface, the three "Answered by" choices, how a key
 * resolves its route against its API's defaults, and whether an API (or one
 * key's route on it) is serving.
 *
 * Import-free at runtime (type imports are erased) so `node --test` loads it
 * without the `#lib` alias or svelte-query.
 */
import type {
  AdminApiKey,
  ApiBackendEngine,
  ApiFallback,
  ApiKeyEngine,
  ApiSource,
  ApiSurfaceId,
  ApiSurfaceRow,
  ProviderKey,
  UpdateApiKeyPayload,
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
  /** The provider key a provider answer starts with; null: the normal failover order. */
  providerKeyId: number | null;
}

/**
 * How a gateway key is routed on its API. A key without a source takes source
 * and fallback from the API and ignores its own fallback; a key with a source
 * uses its own fallback and ignores the API's. The engine pin is separate.
 */
export function effectiveRoute(
  key: Pick<AdminApiKey, "source" | "fallback" | "backend_engine" | "provider_key_id">,
  surface: Pick<ApiSurfaceRow, "source" | "fallback" | "backend" | "provider_key_id"> | undefined,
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
    // The pin travels with the source: the key's own beside its own source, else the API's.
    providerKeyId: usesProvider(answer) ? (pinned ? key.provider_key_id ?? null : surface?.provider_key_id ?? null) : null,
  };
}

/* ------------------------------------------------------------------------- */
/* "Change backend" menu: one choice per row, applied immediately.            */
/* ------------------------------------------------------------------------- */

/**
 * One choice of the Change backend menu. `default` follows the API (a gateway
 * key) or restores the API's own subscription engine (an API); `engine` is a
 * subscription engine; `provider` forwards with the provider's keys, starting
 * with `keyId` (null: any key, in failover order).
 */
export type BackendChoice =
  | { kind: "default" }
  | { kind: "engine"; engine: ApiBackendEngine }
  | { kind: "provider"; keyId: number | null };

/** The radio value of a choice (`default`, `engine:claude`, `key:any`, `key:12`). */
export function choiceValue(choice: BackendChoice): string {
  if (choice.kind === "default") return "default";
  if (choice.kind === "engine") return `engine:${choice.engine}`;
  return `key:${choice.keyId ?? "any"}`;
}

/** Validates a radio value only; the menu lists engines from the fleet store. */
const BACKEND_ID = /^(codex|claude|grok|kimi)$/;

export function parseChoiceValue(value: string): BackendChoice | null {
  if (value === "default") return { kind: "default" };
  if (value.startsWith("engine:")) {
    const engine = value.slice("engine:".length) as ApiBackendEngine;
    return BACKEND_ID.test(engine) ? { kind: "engine", engine } : null;
  }
  if (value === "key:any") return { kind: "provider", keyId: null };
  if (value.startsWith("key:")) {
    const id = Number(value.slice("key:".length));
    return Number.isSafeInteger(id) && id > 0 ? { kind: "provider", keyId: id } : null;
  }
  return null;
}

/**
 * The current choice of a gateway key: API default, its subscription engine, or
 * a provider key. A key can pin only its engine and follow the API's source; its
 * engine is the choice while the subscription answers.
 */
export function keyChoice(
  key: Pick<AdminApiKey, "source" | "fallback" | "backend_engine" | "provider_key_id">,
  surface: Pick<ApiSurfaceRow, "source" | "fallback" | "backend" | "provider_key_id"> | undefined,
): BackendChoice {
  const route = effectiveRoute(key, surface);
  if (!route.pinned && !(route.backendPinned && route.answer === "emulated")) return { kind: "default" };
  if (route.answer !== "emulated") return { kind: "provider", keyId: route.providerKeyId };
  return route.backend ? { kind: "engine", engine: route.backend } : { kind: "default" };
}

/** The current choice of an API: its own subscription engine is the default. */
export function surfaceChoice(row: Pick<ApiSurfaceRow, "source" | "backend" | "identity_backend" | "provider_key_id">): BackendChoice {
  if (row.source === "upstream") return { kind: "provider", keyId: row.provider_key_id ?? null };
  return row.backend === row.identity_backend ? { kind: "default" } : { kind: "engine", engine: row.backend };
}

/**
 * The PATCH that moves a gateway key onto `choice`. A provider choice carries
 * the fallback the key has now (its own, or the API's while it follows the API),
 * so a key that answered "provider, then subscription" keeps its safety net;
 * its engine pin stays as stored for the fallback leg.
 */
export function keyChoicePatch(
  choice: BackendChoice,
  key: Pick<AdminApiKey, "source" | "fallback" | "backend_engine" | "provider_key_id">,
  surface: Pick<ApiSurfaceRow, "source" | "fallback" | "backend" | "provider_key_id"> | undefined,
): UpdateApiKeyPayload {
  if (choice.kind === "default") return { source: null, fallback: null, backend_engine: null, provider_key_id: null };
  if (choice.kind === "engine") return { source: "emulated", fallback: null, backend_engine: choice.engine, provider_key_id: null };
  return { source: "upstream", fallback: effectiveRoute(key, surface).fallback, provider_key_id: choice.keyId };
}

/** The PATCH that changes only the fallback of a gateway key on a provider answer, keeping its key. */
export function keyFallbackPatch(
  fallback: ApiFallback,
  key: Pick<AdminApiKey, "source" | "fallback" | "backend_engine" | "provider_key_id">,
  surface: Pick<ApiSurfaceRow, "source" | "fallback" | "backend" | "provider_key_id"> | undefined,
): UpdateApiKeyPayload {
  return { source: "upstream", fallback, provider_key_id: effectiveRoute(key, surface).providerKeyId };
}

/** One write of an API's choice: its default engine (`settings.manage`) or its source (`keys.manage`). */
export type SurfaceStep =
  | { kind: "backend"; backend: ApiBackendEngine }
  | { kind: "source"; source: ApiSource; fallback: ApiFallback; providerKeyId: number | null };

/**
 * The ordered writes that move an API onto `choice`. The engine is set first:
 * it is inert while the source is `upstream`, so the old engine never answers
 * in between, and a failed second write leaves the API where it was.
 */
export function surfaceChoiceSteps(
  choice: BackendChoice,
  row: Pick<ApiSurfaceRow, "source" | "fallback" | "backend" | "identity_backend" | "provider_key_id">,
): SurfaceStep[] {
  if (choice.kind === "provider") {
    // A move onto a provider keeps the stored fallback; only `upstream` has one.
    const fallback = row.source === "upstream" ? row.fallback ?? null : null;
    return [{ kind: "source", source: "upstream", fallback, providerKeyId: choice.keyId }];
  }
  const backend = choice.kind === "engine" ? choice.engine : row.identity_backend;
  const steps: SurfaceStep[] = [];
  if (backend !== row.backend) steps.push({ kind: "backend", backend });
  if (row.source === "upstream") steps.push({ kind: "source", source: "emulated", fallback: null, providerKeyId: null });
  return steps;
}

/** Whether moving from `answer` onto `choice` starts billing a provider account (asks first). */
export const startsBilling = (answer: Answer, choice: BackendChoice) => answer === "emulated" && choice.kind === "provider";

/** A provider key as the menu offers it: usable ones can be chosen, the others say why not. */
export interface MenuProviderKey {
  id: number;
  label: string;
  hint: string;
  usable: boolean;
  /** Why it cannot be chosen; null when usable. */
  reason: string | null;
}

/** The provider's keys in their stored order, usable or not. */
export function menuProviderKeys(keys: readonly ProviderKey[], provider: string | undefined): MenuProviderKey[] {
  return keys
    .filter((key) => key.provider === provider)
    .sort((a, b) => a.sort_order - b.sort_order || a.id - b.id)
    .map((key) => {
      const reason = key.state !== "active" ? "Paused" : key.verification_state === "invalid" ? "Rejected by the provider" : null;
      return { id: key.id, label: key.label, hint: key.key_hint, usable: reason === null, reason };
    });
}

/** Words for a choice: "API default", "Claude subscription", "OpenAI · Key 1", "Any OpenAI key". */
export function choiceLabel(
  choice: BackendChoice,
  ctx: { defaultLabel: string; engineLabel: (engine: ApiBackendEngine) => string; providerLabel: string; keyLabel: (id: number) => string | undefined },
): string {
  if (choice.kind === "default") return ctx.defaultLabel;
  if (choice.kind === "engine") return `${ctx.engineLabel(choice.engine)} subscription`;
  if (choice.keyId === null) return `Any ${ctx.providerLabel} key`;
  return `${ctx.providerLabel} · ${ctx.keyLabel(choice.keyId) ?? "removed key"}`;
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
  /**
   * The operator has something to do: a provider key is unusable or the
   * subscription is spending quota. A switched-off API or engine is the
   * operator's own choice (the fix is on its own switch), so it is not.
   */
  needsAction: boolean;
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
    needsAction: false,
  });
  if (ctx.allTrafficOff === true) return { tone: "off", label: "All traffic off", detail: "All API traffic is disabled.", serving: false, needsAction: false };
  if (row.disabled) return { tone: "off", label: "Disabled", detail: `${row.base_path} is switched off.`, serving: false, needsAction: false };
  if (ctx.allTrafficOff === undefined) return unknown();

  const backend = route.backend;
  const subscription = backend ? ctx.engineEnabled(backend) : undefined;
  const subscriptionOff = (label: string): SurfaceStatus => ({
    tone: "off",
    label,
    detail: `${backend ? engineName(backend) : "The engine"} is switched off fleet-wide.`,
    serving: false,
    needsAction: false,
  });
  if (route.answer === "emulated") {
    if (subscription === true) return { tone: "ok", label: "Enabled", detail: `Answered by a ${backend ? engineName(backend) : "subscription"} subscription.`, serving: true, needsAction: false };
    if (subscription === false) return subscriptionOff("Default engine off");
    return unknown();
  }

  const usable = row.provider_keys?.usable ?? 0;
  const gate = providerEngine(row);
  const gateOn = ctx.engineEnabled(gate);
  // The provider leg: a usable key and the provider's engine switched on.
  const upstream: boolean | undefined = usable === 0 || gateOn === false ? false : gateOn;
  const why = usable === 0 ? `No usable ${provider} key is stored.` : `${engineName(gate)} is switched off fleet-wide, which also stops the ${provider} key path.`;
  if (upstream === true) return { tone: "ok", label: "Enabled, provider API key", detail: `Forwarded to ${provider} with a stored provider key.`, serving: true, needsAction: false };
  if (route.answer === "upstream") {
    if (upstream === false) return { tone: "off", label: usable === 0 ? "No usable provider key" : "Engine off", detail: why, serving: false, needsAction: usable === 0 };
    return unknown();
  }
  // Provider API key, then subscription.
  if (upstream === undefined) return subscription === true ? { tone: "ok", label: "Enabled", detail: "A provider key or the subscription answers.", serving: true, needsAction: false } : unknown();
  if (subscription === true) return { tone: "degraded", label: "Enabled, subscription answers", detail: `${why} The ${engineName(backend!)} subscription answers instead and spends its quota.`, serving: true, needsAction: true };
  if (subscription === false) return { tone: "off", label: usable === 0 ? "No usable provider key, engine off" : "Engine off", detail: `${why} ${engineName(backend!)} is switched off too, so the fallback cannot answer.`, serving: false, needsAction: usable === 0 };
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
    case "provider_key_not_usable":
      return "That provider key is paused or rejected by the provider, so it cannot be pinned. Resume or verify it under its provider tab first.";
    default:
      return error.message || "The change was not saved.";
  }
}
