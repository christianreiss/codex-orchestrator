import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

const mod: string = "./access-decision.ts";
const { ACCESS_ALLOW_MINUTES, ACCESS_ALLOW_LABEL, ACCESS_DENY_LABEL, accessOpenText, fleetOpenText, domainAllowLabel, domainConfirmLabel, durationWords, requestSpanMs, remainingFraction, autoDenyText } = (await import(mod)) as typeof import("./access-decision");

describe("one access decision default (P1-10)", () => {
  it("is the contract's 480 minutes, said as 8 hours", () => {
    const contract = JSON.parse(readFileSync(new URL("../../../../../docs/contracts/status-terms.json", import.meta.url), "utf8"));
    assert.equal(contract.groups.access.allow.default_minutes, 480);
    assert.equal(ACCESS_ALLOW_MINUTES, 480);
    assert.equal(ACCESS_ALLOW_LABEL, "Allow for 8 hours");
    // The contract's `access.deny`: the console and the Android app say the same words.
    assert.equal(ACCESS_DENY_LABEL, "Deny access");
  });
  it("says durations in words", () => {
    assert.deepEqual([60, 90, 45, 1, 480].map(durationWords), ["1 hour", "1 hour 30 minutes", "45 minutes", "1 minute", "8 hours"]);
  });
});

describe("a request's countdown comes from its own timestamps (P2-1)", () => {
  const FIVE = 5 * 60_000;
  const asked = "2026-12-14T10:00:00Z";
  it("spans requested_at to expires_at, the TTL only as a fallback", () => {
    assert.equal(requestSpanMs({ requested_at: asked, expires_at: "2026-12-14T10:10:00Z" }, FIVE), 10 * 60_000);
    assert.equal(requestSpanMs({ requested_at: null, expires_at: "2026-12-14T10:10:00Z" }, FIVE), FIVE);
    assert.equal(requestSpanMs({ requested_at: asked, expires_at: asked }, FIVE), FIVE);
  });
  it("fills the bar by the request's own span", () => {
    const expires = Date.parse("2026-12-14T10:10:00Z");
    // A 10-minute request with 10 minutes left is a full bar, not one clamped from a 5-minute TTL.
    assert.equal(remainingFraction(expires, 10 * 60_000, Date.parse(asked)), 1);
    assert.equal(remainingFraction(expires, 10 * 60_000, Date.parse("2026-12-14T10:05:00Z")), 0.5);
    assert.equal(remainingFraction(null, FIVE, 0), 1);
  });
});

describe("the time left on a request", () => {
  it("says what will happen, in minutes until the last one", () => {
    assert.deepEqual([600_000, 300_000, 299_000, 241_000, 60_000].map(autoDenyText), ["Auto-denies in 10 min", "Auto-denies in 5 min", "Auto-denies in 5 min", "Auto-denies in 5 min", "Auto-denies in 1 min"]);
    assert.deepEqual([59_000, 4_200, 0, -5_000].map(autoDenyText), ["Auto-denies in 0:59", "Auto-denies in 0:05", "Auto-denies in 0:00", "Auto-denies in 0:00"]);
  });
});

describe("Allow domain names its scope and duration (C-5)", () => {
  it("says what it opens and for how long on the trigger", () => {
    assert.equal(domainAllowLabel("example.net"), "Allow *.example.net for 8 hours…");
    assert.equal(domainAllowLabel("example.net", 3), "Allow *.example.net for 8 hours… (3)");
    assert.equal(domainAllowLabel(null), "Allow domain…");
  });
  it("says the chosen duration, or that it never ends, on the confirm button", () => {
    assert.equal(domainConfirmLabel(90, false), "Allow for 1 hour 30 minutes");
    assert.equal(domainConfirmLabel(480, true), "Allow with no end");
  });
});

describe("open access words (C-12, C-13)", () => {
  it("say the end time in the contract's words", () => {
    assert.equal(accessOpenText("18:15"), "Open access until 18:15");
    assert.equal(fleetOpenText("18:15"), "Open access for all hosts until 18:15");
  });
});
