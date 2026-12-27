import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { emulatedShare, emulationWords, resumeWords, warningWords } from "./quota-policy-words.ts";

const policy = { unlimited: false, short_warn_percent: 85, long_warn_percent: 85, short_auto_resume: true, long_auto_resume: false };

describe("quota policy in words", () => {
  it("says one threshold once and tells two by the first warning", () => {
    assert.equal(warningWords(policy), "Warns at 85%");
    assert.equal(warningWords({ ...policy, short_warn_percent: 90, long_warn_percent: 80 }), "Warns from 80%");
  });

  it("names the only window that warns, and never reads a missing threshold as 0", () => {
    assert.equal(warningWords({ ...policy, short_warn_percent: null }), "Warns at 85%, long window only");
    assert.equal(warningWords({ ...policy, long_warn_percent: null }), "Warns at 85%, short window only");
    assert.equal(warningWords({ ...policy, short_warn_percent: null, long_warn_percent: null }), "No warnings");
  });

  it("says after which reset interrupted work goes on", () => {
    assert.equal(resumeWords(policy), "Interrupted work resumes after a short window's reset.");
    assert.equal(resumeWords({ ...policy, long_auto_resume: true }), "Interrupted work resumes after every reset.");
    assert.equal(resumeWords({ ...policy, short_auto_resume: false, long_auto_resume: true }), "Interrupted work resumes after a long window's reset.");
    assert.equal(resumeWords({ ...policy, short_auto_resume: false }), "Interrupted work waits for you.");
  });

  it("mentions the emulated quota only while it is on, and whether it stops work", () => {
    const emulation = { enabled: true, window_hours: 8, action: "hard_stop", auto_resume: false } as const;
    assert.equal(emulationWords(emulation), "Emulated 8-hour quota: stops new work when it is used up.");
    assert.equal(emulationWords({ ...emulation, window_hours: 5, action: "suggest_pause" }), "Emulated 5-hour quota: only warns.");
    assert.equal(emulationWords({ ...emulation, enabled: false }), null);
    assert.equal(emulationWords(undefined), null);
    assert.equal(emulatedShare(8), "4.76");
  });
});
