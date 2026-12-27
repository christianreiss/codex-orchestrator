import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { notSaved, rowReport } from "./row-report.ts";

const save = (over: Partial<Parameters<typeof rowReport<boolean>>[0]> = {}) => {
  const sent: boolean[] = [];
  return { sent, isPending: false, isSuccess: false, error: null, variables: undefined, mutate: (value: boolean) => void sent.push(value), ...over };
};
const load = (error: Error | null = null) => {
  const asked: true[] = [];
  return { asked, isError: error !== null, error, refetch: () => void asked.push(true) };
};

describe("rowReport", () => {
  it("passes a save through while nothing is wrong", () => {
    assert.deepEqual(rowReport(save({ isPending: true }), load()), { pending: true, saved: false, error: null });
    assert.deepEqual(rowReport(save({ isSuccess: true })), { pending: false, saved: true, error: null });
  });

  it("names a failed change and sends the same one again, also when it was off", () => {
    const failed = save({ error: new Error("Store unavailable"), variables: false });
    const report = rowReport(failed, load());
    assert.equal(report.error, "Not saved: Store unavailable");
    assert.equal(report.retryLabel, undefined);
    report.onRetry?.();
    assert.deepEqual(failed.sent, [false]);
  });

  it("leaves the failure to the question while that is open", () => {
    const report = rowReport(save({ error: new Error("Store unavailable"), variables: true }), null, true);
    assert.equal(report.error, null);
    assert.equal(report.onRetry, undefined);
  });

  it("says first that the setting could not be loaded, and loads it again", () => {
    const query = load(new Error("503"));
    const report = rowReport(save({ error: new Error("Store unavailable"), variables: true }), query);
    assert.equal(report.error, "Could not load this setting: 503");
    assert.equal(report.retryLabel, "Retry loading");
    report.onRetry?.();
    assert.equal(query.asked.length, 1);
  });

  it("has words for a failure without a reason", () => {
    assert.equal(notSaved("?"), "Not saved: the server returned no reason");
  });
});
