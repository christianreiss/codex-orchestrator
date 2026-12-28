import assert from "node:assert/strict";
import { describe, it } from "node:test";

const mod: string = "./key-refusals.ts";
const { keysSignal, standingRefusal } = (await import(mod)) as typeof import("./key-refusals");

const now = Date.parse("2026-12-28T17:00:00Z");
const refusal = { at: "2026-12-28T16:50:00Z", code: "credit_used_up", message: "The monthly credit is used up." };
const key = (name: string, over: object = {}) => ({ name, is_active: true as number | boolean, expires_at: null as string | null, refusal, ...over });

describe("refused app keys", () => {
  it("stands on a key apps can use, and only there", () => {
    assert.equal(standingRefusal(key("Jarvis"), now), refusal);
    assert.equal(standingRefusal(key("Jarvis", { is_active: 1, expires_at: "2027-01-01T00:00:00Z" }), now), refusal);
    // Off or expired: refused on purpose, nobody has to look.
    assert.equal(standingRefusal(key("Off", { is_active: 0 }), now), null);
    assert.equal(standingRefusal(key("Old", { expires_at: "2026-12-28T16:59:00Z" }), now), null);
    // Answered again, or an older server that does not say.
    assert.equal(standingRefusal(key("Fine", { refusal: null }), now), null);
    assert.equal(standingRefusal(key("Older", { refusal: undefined }), now), null);
  });

  it("counts them and names the only one", () => {
    assert.deepEqual(keysSignal([], now), { refused: 0, name: null });
    assert.deepEqual(keysSignal([key("Jarvis"), key("Fine", { refusal: null }), key("Off", { is_active: false })], now), { refused: 1, name: "Jarvis" });
    assert.deepEqual(keysSignal([key("Jarvis"), key("Hermes")], now), { refused: 2, name: null });
  });
});
