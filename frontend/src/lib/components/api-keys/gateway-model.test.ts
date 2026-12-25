import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ApiBackendEngine, ApiSurfaceRow } from "../../api/types";

const mod: string = "./gateway-model.ts";
const {
  FOLLOW_API, GATEWAY_SURFACES, answerOf, answerSteps, answeredByLabel, backendSummary, bulkBackendPlan, drainBlocked, draftRoute, engineDraft, followBlocked, newKeyDraft, effectiveRoute, keyApiLabel, keyDraft, keyDraftPatch, keySurface,
  menuProviderKeys, newKeyRoute, routeOf, routingErrorText, sameDraft, startsBilling, surfaceDraft, surfaceDraftSteps, surfaceKeys, surfaceStatus,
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

  it("names the answers without tiers", () => {
    assert.equal(answeredByLabel("upstream", "credit_drain"), "Monthly credit, then subscription");
    assert.equal(answeredByLabel("upstream", "emulated"), "Provider API key, then subscription");
    assert.equal(answeredByLabel("upstream", null), "Provider API key");
    assert.equal(answeredByLabel(undefined, undefined), "Subscription");
  });

  it("reads source and fallback like the server: a known fallback counts beside upstream only", () => {
    assert.equal(answerOf("emulated", "emulated"), "emulated");
    assert.equal(answerOf("upstream", "none"), "upstream");
    assert.equal(answerOf(null, "emulated"), "emulated");
    assert.equal(answerOf("upstream", "credit_drain"), "credit-drain");
    assert.equal(answerOf("emulated", "credit_drain"), "emulated");
    assert.deepEqual(routeOf("credit-drain"), { source: "upstream", fallback: "credit_drain" });
    assert.deepEqual(routeOf("upstream-fallback"), { source: "upstream", fallback: "emulated" });
    assert.deepEqual(routeOf("upstream"), { source: "upstream", fallback: null });
    assert.deepEqual(routeOf("emulated"), { source: "emulated", fallback: null });
  });

  it("says in plain words who is asked first, who takes over and what it costs", () => {
    const names = { codex: "Codex", claude: "Claude", grok: "Grok", kimi: "Kimi Code" } as const;
    const words = { engineLabel: (engine: ApiBackendEngine) => names[engine], engineEnabled: () => true, keyLabel: (id: number) => (id === 1 ? "Main" : undefined) };
    const steps = (patch: Partial<ApiSurfaceRow>) => {
      const api = row(patch);
      return answerSteps(draftRoute(surfaceDraft(api), api), api, words);
    };
    assert.deepEqual(steps({ backend: "claude" }), [{ engine: "claude", title: "Claude subscription", detail: "Covered by the subscription, but uses up its limit." }]);
    assert.deepEqual(steps({ source: "upstream", provider_key_id: 1 }), [{ engine: null, title: "OpenAI API key", detail: "Every request is charged to your OpenAI account. Starts with the key “Main”." }]);
    assert.deepEqual(steps({ source: "upstream", provider_key_id: 9 })[0]!.detail, "Every request is charged to your OpenAI account.");
    const fallback = steps({ source: "upstream", fallback: "emulated", backend: "claude" });
    assert.deepEqual(fallback.map((step) => step.engine), [null, "claude"]);
    assert.match(fallback[1]!.detail, /^Takes over when no key can answer\./);
    const drain = steps({ source: "upstream", fallback: "credit_drain" });
    assert.equal(drain[0]!.detail, "Spends only the monthly credit of your OpenAI keys.");
    assert.match(drain[1]!.detail, /^Takes over when that credit is used up, until it renews\./);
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

    it("spends the monthly credit first and says when nobody answers after it", () => {
      const api = row({ source: "upstream", fallback: "credit_drain", backend: "claude", provider_keys: { active: 1, usable: 1 } });
      const both = surfaceStatus(api, ctx(on("codex", "claude")));
      assert.deepEqual([both.tone, both.serving, both.needsAction], ["ok", true, false]);
      assert.match(both.detail, /^Spends the monthly credit of the OpenAI keys, then the .+ subscription answers\.$/);
      const alone = surfaceStatus(api, ctx(on("codex")));
      assert.deepEqual([alone.tone, alone.serving, alone.needsAction], ["degraded", true, true]);
      assert.match(alone.detail, /requests fail once it is used up/);
      assert.equal(surfaceStatus({ ...api, provider_keys: { active: 0, usable: 0 } }, ctx(on("codex", "claude"))).label, "Enabled, subscription answers");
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

  describe("backend editor", () => {
    const key = (patch: Record<string, unknown> = {}) => ({ source: null, fallback: null, backend_engine: null, provider_key_id: null, ...patch });
    const sub = (engine: ApiBackendEngine) => ({ mode: "subscription", engine, keyId: null, fallback: null }) as const;
    const labels = { codex: "Codex", claude: "Claude", grok: "Grok", kimi: "Kimi Code" };
    const words = (...enabled: ApiBackendEngine[]) => ({ engineLabel: (e: ApiBackendEngine) => labels[e], engineEnabled: on(...enabled), keyLabel: (id: number) => (id === 1 ? "Key 1" : undefined) });

    it("reads a key's own backend, also when it stores only an engine", () => {
      const upstream = row({ source: "upstream", fallback: "emulated", provider_key_id: 4 });
      assert.deepEqual(keyDraft(key(), row()), FOLLOW_API);
      assert.deepEqual(keyDraft(key(), upstream), FOLLOW_API);
      assert.deepEqual(keyDraft(key({ source: "emulated", backend_engine: "grok" }), upstream), sub("grok"));
      assert.deepEqual(keyDraft(key({ source: "emulated" }), row({ backend: "claude" })), sub("claude"));
      assert.deepEqual(keyDraft(key({ backend_engine: "claude" }), row()), sub("claude"));
      // While the API forwards to its provider, that key follows it.
      assert.deepEqual(keyDraft(key({ backend_engine: "claude" }), upstream), FOLLOW_API);
      assert.deepEqual(keyDraft(key({ source: "upstream", provider_key_id: 7 }), upstream), { mode: "provider", engine: null, keyId: 7, fallback: null });
      assert.deepEqual(keyDraft(key({ source: "upstream", fallback: "emulated", backend_engine: "claude" }), row()), { mode: "provider", engine: "claude", keyId: null, fallback: "emulated" });
    });

    it("stores a key's backend as one complete route and reads it back", () => {
      assert.deepEqual(keyDraftPatch(FOLLOW_API), { source: null, fallback: null, backend_engine: null, provider_key_id: null });
      assert.deepEqual(keyDraftPatch(sub("claude")), { source: "emulated", fallback: null, backend_engine: "claude", provider_key_id: null });
      assert.deepEqual(keyDraftPatch({ mode: "provider", engine: "claude", keyId: 7, fallback: null }), { source: "upstream", fallback: null, provider_key_id: 7 });
      for (const draft of [FOLLOW_API, sub("kimi"), { mode: "provider", engine: "grok", keyId: 2, fallback: "emulated" }, { mode: "provider", engine: null, keyId: null, fallback: null }] as const) {
        assert.equal(sameDraft(keyDraft({ ...key(), ...keyDraftPatch(draft) }, row()), draft), true);
      }
      assert.deepEqual(newKeyRoute(FOLLOW_API), {});
      assert.deepEqual(newKeyRoute(sub("claude")), { source: "emulated", backend_engine: "claude" });
      assert.deepEqual(newKeyRoute({ mode: "provider", engine: "claude", keyId: 3, fallback: "emulated" }), { source: "upstream", fallback: "emulated", provider_key_id: 3, backend_engine: "claude" });
    });

    it("counts only the parts a mode uses as a change", () => {
      const provider = { mode: "provider", engine: "claude", keyId: null, fallback: null } as const;
      assert.equal(sameDraft(provider, { ...provider, engine: "grok" }), true);
      assert.equal(sameDraft({ ...provider, fallback: "emulated" }, { ...provider, engine: "grok", fallback: "emulated" }), false);
      assert.equal(sameDraft(provider, { ...provider, keyId: 1 }), false);
      assert.equal(sameDraft(sub("claude"), sub("grok")), false);
    });

    it("orders an API's writes so no unchosen engine answers in between", () => {
      const upstream = row({ source: "upstream", fallback: "emulated", backend: "claude", provider_key_id: 3 });
      assert.deepEqual(surfaceDraft(upstream), { mode: "provider", engine: "claude", keyId: 3, fallback: "emulated" });
      assert.deepEqual(surfaceDraftSteps(surfaceDraft(upstream), upstream), []);
      assert.deepEqual(surfaceDraftSteps(sub("grok"), upstream), [
        { kind: "backend", backend: "grok" },
        { kind: "source", source: "emulated", fallback: null, providerKeyId: null },
      ]);
      assert.deepEqual(surfaceDraftSteps({ mode: "provider", engine: "grok", keyId: 9, fallback: "emulated" }, row()), [
        { kind: "source", source: "upstream", fallback: "emulated", providerKeyId: 9 },
        { kind: "backend", backend: "grok" },
      ]);
      // Without a fallback the engine is not used, so it is not written.
      assert.deepEqual(surfaceDraftSteps({ mode: "provider", engine: "grok", keyId: null, fallback: null }, row()), [{ kind: "source", source: "upstream", fallback: null, providerKeyId: null }]);
      assert.deepEqual(surfaceDraftSteps({ mode: "provider", engine: "grok", keyId: 3, fallback: "emulated" }, upstream), [{ kind: "backend", backend: "grok" }]);
      assert.deepEqual(surfaceDraftSteps(sub("claude"), row()), [{ kind: "backend", backend: "claude" }]);
    });

    it("says billing starts only on the way from a subscription to the provider", () => {
      assert.equal(startsBilling("emulated", "upstream"), true);
      assert.equal(startsBilling("emulated", "upstream-fallback"), true);
      assert.equal(startsBilling("upstream", "upstream-fallback"), false);
      assert.equal(startsBilling("upstream", "emulated"), false);
      // Draining the monthly credit bills nothing beyond it; leaving that limit does.
      assert.equal(startsBilling("emulated", "credit-drain"), false);
      assert.equal(startsBilling("upstream", "credit-drain"), false);
      assert.equal(startsBilling("credit-drain", "upstream-fallback"), true);
    });

    it("puts a backend into words and says when requests get no answer", () => {
      const read = (route: Parameters<typeof keyDraft>[0], api = row(), ...enabled: ApiBackendEngine[]) => backendSummary(effectiveRoute(route, api), api, words(...enabled));
      assert.deepEqual(read(key({ backend_engine: "claude" }), row(), "claude"), { engine: "claude", title: "Claude", detail: "Subscription", warning: null, fix: null, unanswered: false });
      const off = read(key(), row(), "claude");
      assert.equal(off.warning, "Codex is switched off fleet-wide. Requests get no answer.");
      assert.equal(off.fix, "engines");
      // The API's own switch is shown elsewhere.
      assert.equal(read(key(), row({ disabled: true }), "codex").warning, null);
      const billed = read(key({ source: "upstream", fallback: "emulated", backend_engine: "claude", provider_key_id: 1 }), row(), "codex", "claude");
      assert.deepEqual([billed.engine, billed.title, billed.detail, billed.warning], [null, "OpenAI API key", "Billed · Key 1 first · then Claude subscription", null]);
      assert.equal(read(key({ source: "upstream", fallback: "credit_drain", backend_engine: "claude" }), row(), "codex", "claude").detail, "Monthly credit only · then Claude subscription");
      const noKey = read(key({ source: "upstream" }), row({ provider_keys: { active: 0, usable: 0 } }), "codex");
      assert.equal(noKey.warning, "No usable OpenAI key is stored. Requests get no answer.");
      assert.equal(noKey.fix, "provider-keys");
      assert.equal(backendSummary(effectiveRoute(key(), undefined), undefined, words()).title, "API default");
      assert.equal(backendSummary(draftRoute(sub("grok"), row()), row(), words("grok")).title, "Grok");
    });

    it("blocks following an API nobody answers, never on a guess", () => {
      assert.equal(followBlocked(row(), words("codex")), null);
      assert.equal(followBlocked(row(), words("claude")), "Codex is switched off fleet-wide. Requests get no answer.");
      // The API's own switch is no reason: it is shown and changed elsewhere.
      assert.equal(followBlocked(row({ disabled: true }), words("codex")), null);
      assert.equal(followBlocked(undefined, words()), null);
      assert.equal(followBlocked(row(), { ...words(), engineEnabled: () => undefined }), null);
      // A fallback that still answers is an answer.
      const noKey = { provider_keys: { active: 0, usable: 0 }, source: "upstream" } as const;
      assert.equal(followBlocked(row({ ...noKey, fallback: "emulated", backend: "claude" }), words("codex", "claude")), null);
      assert.match(followBlocked(row(noKey), words("codex"))!, /^No usable OpenAI key is stored\./);
    });

    it("starts a new key on an engine that is on when nobody answers its API", () => {
      assert.deepEqual(newKeyDraft(row(), words("codex", "claude"), ["codex", "claude"]), FOLLOW_API);
      assert.deepEqual(newKeyDraft(row(), words("claude"), ["claude"]), engineDraft("claude"));
      assert.deepEqual(newKeyDraft(row(), words(), []), FOLLOW_API);
      assert.deepEqual(newKeyDraft(undefined, words("claude"), ["claude"]), FOLLOW_API);
    });

    it("plans one backend for many keys: changes, keys that already match, and dead ends", () => {
      const openai = row();
      const anthropic = row({ surface: "anthropic", backend: "claude", identity_backend: "claude", provider_engine: "claude", provider_label: "Anthropic", source: "upstream" });
      const states = (keys: ReturnType<typeof key>[], api: ApiSurfaceRow | undefined, draft: Parameters<typeof draftRoute>[0], ...enabled: ApiBackendEngine[]) =>
        bulkBackendPlan(keys as never[], () => api, draft, words(...enabled)).map((item) => [item.state, item.now.title, item.next.title, item.bills]);
      assert.deepEqual(states([key(), key({ backend_engine: "claude" }), key({ source: "upstream" })], openai, sub("claude"), "claude"), [
        ["change", "Codex", "Claude", false], ["same", "Claude", "Claude", false], ["change", "OpenAI API key", "Claude", false],
      ]);
      // A key following an API that Claude answers is not pinned.
      assert.deepEqual(states([key()], row({ backend: "claude" }), sub("claude"), "claude"), [["same", "Claude", "Claude", false]]);
      assert.deepEqual(states([key({ source: "emulated", backend_engine: "claude" }), key()], openai, FOLLOW_API, "claude"), [
        ["blocked", "Claude", "Codex", false], ["same", "Codex", "Codex", false],
      ]);
      // Following an API its provider key answers starts a bill.
      assert.deepEqual(states([key({ source: "emulated", backend_engine: "grok" })], anthropic, FOLLOW_API, "claude", "grok"), [["change", "Grok", "Anthropic API key", true]]);
      assert.equal(bulkBackendPlan([key()] as never[], () => undefined, sub("claude"), words("claude"))[0]!.reason, "The API could not be read.");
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
      // Draining needs a usable key with a credit; unknown keys are left to the server.
      const credit = { exhausted: true } as never;
      assert.match(drainBlocked(keys as never, row())!, /^No usable OpenAI key carries a monthly credit yet/);
      assert.match(drainBlocked(keys.map((k) => (k.id === 1 ? k : { ...k, credit })) as never, row())!, /^No usable OpenAI key/);
      assert.equal(drainBlocked(keys.map((k) => ({ ...k, credit })) as never, row()), null);
      assert.equal(drainBlocked(undefined, row()), null);
    });
  });

  it("words the documented key edit refusals", () => {
    assert.match(routingErrorText({ code: "engine_disabled", message: "x" }, "Grok"), /^Grok is switched off fleet-wide/);
    assert.equal(routingErrorText({ code: "invalid_request", message: "fallback requires source \"upstream\"" }), "fallback requires source \"upstream\"");
    assert.match(routingErrorText({ code: "provider_key_no_credit", message: "x" }), /carries a monthly credit/);
    assert.match(routingErrorText({ code: "credit_not_supported", message: "x" }), /OpenAI and Anthropic keys only/);
    assert.equal(routingErrorText(null), "");
  });
});
