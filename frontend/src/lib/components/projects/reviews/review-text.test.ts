import assert from "node:assert/strict";
import { describe, it } from "node:test";

const reviewModule: string = "./review-text.ts";
const { bySeverity, explained, findingsWord, resultWords, running } = (await import(reviewModule)) as typeof import("./review-text");

const run = (over: object) => ({ mode: "full", status: "completed", counts: { P0: 0, P1: 2, P2: 5, suppressed: 3 }, verdict: null, ...over }) as never;

describe("a design review in words", () => {
  it("says where a design stands after its latest run", () => {
    assert.equal(resultWords(null), "Not reviewed yet");
    assert.equal(resultWords(run({ status: "scanning", counts: null })), "Scanning…");
    assert.equal(resultWords(run({ status: "validating", counts: null })), "Reviewing…");
    assert.equal(resultWords(run({ verdict: { verdict: "disagree" } })), "Changes needed · 7 findings");
    assert.equal(resultWords(run({ verdict: { verdict: "agree" }, counts: { P0: 0, P1: 0, P2: 0 } })), "No objections · no findings");
    assert.equal(resultWords(run({ mode: "quick", counts: { P0: 1 } })), "Quick scan · 1 finding");
    assert.equal(resultWords(run({ mode: "quick", counts: { P0: 1 } }), true), "1 finding");
    assert.equal(resultWords(run({ status: "failed", counts: null })), "Did not finish");
  });

  it("counts open findings only and never claims a count it does not have", () => {
    assert.equal(findingsWord({ P0: 0, P1: 0, P2: 0, suppressed: 4 }), "no findings");
    assert.equal(findingsWord(null), null);
  });

  it("groups findings by severity, the gravest first, without empty groups", () => {
    const groups = bySeverity([{ id: "a", priority: "P2" }, { id: "b", priority: "P0" }, { id: "c", priority: "P2" }] as never);
    assert.deepEqual(groups.map((group) => [group.code, group.findings.length]), [["P0", 1], ["P2", 2]]);
    assert.equal(running(run({ status: "reviewing" })), true);
    assert.equal(running(null), false);
  });

  it("keeps a finding the code explains out of the groups, as the server keeps it out of the counts", () => {
    const findings = [{ id: "a", priority: "P1" }, { id: "b", priority: "P1", suppression: "The brand's own header" }, { id: "c", priority: "P2", suppression: "" }] as never[];
    assert.deepEqual(bySeverity(findings).map((group) => [group.code, group.findings.length]), [["P1", 1], ["P2", 1]]);
    assert.deepEqual(findings.filter(explained).map((finding: { id: string }) => finding.id), ["b"]);
  });
});
