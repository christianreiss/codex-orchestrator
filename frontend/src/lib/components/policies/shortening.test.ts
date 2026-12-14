import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ARMING_FAMILIES, eligibleCount, housekeepingNarrows, inactivityShortens, shortenedFamilies } from "./shortening.ts";

describe("retention shortening (D-5)", () => {
  it("counts turning inactivity pruning on as shortening, lengthening and turning off as not", () => {
    assert.equal(inactivityShortens(30, 7), true);
    assert.equal(inactivityShortens(0, 7), true);
    assert.equal(inactivityShortens(7, 30), false);
    assert.equal(inactivityShortens(30, 0), false);
    assert.equal(inactivityShortens(30, 30), false);
  });

  it("asks for housekeeping when it is turned on or a limit shrinks, never while it stays off", () => {
    const rule = { enabled: true, retention_days: 30, max_bytes: 5, min_age_days: 7 };
    assert.equal(housekeepingNarrows(rule, { ...rule, retention_days: 14 }), true);
    assert.equal(housekeepingNarrows(rule, { ...rule, max_bytes: 4 }), true);
    assert.equal(housekeepingNarrows(rule, { ...rule, min_age_days: 3 }), true);
    assert.equal(housekeepingNarrows({ ...rule, enabled: false }, rule), true);
    assert.equal(housekeepingNarrows(rule, { ...rule, retention_days: 60 }), false);
    assert.equal(housekeepingNarrows({ ...rule, enabled: false }, { ...rule, enabled: false, retention_days: 1 }), false);
    assert.equal(housekeepingNarrows(rule, { ...rule, enabled: false }), false);
  });

  it("counts only the families a shortened field governs, cold ones only while cleanup is on", () => {
    const saved = { audit_days: 14, history_hours: 24, quota_days: 7, armed: false };
    assert.deepEqual(shortenedFamilies(saved, { ...saved, audit_days: 7, history_hours: 12 }), ["portal", "conversations"]);
    assert.deepEqual(shortenedFamilies({ ...saved, armed: true }, { ...saved, armed: true, audit_days: 7, quota_days: 30 }), ["auditlogs", "adminaudit"]);
    assert.deepEqual(shortenedFamilies(saved, { ...saved, history_hours: 48 }), []);
    const preview = { auditlogs: { eligible: 3 }, adminaudit: { eligible: 2 }, quota: { eligible: 5 }, receipts: { eligible: 1 }, portal: { eligible: 4 } };
    assert.equal(eligibleCount(["auditlogs", "adminaudit"], preview), 5);
    assert.equal(eligibleCount(ARMING_FAMILIES, preview), 11);
    assert.equal(eligibleCount(["conversations"], preview), 0);
  });
});
