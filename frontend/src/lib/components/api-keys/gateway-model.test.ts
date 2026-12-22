import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ApiBackendEngine, ApiSurfaceRow } from "../../api/types";

const mod: string = "./gateway-model.ts";
const {
  ANSWER_OPTIONS, GATEWAY_SURFACES, answerOf, answeredByLabel, effectiveRoute, keyApiLabel, keySurface,
  routeEngine, routeOf, routingErrorText, surfaceKeys, surfaceStatus,
  choiceLabel, choiceValue, keyChoice, keyChoicePatch, keyFallbackPatch, menuProviderKeys, parseChoiceValue, startsBilling,
  surfaceChoice, surfaceChoiceSteps,
} = (await import(mod)) as typeof import("./gateway-model");

const row = (patch: Partial<ApiSurfaceRow> = {}): ApiSurfaceRow => ({
  surface: "openai", label: "OpenAI-compatible", base_path: "/v1", wire: "openai", backend: "codex", identity_backend: "codex",
  disabled: false, key_count: 0, source: "emulated", fallback: null, provider: "openai", provider_engine: "codex", provider_label: "OpenAI",
  provider_keys: { active: 1, usable: 1 }, ...patch,
});
const on = (...enabled: ApiBackendEngine[]) => (engine: ApiBackendEngine) => enabled.includes(engine);
const ctx = (engineEnabled: (engine: ApiBackendEngine) => boolean | undefined, allTrafficOff: boolean | undefined = false) => ({ allTrafficOff, engineEnabled });

describe("gateway model", () => {
  it("keeps one surface, key namespace and admin URL map", () => {
    assert.deepEqual(GATEWAY_SURFACES.map((s) => [s.surface, s.keys, s.adminPath]), [
      ["openai", "openai", "/admin/openai"],
      ["anthropic", "claude", "/admin/claude"],
      ["grok", "grok", "/admin/grok"],
      ["kimi", "kimi", "/admin/kimi"],
    ]);
    assert.equal(keySurface("claude"), "anthropic");
    assert.equal(surfaceKeys("anthropic"), "claude");
    assert.equal(keyApiLabel("claude"), "Anthropic");
  });

  it("names the three answers without tiers", () => {
    assert.deepEqual(ANSWER_OPTIONS.map((o) => o.label), ["Subscription", "Provider API key", "Provider API key, then subscription"]);
    assert.equal(answeredByLabel("upstream", "emulated"), "Provider API key, then subscription");
    assert.equal(answeredByLabel("upstream", null), "Provider API key");
    assert.equal(answeredByLabel(undefined, undefined), "Subscription");
  });

  it("reads source and fallback like the server: only emulated beside upstream falls back", () => {
    assert.equal(answerOf("emulated", "emulated"), "emulated");
    assert.equal(answerOf("upstream", "none"), "upstream");
    assert.equal(answerOf(null, "emulated"), "emulated");
    assert.deepEqual(routeOf("upstream-fallback"), { source: "upstream", fallback: "emulated" });
    assert.deepEqual(routeOf("upstream"), { source: "upstream", fallback: null });
    assert.deepEqual(routeOf("emulated"), { source: "emulated", fallback: null });
  });

  it("resolves a key: unpinned follows the API and ignores its own fallback, pinned ignores the API's", () => {
    const api = row({ source: "upstream", fallback: "emulated", backend: "claude" });
    assert.deepEqual(effectiveRoute({ source: null, fallback: "emulated", backend_engine: null }, row()), {
      answer: "emulated", source: "emulated", fallback: null, backend: "codex", pinned: false, backendPinned: false, providerKeyId: null,
    });
    assert.equal(effectiveRoute({ source: null, fallback: null, backend_engine: "grok" }, api).answer, "upstream-fallback");
    assert.equal(effectiveRoute({ source: null, fallback: null, backend_engine: "grok" }, api).backend, "grok");
    const pinned = effectiveRoute({ source: "upstream", fallback: null, backend_engine: null }, api);
    assert.equal(pinned.answer, "upstream");
    assert.equal(pinned.pinned, true);
    assert.equal(pinned.backend, "claude");
    assert.equal(effectiveRoute({ source: "upstream", fallback: "emulated", backend_engine: null }, row()).answer, "upstream-fallback");
  });

  it("counts a provider-only route against the provider's engine and every other route against its engine", () => {
    const api = row({ backend: "grok", provider_engine: "codex" });
    assert.equal(routeEngine({ answer: "upstream", backend: "grok" }, api), "codex");
    assert.equal(routeEngine({ answer: "upstream-fallback", backend: "grok" }, api), "grok");
    assert.equal(routeEngine({ answer: "emulated", backend: "grok" }, api), "grok");
  });

  describe("surfaceStatus", () => {
    it("never reads unknown as enabled", () => {
      assert.equal(surfaceStatus(row(), { allTrafficOff: undefined, engineEnabled: on("codex") }).serving, null);
      assert.equal(surfaceStatus(row(), ctx(() => undefined)).serving, null);
      assert.equal(surfaceStatus(row(), { ...ctx(() => undefined), pending: true }).label, "Checking…");
      assert.equal(surfaceStatus(row(), ctx(() => undefined)).label, "Status unavailable");
    });

    it("puts the kill switches first", () => {
      assert.equal(surfaceStatus(row(), ctx(on("codex"), true)).label, "All traffic off");
      assert.equal(surfaceStatus(row({ disabled: true }), ctx(on("codex"))).label, "Disabled");
    });

    it("judges a subscription API by its default engine", () => {
      assert.equal(surfaceStatus(row(), ctx(on("codex"))).label, "Enabled");
      assert.equal(surfaceStatus(row(), ctx(on())).label, "Default engine off");
    });

    it("judges a provider-only API by its usable keys and the provider's engine", () => {
      const upstream = row({ source: "upstream" });
      assert.equal(surfaceStatus(upstream, ctx(on("codex"))).label, "Enabled, provider API key");
      assert.equal(surfaceStatus({ ...upstream, provider_keys: { active: 0, usable: 0 } }, ctx(on("codex"))).label, "No usable provider key");
      const off = surfaceStatus(upstream, ctx(on()));
      assert.equal(off.label, "Engine off");
      assert.equal(off.serving, false);
    });

    it("asks for action only when a provider key is missing or the subscription spends quota", () => {
      // The operator's own switches are not tasks.
      assert.equal(surfaceStatus(row(), ctx(on("codex"), true)).needsAction, false);
      assert.equal(surfaceStatus(row({ disabled: true }), ctx(on("codex"))).needsAction, false);
      assert.equal(surfaceStatus(row(), ctx(on())).needsAction, false);
      const upstream = row({ source: "upstream" });
      assert.equal(surfaceStatus(upstream, ctx(on())).needsAction, false);
      assert.equal(surfaceStatus(upstream, ctx(on("codex"))).needsAction, false);
      // No usable provider key, and the subscription answering in its place, are tasks.
      assert.equal(surfaceStatus({ ...upstream, provider_keys: { active: 0, usable: 0 } }, ctx(on("codex"))).needsAction, true);
      const noKey = row({ source: "upstream", fallback: "emulated", backend: "claude", provider_keys: { active: 0, usable: 0 } });
      assert.equal(surfaceStatus(noKey, ctx(on("codex", "claude"))).needsAction, true);
      assert.equal(surfaceStatus(noKey, ctx(on("codex"))).needsAction, true);
    });

    it("serves under a fallback when either leg can answer", () => {
      const noKey = row({ source: "upstream", fallback: "emulated", backend: "claude", provider_keys: { active: 0, usable: 0 } });
      const degraded = surfaceStatus(noKey, ctx(on("codex", "claude")));
      assert.equal(degraded.tone, "degraded");
      assert.equal(degraded.serving, true);
      assert.match(degraded.detail, /subscription answers instead and spends its quota/);
      // Provider engine off, but the default engine is another one: the subscription answers.
      assert.equal(surfaceStatus({ ...noKey, provider_keys: { active: 1, usable: 1 } }, ctx(on("claude"))).serving, true);
      // A usable key and the provider's engine on: the provider answers.
      assert.equal(surfaceStatus({ ...noKey, provider_keys: { active: 1, usable: 1 } }, ctx(on("codex"))).label, "Enabled, provider API key");
    });

    it("stops both legs when the identity backend's engine is off", () => {
      const identity = row({ source: "upstream", fallback: "emulated", backend: "codex" });
      const status = surfaceStatus(identity, ctx(on()));
      assert.equal(status.tone, "off");
      assert.equal(status.serving, false);
    });

    it("judges one key's own route", () => {
      const api = row({ source: "emulated" });
      assert.equal(surfaceStatus(api, ctx(on("codex")), { answer: "upstream", backend: null }).label, "Enabled, provider API key");
      assert.equal(surfaceStatus(api, ctx(on("codex")), { answer: "emulated", backend: "grok" }).label, "Default engine off");
    });
  });

  describe("Change backend menu", () => {
    const key = (patch: Record<string, unknown> = {}) => ({ source: null, fallback: null, backend_engine: null, provider_key_id: null, ...patch });

    it("round-trips every choice through its radio value", () => {
      for (const choice of [{ kind: "default" }, { kind: "engine", engine: "claude" }, { kind: "provider", keyId: null }, { kind: "provider", keyId: 12 }] as const) {
        assert.deepEqual(parseChoiceValue(choiceValue(choice)), choice);
      }
      for (const bad of ["", "engine:gpt", "key:0", "key:-1", "key:x"]) assert.equal(parseChoiceValue(bad), null);
    });

    it("reads a key's choice: following the API is Default, the pin travels with the source", () => {
      const api = row({ source: "upstream", fallback: "emulated", provider_key_id: 4 });
      assert.deepEqual(keyChoice(key(), api), { kind: "default" });
      assert.equal(effectiveRoute(key(), api).providerKeyId, 4);
      assert.deepEqual(keyChoice(key({ source: "emulated", backend_engine: "grok" }), api), { kind: "engine", engine: "grok" });
      // A subscription pin without its own engine shows the engine it gets from the API.
      assert.deepEqual(keyChoice(key({ source: "emulated" }), row({ backend: "claude" })), { kind: "engine", engine: "claude" });
      // An engine pin alone is the choice while the API answers with a subscription, not while it forwards to its provider.
      assert.deepEqual(keyChoice(key({ backend_engine: "claude" }), row()), { kind: "engine", engine: "claude" });
      assert.deepEqual(keyChoice(key({ backend_engine: "claude" }), api), { kind: "default" });
      assert.deepEqual(keyChoice(key({ source: "upstream", provider_key_id: 7 }), api), { kind: "provider", keyId: 7 });
      assert.deepEqual(keyChoice(key({ source: "upstream" }), api), { kind: "provider", keyId: null });
    });

    it("keeps the effective fallback when a key following the API moves onto a provider key", () => {
      const api = row({ source: "upstream", fallback: "emulated" });
      assert.deepEqual(keyChoicePatch({ kind: "provider", keyId: 7 }, key(), api), { source: "upstream", fallback: "emulated", provider_key_id: 7 });
      assert.deepEqual(keyChoicePatch({ kind: "provider", keyId: null }, key(), row()), { source: "upstream", fallback: null, provider_key_id: null });
      assert.deepEqual(keyChoicePatch({ kind: "default" }, key({ source: "upstream" }), api), { source: null, fallback: null, backend_engine: null, provider_key_id: null });
      assert.deepEqual(keyChoicePatch({ kind: "engine", engine: "kimi" }, key(), api), { source: "emulated", fallback: null, backend_engine: "kimi", provider_key_id: null });
      // A fallback change keeps the key the route starts with.
      assert.deepEqual(keyFallbackPatch(null, key(), row({ source: "upstream", provider_key_id: 4 })), { source: "upstream", fallback: null, provider_key_id: 4 });
    });

    it("reads an API's choice and orders its writes engine first", () => {
      assert.deepEqual(surfaceChoice(row()), { kind: "default" });
      assert.deepEqual(surfaceChoice(row({ backend: "claude" })), { kind: "engine", engine: "claude" });
      assert.deepEqual(surfaceChoice(row({ source: "upstream", provider_key_id: 3 })), { kind: "provider", keyId: 3 });
      const upstream = row({ source: "upstream", fallback: "emulated", backend: "claude" });
      assert.deepEqual(surfaceChoiceSteps({ kind: "engine", engine: "grok" }, upstream), [
        { kind: "backend", backend: "grok" },
        { kind: "source", source: "emulated", fallback: null, providerKeyId: null },
      ]);
      assert.deepEqual(surfaceChoiceSteps({ kind: "default" }, upstream), [
        { kind: "backend", backend: "codex" },
        { kind: "source", source: "emulated", fallback: null, providerKeyId: null },
      ]);
      assert.deepEqual(surfaceChoiceSteps({ kind: "default" }, row()), []);
      assert.deepEqual(surfaceChoiceSteps({ kind: "provider", keyId: 9 }, upstream), [{ kind: "source", source: "upstream", fallback: "emulated", providerKeyId: 9 }]);
      assert.deepEqual(surfaceChoiceSteps({ kind: "provider", keyId: null }, row()), [{ kind: "source", source: "upstream", fallback: null, providerKeyId: null }]);
    });

    it("asks only when billing starts", () => {
      assert.equal(startsBilling("emulated", { kind: "provider", keyId: 1 }), true);
      assert.equal(startsBilling("upstream", { kind: "provider", keyId: 1 }), false);
      assert.equal(startsBilling("upstream-fallback", { kind: "default" }), false);
      assert.equal(startsBilling("emulated", { kind: "engine", engine: "claude" }), false);
    });

    it("offers the provider's keys in stored order and says why one cannot be chosen", () => {
      const base = { key_hint: "…abcd", base_url: null, effective_base_url: null, verification_reason: null, verification_checked_at: null, last_used_at: null, last_error_at: null, last_error_status: null, last_error_reason: null, created_by_admin_user_id: null, created_at: "", updated_at: "" };
      const keys = [
        { ...base, id: 2, provider: "openai", label: "Key 2", sort_order: 1, state: "active", verification_state: "invalid" },
        { ...base, id: 1, provider: "openai", label: "Key 1", sort_order: 0, state: "active", verification_state: "valid" },
        { ...base, id: 3, provider: "anthropic", label: "Other", sort_order: 0, state: "active", verification_state: "valid" },
        { ...base, id: 4, provider: "openai", label: "Key 4", sort_order: 2, state: "paused", verification_state: "valid" },
      ] as const;
      assert.deepEqual(menuProviderKeys(keys as never, "openai").map((k) => [k.id, k.usable, k.reason]), [
        [1, true, null], [2, false, "Rejected by the provider"], [4, false, "Paused"],
      ]);
      const labels = { defaultLabel: "API default", engineLabel: (e: string) => e.toUpperCase(), providerLabel: "OpenAI", keyLabel: (id: number) => (id === 1 ? "Key 1" : undefined) };
      assert.equal(choiceLabel({ kind: "provider", keyId: 1 }, labels), "OpenAI · Key 1");
      assert.equal(choiceLabel({ kind: "provider", keyId: 9 }, labels), "OpenAI · removed key");
      assert.equal(choiceLabel({ kind: "provider", keyId: null }, labels), "Any OpenAI key");
      assert.equal(choiceLabel({ kind: "engine", engine: "claude" }, labels), "CLAUDE subscription");
    });
  });

  it("words the documented key edit refusals", () => {
    assert.match(routingErrorText({ code: "engine_disabled", message: "x" }, "Grok"), /^Grok is switched off fleet-wide/);
    assert.equal(routingErrorText({ code: "invalid_request", message: "fallback requires source \"upstream\"" }), "fallback requires source \"upstream\"");
    assert.equal(routingErrorText(null), "");
  });
});
