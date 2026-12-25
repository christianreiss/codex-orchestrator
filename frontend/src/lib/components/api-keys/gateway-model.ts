/**
 * The gateway API model shared by the API keys page: which key namespace and
 * admin URL belong to each surface, the ways a backend can answer, how a key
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
  CreateApiKeyPayload,
  ProviderId,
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

/** The ways an API or a key can be answered. */
export type Answer = "emulated" | "upstream" | "upstream-fallback" | "credit-drain";

export const ANSWER_LABEL: Record<Answer, string> = {
  emulated: "Subscription",
  upstream: "Provider API key",
  "upstream-fallback": "Provider API key, then subscription",
  "credit-drain": "Monthly credit, then subscription",
};

/** Providers whose keys can carry a monthly credit (the server has a price table for them). */
export const CREDIT_PROVIDERS: readonly ProviderId[] = ["openai", "anthropic"];

/**
 * The answer a stored source and fallback mean, as the server reads them: a
 * fallback counts only beside `upstream`, an unknown one is none, and a missing
 * source is `emulated`.
 */
export function answerOf(source: ApiSource | null | undefined, fallback: ApiFallback | string | null | undefined): Answer {
  if (source !== "upstream") return "emulated";
  return fallback === "emulated" ? "upstream-fallback" : fallback === "credit_drain" ? "credit-drain" : "upstream";
}

/** The source and fallback that store an answer. */
export function routeOf(answer: Answer): { source: ApiSource; fallback: ApiFallback } {
  if (answer === "emulated") return { source: "emulated", fallback: null };
  return { source: "upstream", fallback: answer === "upstream-fallback" ? "emulated" : answer === "credit-drain" ? "credit_drain" : null };
}

/** The answer in words, for a badge or a sentence ("Provider API key, then subscription"). */
export function answeredByLabel(source: ApiSource | null | undefined, fallback: ApiFallback | string | null | undefined): string {
  return ANSWER_LABEL[answerOf(source, fallback)];
}

/** Whether the answer reaches a provider. */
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
/* The backend editor: one draft for a gateway key and for an API.            */
/* ------------------------------------------------------------------------- */

type KeyRoute = Pick<AdminApiKey, "source" | "fallback" | "backend_engine" | "provider_key_id">;
type SurfaceRoute = Pick<ApiSurfaceRow, "source" | "fallback" | "backend" | "provider_key_id">;

/**
 * What the backend editor edits. `follow` takes everything from the API (a key
 * only); `subscription` is one engine; `provider` forwards with the provider's
 * keys, starting with `keyId` (null: any key, in failover order), and may fall
 * back to `engine`. A null `engine` beside `provider` is the API's engine.
 */
export interface BackendDraft {
  mode: "follow" | "subscription" | "provider";
  engine: ApiBackendEngine | null;
  keyId: number | null;
  fallback: ApiFallback;
}

export const FOLLOW_API: BackendDraft = { mode: "follow", engine: null, keyId: null, fallback: null };

/**
 * A gateway key's stored backend. A key can store only an engine and follow the
 * API's source (older keys do); while the subscription answers, that engine is
 * its own choice.
 */
export function keyDraft(key: KeyRoute, surface: SurfaceRoute | undefined): BackendDraft {
  const route = effectiveRoute(key, surface);
  if (route.pinned && route.answer !== "emulated") {
    return { mode: "provider", engine: key.backend_engine ?? null, keyId: route.providerKeyId, fallback: route.fallback };
  }
  if (route.answer === "emulated" && (route.pinned || route.backendPinned)) {
    return { mode: "subscription", engine: route.backend, keyId: null, fallback: null };
  }
  return FOLLOW_API;
}

/** An API's stored backend; it follows nothing. */
export function surfaceDraft(row: SurfaceRoute): BackendDraft {
  return row.source === "upstream"
    ? { mode: "provider", engine: row.backend, keyId: row.provider_key_id ?? null, fallback: routeOf(answerOf(row.source, row.fallback)).fallback }
    : { mode: "subscription", engine: row.backend, keyId: null, fallback: null };
}

/** Whether two drafts store the same backend; parts a mode does not use never count. */
export function sameDraft(a: BackendDraft, b: BackendDraft): boolean {
  if (a.mode !== b.mode) return false;
  if (a.mode === "follow") return true;
  if (a.mode === "subscription") return a.engine === b.engine;
  return a.keyId === b.keyId && a.fallback === b.fallback && (a.fallback === null || a.engine === b.engine);
}

/** The key fields that store `draft`. An own subscription always stores source and engine together. */
export function keyDraftPatch(draft: BackendDraft): UpdateApiKeyPayload {
  if (draft.mode === "follow") return { source: null, fallback: null, backend_engine: null, provider_key_id: null };
  if (draft.mode === "subscription") return { source: "emulated", fallback: null, backend_engine: draft.engine, provider_key_id: null };
  return {
    source: "upstream", fallback: draft.fallback, provider_key_id: draft.keyId,
    ...(draft.fallback && draft.engine ? { backend_engine: draft.engine } : {}),
  };
}

/** The same fields for a new key: creation takes no nulls, an omitted field follows the API. */
export function newKeyRoute(draft: BackendDraft): Omit<CreateApiKeyPayload, "name" | "expires_at"> {
  return Object.fromEntries(Object.entries(keyDraftPatch(draft)).filter(([, value]) => value !== null));
}

/** One write of an API's backend: its engine (`settings.manage`) or its source (`keys.manage`). */
export type SurfaceStep =
  | { kind: "backend"; backend: ApiBackendEngine }
  | { kind: "source"; source: ApiSource; fallback: ApiFallback; providerKeyId: number | null };

/**
 * The ordered writes that move an API onto `draft`. Towards a subscription the
 * engine goes first (inert while the provider answers); towards the provider
 * the source goes first. So no engine nobody chose answers in between.
 */
export function surfaceDraftSteps(draft: BackendDraft, row: SurfaceRoute): SurfaceStep[] {
  if (sameDraft(draft, surfaceDraft(row))) return [];
  const engine: SurfaceStep[] = draft.engine && draft.engine !== row.backend ? [{ kind: "backend", backend: draft.engine }] : [];
  if (draft.mode === "provider") {
    const stored = surfaceDraft(row);
    const sourceChanged = stored.mode !== "provider" || stored.keyId !== draft.keyId || stored.fallback !== draft.fallback;
    return [
      ...(sourceChanged ? [{ kind: "source", source: "upstream", fallback: draft.fallback, providerKeyId: draft.keyId } as const] : []),
      ...(draft.fallback ? engine : []),
    ];
  }
  return [...engine, ...(row.source === "upstream" ? [{ kind: "source", source: "emulated", fallback: null, providerKeyId: null } as const] : [])];
}

/** The route `draft` gives a key of this API (or the API itself), before it is saved. */
export function draftRoute(draft: BackendDraft, surface: SurfaceRoute | undefined): EffectiveRoute {
  return effectiveRoute(keyDraftPatch(draft), surface);
}

/** Whether the answer can cost money: draining the monthly credit stops where that credit ends. */
const bills = (answer: Answer) => answer === "upstream" || answer === "upstream-fallback";
/** Whether moving from `answer` onto `next` starts billing a provider account. */
export const startsBilling = (answer: Answer, next: Answer) => !bills(answer) && bills(next);

/** A backend in words, for the tables, the editor and the new-key preview. */
export interface BackendSummary {
  /** The engine whose persona marks the row; null when the provider answers. */
  engine: ApiBackendEngine | null;
  title: string;
  detail: string;
  /** Why requests get no answer, or not the intended one; null when all is well or unknown. */
  warning: string | null;
  /** Where the warning is fixed. */
  fix: "engines" | "provider-keys" | null;
  /** Requests get no answer at all (a warning alone can also mean "not the intended one"). */
  unanswered: boolean;
}

/** The labels and live switches a summary reads (`summaryContext` in `connection.ts`). */
export interface SummaryContext {
  engineLabel: (engine: ApiBackendEngine) => string;
  engineEnabled: (engine: ApiBackendEngine) => boolean | undefined;
  /** Label of a stored provider key; undefined when it is gone or cannot be read. */
  keyLabel?: (id: number) => string | undefined;
}

/** Whether a route is answered. Only the backend counts: the API's own switch and the global one have their own places. */
const routeStatus = (route: EffectiveRoute, row: ApiSurfaceRow, ctx: SummaryContext) =>
  surfaceStatus({ ...row, disabled: false }, { allTrafficOff: false, engineEnabled: ctx.engineEnabled, engineLabel: ctx.engineLabel }, route);

/** Why a key must not start to follow this API: nobody answers it. Null when it may, also while that is unknown. */
export function followBlocked(row: ApiSurfaceRow | undefined, ctx: SummaryContext): string | null {
  const status = row ? routeStatus(draftRoute(FOLLOW_API, row), row, ctx) : null;
  return status?.serving === false ? `${status.detail} Requests get no answer.` : null;
}

/** An engine's subscription as a draft. */
export const engineDraft = (engine: ApiBackendEngine | null): BackendDraft => ({ mode: "subscription", engine, keyId: null, fallback: null });

/** What a new key starts with: its API, or the first engine that is on when nobody answers the API. */
export function newKeyDraft(row: ApiSurfaceRow | undefined, ctx: SummaryContext, enabled: readonly ApiBackendEngine[]): BackendDraft {
  return enabled[0] && followBlocked(row, ctx) ? engineDraft(enabled[0]) : FOLLOW_API;
}

export function backendSummary(
  route: EffectiveRoute,
  row: ApiSurfaceRow | undefined,
  ctx: SummaryContext,
): BackendSummary {
  const engine = route.backend ? ctx.engineLabel(route.backend) : null;
  const status = row ? routeStatus(route, row, ctx) : null;
  const failing = status?.serving === false;
  const warning = failing ? `${status!.detail} Requests get no answer.` : status?.tone === "degraded" ? status.detail : null;
  if (route.answer === "emulated") {
    return { engine: route.backend, title: engine ?? "API default", detail: engine ? "Subscription" : "", warning, fix: failing ? "engines" : null, unanswered: failing };
  }
  const provider = row?.provider_label ?? "Provider";
  const pinned = route.providerKeyId === null ? null : ctx.keyLabel?.(route.providerKeyId);
  return {
    engine: null,
    title: `${provider} API key`,
    detail: [
      route.answer === "credit-drain" ? "Monthly credit only" : "Billed",
      ...(pinned ? [`${pinned} first`] : []),
      ...(usesSubscription(route.answer) ? [`then ${engine ?? "a"} subscription`] : []),
    ].join(" · "),
    warning,
    fix: warning ? ((row?.provider_keys?.usable ?? 0) === 0 ? "provider-keys" : "engines") : null,
    unanswered: failing,
  };
}

/** Who may answer, in the order they are asked, each with what it costs in plain words. */
export interface AnswerStep {
  /** The engine whose persona marks the step; null for the provider's API key. */
  engine: ApiBackendEngine | null;
  title: string;
  detail: string;
}

/**
 * A route for somebody who does not know the terms: one step, or the provider
 * key first and the subscription that takes over.
 */
export function answerSteps(route: EffectiveRoute, row: ApiSurfaceRow | undefined, ctx: SummaryContext): AnswerStep[] {
  const provider = row?.provider_label ?? "the provider";
  const engine = route.backend ? ctx.engineLabel(route.backend) : null;
  const subscription = (detail: string): AnswerStep => ({ engine: route.backend, title: engine ? `${engine} subscription` : "Subscription", detail });
  const covered = "Covered by the subscription, but uses up its limit.";
  if (route.answer === "emulated") return [subscription(covered)];
  const pinned = route.providerKeyId === null ? null : ctx.keyLabel?.(route.providerKeyId);
  const draining = route.answer === "credit-drain";
  const key: AnswerStep = {
    engine: null,
    title: `${row?.provider_label ?? "Provider"} API key`,
    detail: `${draining ? `Spends only the monthly credit of your ${provider} keys.` : `Every request is charged to your ${provider} account.`}${pinned ? ` Starts with the key “${pinned}”.` : ""}`,
  };
  if (!usesSubscription(route.answer)) return [key];
  return [key, subscription(`${draining ? "Takes over when that credit is used up, until it renews." : "Takes over when no key can answer."} ${covered}`)];
}

/** What "Set all to…" does to one key. */
export interface BulkBackendItem<K> {
  key: K;
  now: BackendSummary;
  next: BackendSummary;
  /** `same`: already answered that way, so it is not written. `blocked`: would get no answer. */
  state: "change" | "same" | "blocked";
  /** Why it is blocked. */
  reason: string | null;
  /** The change starts billing a provider account (an API answered by its provider key). */
  bills: boolean;
}

/**
 * The plan of one backend for many keys. A key that follows an API the chosen
 * engine already answers stays as it is: pinning it would change nothing now
 * and detach it from its API later.
 */
export function bulkBackendPlan<K extends KeyRoute>(
  keys: readonly K[],
  surfaceOf: (key: K) => ApiSurfaceRow | undefined,
  draft: BackendDraft,
  ctx: SummaryContext,
): BulkBackendItem<K>[] {
  return keys.map((key) => {
    const row = surfaceOf(key);
    const current = effectiveRoute(key, row);
    const route = draftRoute(draft, row);
    const next = backendSummary(route, row, ctx);
    const same = draft.mode === "subscription"
      ? current.answer === "emulated" && current.backend === draft.engine
      : sameDraft(keyDraft(key, row), draft);
    const reason = row ? next.unanswered ? next.warning : null : "The API could not be read.";
    return {
      key, now: backendSummary(current, row, ctx), next, reason: same ? null : reason,
      state: same ? "same" : reason ? "blocked" : "change",
      bills: !same && startsBilling(current.answer, route.answer),
    };
  });
}

/** The backend in one phrase, for accessible names and toasts: "Claude (Subscription)". */
export const summaryPhrase = (summary: BackendSummary) => (summary.detail ? `${summary.title} (${summary.detail})` : summary.title);

/**
 * Why an API cannot be limited to its provider's monthly credit: no usable key
 * carries one. Null when it can, also while the keys are unknown (the server
 * checks again).
 */
export function drainBlocked(keys: readonly ProviderKey[] | undefined, row: Pick<ApiSurfaceRow, "provider" | "provider_label"> | undefined): string | null {
  if (!keys || !row) return null;
  if (keys.some((key) => key.provider === row.provider && key.state === "active" && key.verification_state !== "invalid" && key.credit)) return null;
  return `No usable ${row.provider_label ?? "provider"} key carries a monthly credit yet. Enter it on the key first.`;
}

/** A provider key as the editor offers it: usable ones can be chosen, the others say why not. */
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

/** The engine whose master switch gates an API's provider path (OpenAI by Codex, and so on). */
export function providerEngine(row: Pick<ApiSurfaceRow, "provider_engine" | "identity_backend">): ApiBackendEngine {
  return row.provider_engine ?? row.identity_backend;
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
  if (upstream === true && route.answer === "credit-drain") {
    // The credit left is not on this row, so what happens after it is said either way.
    const engine = backend ? engineName(backend) : "chosen engine's";
    return subscription === false
      ? { tone: "degraded", label: "Enabled, monthly credit only", detail: `Spends the monthly credit of the ${provider} keys. ${engine} is switched off, so requests fail once it is used up.`, serving: true, needsAction: true }
      : { tone: "ok", label: "Enabled, monthly credit first", detail: `Spends the monthly credit of the ${provider} keys, then the ${engine} subscription answers.`, serving: true, needsAction: false };
  }
  if (upstream === true) return { tone: "ok", label: "Enabled, provider API key", detail: `Forwarded to ${provider} with a stored provider key.`, serving: true, needsAction: false };
  if (route.answer === "upstream") {
    if (upstream === false) return { tone: "off", label: usable === 0 ? "No usable provider key" : "Engine off", detail: why, serving: false, needsAction: usable === 0 };
    return unknown();
  }
  // A provider key first, then the subscription.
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
    case "credit_not_supported":
      return "Monthly credit can be tracked for OpenAI and Anthropic keys only, so this API cannot be limited to it.";
    case "provider_key_no_credit":
      return "No usable key of this provider carries a monthly credit. Enter it on a key under its provider tab first.";
    case "provider_key_not_usable":
      return "That provider key is paused or rejected by the provider, so it cannot be pinned. Resume or verify it under its provider tab first.";
    default:
      return error.message || "The change was not saved.";
  }
}
