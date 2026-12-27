import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ProviderKey } from "../../api/types";

const mod: string = "./provider-key-model.ts";
const { apiOrder, creditBar, creditCalibrationNotes, creditPool, displayOrder, drainSummary, errorField, failoverOrder, formatCents, isUsable, keyErrorText, moveAmong, ordinal, parseDollars, pinnedWhere, pinsClearedText, removalConsequence, rotationFrom, tryOrder, validateKeyValue, VERIFICATION } =
  (await import(mod)) as typeof import("./provider-key-model");

const key = (id: number, sort_order: number, patch: Partial<ProviderKey> = {}): ProviderKey => ({
  id, provider: "openai", label: `Key ${id}`, key_hint: "sk-proj-…abcd", base_url: null, effective_base_url: "https://api.openai.com/v1",
  sort_order, state: "active", verification_state: "valid", verification_reason: null, verification_checked_at: null,
  last_used_at: null, last_error_at: null, last_error_status: null, last_error_reason: null, created_by_admin_user_id: 1,
  created_at: "2026-11-26T10:00:00Z", updated_at: "2026-11-26T10:00:00Z", ...patch,
});
const openai = { label: "OpenAI", base_path: "/v1", source: "upstream" as const };

describe("provider key model", () => {
  it("names every verification state in sentence case", () => {
    assert.deepEqual(Object.values(VERIFICATION).map((v) => v.label), ["Verified", "Rejected", "Not checked yet", "Check failed"]);
  });

  it("treats only active, unrejected keys as failover candidates", () => {
    assert.equal(isUsable(key(1, 0)), true);
    assert.equal(isUsable(key(1, 0, { verification_state: "unverified" })), true);
    assert.equal(isUsable(key(1, 0, { verification_state: "error" })), true);
    assert.equal(isUsable(key(1, 0, { verification_state: "invalid" })), false);
    assert.equal(isUsable(key(1, 0, { state: "paused" })), false);
  });

  it("orders by sort order, then id, like the forward", () => {
    assert.deepEqual(failoverOrder([key(3, 1), key(2, 0), key(1, 1)]).map((k) => k.id), [2, 1, 3]);
  });

  it("says the next key takes over only while another usable key exists", () => {
    const keys = [key(1, 0), key(2, 1), key(3, 2, { state: "paused" })];
    assert.equal(removalConsequence(keys[0]!, keys, openai).text, "It is in use now. Key 2 takes over.");
    assert.equal(removalConsequence(keys[1]!, keys, openai).text, "It is not in use now. Requests keep going to Key 1.");
    // Key 2 in use: removing it hands over to Key 1 (wrap-around); removing Key 1 changes nothing.
    assert.match(removalConsequence(keys[1]!, keys, { ...openai, current_key_id: 2 }).text, /Key 1 takes over/);
    assert.match(removalConsequence(keys[0]!, keys, { ...openai, current_key_id: 2 }).text, /Requests keep going to Key 2/);
    assert.match(removalConsequence(keys[2]!, keys, openai).text, /No request uses it now/);
    const last = removalConsequence(keys[0]!, [keys[0]!, keys[2]!], openai);
    assert.equal(last.lastUsable, true);
    assert.match(last.text, /last usable OpenAI key: requests to \/v1 fail \(503\)/);
    const subscription = removalConsequence(keys[0]!, [keys[0]!], { ...openai, source: "emulated" });
    assert.match(subscription.text, /A subscription answers \/v1, so only app keys with their own choice of OpenAI are affected/);
    assert.match(subscription.text, /they fail, or a subscription takes over where you allowed it/);
  });

  it("says a subscription answers instead of 503 when the API falls back", () => {
    const keys = [key(1, 0)];
    const fallback = removalConsequence(keys[0]!, keys, { ...openai, fallback: "emulated" });
    assert.equal(fallback.lastUsable, true);
    assert.match(fallback.text, /a subscription answers \/v1 instead, and uses up its limit/);
    assert.doesNotMatch(fallback.text, /503/);
    // A fallback stored beside Subscription is no fallback for the API itself.
    assert.match(removalConsequence(keys[0]!, keys, { ...openai, source: "emulated", fallback: "emulated" }).text, /A subscription answers \/v1, so only app keys/);
    // Another usable key still takes over first.
    assert.match(removalConsequence(keys[0]!, [...keys, key(2, 1)], { ...openai, fallback: "emulated" }).text, /Key 2 takes over/);
  });

  it("drains only keys with credit left and says how much is left, who takes over and until when", () => {
    const credit = (amount: number, left: number, day: string) => ({
      amount_cents: amount, remaining_cents: left, spent_cents: amount - left, exhausted: left <= 0, next_reset_at: `2026-12-${day}T00:00:00.000Z`,
    }) as unknown as NonNullable<ProviderKey["credit"]>;
    const paid = key(1, 0);
    const a = key(2, 1, { credit: credit(20_000, 14_300, "20") });
    const b = key(3, 2, { credit: credit(5_000, 5_000, "12") });
    const paused = key(4, 3, { state: "paused", credit: credit(9_900, 9_900, "02") });
    const keys = [paid, a, b, paused];
    // The server's order holds every tier; the preferred paid key leads it.
    const drain = { ...openai, fallback: "credit_drain", key_order: [1, 3, 2], current_key_id: 1 };
    assert.deepEqual(apiOrder(keys, drain).map((k) => k.id), [3, 2]);
    assert.deepEqual(apiOrder(keys, { ...drain, fallback: "emulated" }).map((k) => k.id), [1, 3, 2]);
    assert.deepEqual(creditPool(keys), { keys: 2, leftCents: 19_300, amountCents: 25_000, nextResetAt: "2026-12-12T00:00:00.000Z" });
    assert.deepEqual(drainSummary(keys, drain), {
      text: "$57 of $250 monthly credit used",
      detail: "/v1 spends only the monthly credit of 2 keys. Once it is used up, a subscription answers until the next one renews on 12 Dec.",
    });
    assert.match(drainSummary([paid, a], drain).detail, /^\/v1 spends only the monthly credit\. .* renews on 20 Dec\.$/);
    const used = [paid, { ...a, credit: credit(20_000, 0, "20") }];
    assert.deepEqual(drainSummary(used, drain), { text: "Monthly credit used up: a subscription answers until 20 Dec.", detail: "/v1 spends only monthly credit. The next one renews on 20 Dec." });
    assert.deepEqual(drainSummary([paid], drain), { text: "No monthly credit: a subscription answers.", detail: "/v1 spends only monthly credit, and no usable key carries one." });

    assert.match(removalConsequence(b, keys, drain).text, /in use now. Key 2 takes over/);
    assert.match(removalConsequence(paid, keys, drain).text, /no monthly credit left, so \/v1 does not use it now/);
    const last = removalConsequence(a, [paid, a], drain);
    assert.equal(last.lastUsable, true);
    assert.match(last.text, /last OpenAI key with monthly credit left: a subscription answers \/v1/);
  });

  it("starts at the key in use and wraps around over usable keys only", () => {
    const keys = [key(1, 0), key(2, 1, { verification_state: "invalid" }), key(3, 2), key(4, 3)];
    assert.deepEqual(rotationFrom(keys, 3).map((k) => k.id), [3, 4, 1]);
    assert.deepEqual(rotationFrom(keys, null).map((k) => k.id), [1, 3, 4]);
    assert.deepEqual(rotationFrom(keys, 2).map((k) => k.id), [1, 3, 4]);
  });

  it("places server rejections beside the field they belong to", () => {
    assert.equal(errorField({ code: "gateway_key_not_allowed" }), "key");
    assert.equal(errorField({ code: "provider_key_duplicate" }), "key");
    assert.equal(errorField({ code: "invalid_base_url" }), "base_url");
    assert.equal(errorField({ code: "invalid_request", message: "label is required" }), "label");
    assert.equal(errorField({ code: "invalid_request", message: "key must be 16-1024 characters" }), "key");
    assert.equal(errorField({ code: "invalid_request", message: "credit_reset_day is required with a credit" }), "credit_reset_day");
    assert.equal(errorField({ code: "credit_not_supported" }), "credit_cents");
    assert.equal(errorField({ code: "engine_disabled" }), null);
    assert.equal(errorField(null), null);
  });

  it("explains every documented failure with a next step", () => {
    for (const code of ["gateway_key_not_allowed", "provider_key_duplicate", "invalid_base_url", "provider_key_not_found", "provider_key_order_mismatch", "provider_key_not_usable", "engine_disabled", "provider_key_missing", "provider_key_credit_ordered", "provider_key_no_credit", "credit_not_supported"]) {
      const text = keyErrorText({ code, message: "server text" }, "OpenAI", "Codex");
      assert.ok(text.length > 20, code);
      assert.doesNotMatch(text, /^server text$/, code);
    }
    assert.match(keyErrorText({ code: "engine_disabled" }, "xAI", "Grok"), /^Grok is switched off fleet-wide/);
    assert.match(keyErrorText({ code: "engine_disabled" }, "Moonshot AI", "Kimi Code"), /^Kimi Code is switched off fleet-wide/);
    assert.equal(keyErrorText({ code: "other", message: "Plain failure" }), "Plain failure");
  });

  it("checks the key shape at submission without echoing it", () => {
    assert.equal(validateKeyValue(""), "Paste the API key.");
    assert.match(validateKeyValue("short") ?? "", /16 to 1,024/);
    assert.match(validateKeyValue("sk-proj-0123456789 abcdef") ?? "", /spaces/);
    assert.equal(validateKeyValue("  sk-proj-0123456789abcdef  "), null);
  });

  it("follows the server's key order and falls back to the rotation without one", () => {
    const keys = [key(1, 0), key(2, 1), key(3, 2, { state: "paused" })];
    assert.deepEqual(tryOrder(keys, { key_order: [2, 1] }).map((k) => k.id), [2, 1]);
    assert.deepEqual(tryOrder(keys, { current_key_id: 2 }).map((k) => k.id), [2, 1]);
    // The removal consequence names the next key in that order.
    assert.match(removalConsequence(keys[1]!, keys, { ...openai, key_order: [2, 1] }).text, /Key 1 takes over/);
  });

  it("shows keys with credit left by reset, then plain keys, then used-up credits", () => {
    const credit = (next: string, exhausted = false) => ({
      amount_cents: 20_000, reset_day: 1, period_start: "2026-11-01T00:00:00.000Z", next_reset_at: next, spent_cents: 0,
      remaining_cents: exhausted ? 0 : 20_000, exhausted, provider_refused_at: null, unmetered_requests: 0, unpriced_model: null, adjusted_at: null,
    });
    const keys = [
      key(1, 0),
      key(2, 1, { credit: credit("2026-12-20T00:00:00.000Z") }),
      key(3, 2, { credit: credit("2026-12-05T00:00:00.000Z", true) }),
      key(4, 3, { credit: credit("2026-12-12T00:00:00.000Z") }),
      key(5, 4),
    ];
    assert.deepEqual(displayOrder(keys).map((k) => k.id), [4, 2, 1, 5, 3]);
    // Moving key 5 up among the keys without a credit swaps it with key 1 only.
    assert.deepEqual(moveAmong([1, 2, 3, 4, 5], [1, 5], 5, -1), [5, 2, 3, 4, 1]);
    assert.equal(moveAmong([1, 2, 3, 4, 5], [1, 5], 1, -1), null);
  });

  it("fills the credit bar with what is used and says used up in words", () => {
    const base = {
      amount_cents: 20_000, reset_day: 12, period_start: "2026-11-12T00:00:00.000Z", next_reset_at: "2026-12-12T00:00:00.000Z",
      spent_cents: 5_700, remaining_cents: 14_300, exhausted: false, provider_refused_at: null, unmetered_requests: 0, unpriced_model: null, adjusted_at: null,
    };
    const bar = creditBar(base);
    assert.equal(bar.text, "$57 of $200 used");
    assert.equal(bar.resets, "resets 12 Dec");
    assert.equal(bar.percentUsed, 29);
    assert.equal(bar.tone, "primary");
    // The accessible value repeats the visible line word for word, then says whose figure it is.
    assert.equal(bar.label, "$57 of $200 used · resets 12 Dec (00:00 UTC), an estimate by this server");
    assert.equal(creditBar({ ...base, spent_cents: 19_000, remaining_cents: 1_000 }).tone, "warning");
    const refused = creditBar({ ...base, exhausted: true, provider_refused_at: "2026-12-01T00:00:00Z" });
    assert.equal(refused.percentUsed, 100);
    assert.equal(refused.tone, "destructive");
    assert.equal(refused.text, "Used up (refused by provider)");
    assert.equal(refused.label, "Used up (refused by provider) · resets 12 Dec (00:00 UTC), an estimate by this server");
  });

  it("explains the estimate at a refusal, the renewal check and a seen renewal", () => {
    const base = {
      amount_cents: 20_000, reset_day: 1, period_start: "2026-12-01T00:00:00.000Z", next_reset_at: "2027-01-01T00:00:00.000Z",
      spent_cents: 18_652, remaining_cents: 1_348, exhausted: true, provider_refused_at: "2026-12-07T11:19:31.142Z", unmetered_requests: 0,
      unpriced_model: null, adjusted_at: null, refused_estimate_cents: 18_652, fully_metered: false, estimate_error_percent: null, renewed_at: null,
    };
    const partial = creditCalibrationNotes(base);
    assert.equal(partial[0], "When the provider refused, this server had estimated $186 spent.");
    assert.match(partial[1]!, /did not start at a renewal this server saw/);
    assert.match(partial[2]!, /every 30 minutes/);
    const full = creditCalibrationNotes({ ...base, fully_metered: true, estimate_error_percent: -6.7 });
    assert.equal(full[1], "The estimate was 6.7% below the credit.");
    assert.equal(creditCalibrationNotes({ ...base, fully_metered: true, estimate_error_percent: 2 })[1], "The estimate was 2% above the credit.");
    const renewed = creditCalibrationNotes({ ...base, exhausted: false, provider_refused_at: null, refused_estimate_cents: null, renewed_at: "2026-12-14T09:30:00.000Z" });
    assert.deepEqual(renewed, ["Renewal seen on 14 Dec; the reset day was taken from it."]);
    // An older server sends none of the calibration fields.
    assert.deepEqual(creditCalibrationNotes({ ...base, exhausted: false, provider_refused_at: null, refused_estimate_cents: undefined, renewed_at: undefined }), []);
  });

  it("formats and parses dollar amounts", () => {
    assert.equal(formatCents(14_399), "$143");
    assert.equal(formatCents(950), "$9.50");
    assert.equal(formatCents(0), "$0");
    assert.equal(formatCents(2_000_000), "$20,000");
    assert.equal(parseDollars("200"), 20_000);
    assert.equal(parseDollars("$199.5"), 19_950);
    assert.equal(parseDollars("1,000.25"), 100_025);
    assert.equal(parseDollars("abc"), null);
    assert.equal(parseDollars("1.234"), null);
    assert.equal(ordinal(1), "1st");
    assert.equal(ordinal(2), "2nd");
    assert.equal(ordinal(13), "13th");
    assert.equal(ordinal(23), "23rd");
  });
});

describe("provider key pins", () => {
  it("names where a key is pinned and what a delete clears", () => {
    assert.equal(pinnedWhere({ pinned_by: { surface: true, gateway_keys: 2 } }, "/v1"), "/v1 and 2 app keys");
    assert.equal(pinnedWhere({ pinned_by: { surface: false, gateway_keys: 1 } }, "/v1"), "1 app key");
    assert.equal(pinnedWhere({ pinned_by: { surface: false, gateway_keys: 0 } }, "/v1"), null);
    assert.equal(pinnedWhere({}, "/v1"), null);
    assert.match(pinsClearedText({ pinned_by: { surface: true, gateway_keys: 0 } }, "/v1") ?? "", /goes first for \/v1\. That choice is cleared/);
    assert.equal(pinsClearedText({ pinned_by: { surface: false, gateway_keys: 0 } }, "/v1"), null);
  });
});
