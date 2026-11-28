import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ApiBackendEngine, ApiSurfaceRow } from "../../api/types";

const mod: string = "./gateway-model.ts";
const {
  ANSWER_OPTIONS, GATEWAY_SURFACES, answerOf, answeredByLabel, effectiveRoute, keyAdminPath, keyApiLabel, keySurface,
  routeEngine, routeOf, routingErrorText, surfaceKeys, surfaceStatus,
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
    assert.equal(keyAdminPath("kimi"), "/admin/kimi");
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
      answer: "emulated", source: "emulated", fallback: null, backend: "codex", pinned: false, backendPinned: false,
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

  it("words the documented key edit refusals", () => {
    assert.match(routingErrorText({ code: "engine_disabled", message: "x" }, "Grok"), /^Grok is switched off fleet-wide/);
    assert.equal(routingErrorText({ code: "invalid_request", message: "fallback requires source \"upstream\"" }), "fallback requires source \"upstream\"");
    assert.equal(routingErrorText(null), "");
  });
});
