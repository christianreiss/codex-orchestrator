import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { QuotaStop } from "../../api/quota-stops";

const mod: string = "./quota-stops.ts";
const { quotaStopFolder, quotaStopLastError, quotaStopLimit, quotaStopWindowText, quotaStopResumePlan } = (await import(mod)) as typeof import("./quota-stops");

const stop = (patch: Partial<QuotaStop> = {}): QuotaStop => ({
  id: "s1", state: "open", version: 1, engine: "claude", host: { id: 1, fqdn: "h.example" }, agent: { address: "agent:x", launch_name: null },
  session_id: "a", native_session_id: "n", username: "root", cwd: "/srv", account: { id: 1, label: "alpha" }, window: "short", reset_at: null,
  proof: "quota_limit", stopped_at: "2026-11-28T10:00:00Z", watchdog_id: null, schedule_id: null, resume_mode: null, resolved_at: null,
  resolved_by: null, last_error: null, resume: { mode: "continue", reason: null, command: "clx resume n" }, ...patch,
});

describe("quota stops in words", () => {
  it("says why the last resume ended, in words where the code reads poorly", () => {
    assert.equal(quotaStopLastError(stop()), "");
    assert.equal(quotaStopLastError(stop({ last_error: "quota_policy_disabled" })), "The last resume ended: quota policy disabled.");
    assert.match(quotaStopLastError(stop({ last_error: "quota_continue_superseded" })), /a new turn started first/);
  });
  it("names the window, the account and the proof", () => {
    assert.equal(quotaStopLimit(stop()), "the 5-hour limit of alpha");
    assert.equal(quotaStopLimit(stop({ window: "long", account: null })), "the weekly limit");
    assert.equal(quotaStopWindowText(stop()), "5-hour limit: the provider refused a turn");
    assert.equal(quotaStopWindowText(stop({ window: "long", proof: "reading" })), "weekly limit: the reading was at 100%");
  });
  it("names the folder it worked in, and nothing where none is known", () => {
    assert.equal(quotaStopFolder(stop({ cwd: "/home/ada/projects/shop/" })), "shop");
    assert.equal(quotaStopFolder(stop({ cwd: "/" })), "");
    assert.equal(quotaStopFolder(stop({ cwd: null })), "");
  });
  it("tells a remote resume from a command to run by hand", () => {
    assert.equal(quotaStopResumePlan(stop()).remote, true);
    assert.equal(quotaStopResumePlan(stop({ resume: { mode: "resume", reason: null, command: "clx resume n" } })).remote, true);
    const manual = quotaStopResumePlan(stop({ resume: { mode: "manual", reason: "host_not_persistent", command: "clx resume n" } }));
    assert.equal(manual.remote, false);
    assert.match(manual.text, /resident daemon/);
  });
});
