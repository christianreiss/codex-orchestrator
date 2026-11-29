import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { QuotaStop } from "../../api/quota-stops";

const mod: string = "./quota-stops.ts";
const { quotaStopStateText, quotaStopWindowText, quotaStopResumePlan } = (await import(mod)) as typeof import("./quota-stops");

const stop = (patch: Partial<QuotaStop> = {}): QuotaStop => ({
  id: "s1", state: "open", version: 1, engine: "claude", host: { id: 1, fqdn: "h.example" }, agent: { address: "agent:x", launch_name: null },
  session_id: "a", native_session_id: "n", username: "root", cwd: "/srv", account: { id: 1, label: "alpha" }, window: "short", reset_at: null,
  proof: "quota_limit", stopped_at: "2026-11-28T10:00:00Z", watchdog_id: null, schedule_id: null, resume_mode: null, resolved_at: null,
  resolved_by: null, last_error: null, resume: { mode: "continue", reason: null, command: "clx resume n" }, ...patch,
});

describe("quota stops in words", () => {
  it("names every state, and a failed resume's reason", () => {
    assert.equal(quotaStopStateText(stop()), "Stopped");
    assert.match(quotaStopStateText(stop({ last_error: "quota_policy_disabled" })), /quota policy disabled/);
    assert.match(quotaStopStateText(stop({ last_error: "quota_continue_superseded" })), /a new turn started first/);
    assert.match(quotaStopStateText(stop({ state: "recovering", resume_mode: "resume" })), /Resuming/);
    assert.equal(quotaStopStateText(stop({ state: "dismissed" })), "Marked handled");
    assert.equal(quotaStopStateText(stop({ state: "superseded" })), "Went on without a resume");
  });
  it("names the window and the proof", () => {
    assert.equal(quotaStopWindowText(stop()), "5-hour limit, refused by the provider");
    assert.equal(quotaStopWindowText(stop({ window: "long", proof: "reading" })), "Weekly limit, reading at 100%");
  });
  it("tells a remote resume from a command to run by hand", () => {
    assert.equal(quotaStopResumePlan(stop()).remote, true);
    assert.equal(quotaStopResumePlan(stop({ resume: { mode: "resume", reason: null, command: "clx resume n" } })).remote, true);
    const manual = quotaStopResumePlan(stop({ resume: { mode: "manual", reason: "host_not_persistent", command: "clx resume n" } }));
    assert.equal(manual.remote, false);
    assert.match(manual.text, /resident daemon/);
  });
});
