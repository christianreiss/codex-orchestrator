import assert from "node:assert/strict";
import { test } from "node:test";
import type { BrowserState, BrowserTask } from "../../api/browser.ts";
import { browserReason, browserVerdict, installSteps, needsInstall, siteOf, taskOwner, taskState } from "./browser-words.ts";

const state = (over: Partial<BrowserState> = {}): BrowserState => ({ enabled: true, source: "local", remote_url: null, remote_token_set: false, remote_ca_set: false, reachable: true, reason: null, running: 0, ...over });
const task = (over: Partial<BrowserTask> = {}): BrowserTask => ({ id: "t", name: "Invoices", host_id: 1, host: "web01.example.org", agent: "Anna", status: "open", running: false, run_count: 1, last_run_status: "ok", created_at: "", updated_at: "", closed_at: null, tabs: [{ tab_id: 1, title: "Shop", url: "https://shop.example/cart" }], ...over });

test("a browser that is not installed is a step to take, a broken one is a fault", () => {
  assert.equal(needsInstall(state({ reachable: false, reason: "not_installed" })), true);
  assert.equal(needsInstall(state({ reachable: false, reason: "not_installed", source: "remote" })), false);
  assert.deepEqual(browserVerdict(state({ reachable: false, reason: "not_installed" }), undefined).lead, { text: "Not installed yet", tone: "muted" });
  assert.deepEqual(browserVerdict(state({ reachable: false, reason: "token" }), undefined).lead, { text: "It refused the token", tone: "danger" });
  // Off and out of reach bothers nobody.
  assert.equal(browserVerdict(state({ enabled: false, reachable: false, reason: "unreachable" }), undefined).lead.tone, "muted");
});

test("the steps show only what the server observed", () => {
  const states = (s: Parameters<typeof installSteps>[0]) => installSteps(s).map((step) => step.state);
  assert.deepEqual(states({ reachable: false, reason: "not_installed", enabled: false }), ["active", "pending", "pending"]);
  assert.deepEqual(states({ reachable: false, reason: "not_running", enabled: false }), ["done", "active", "pending"]);
  assert.deepEqual(states({ reachable: true, reason: null, enabled: false }), ["done", "done", "active"]);
  assert.deepEqual(states({ reachable: true, reason: null, enabled: true }), ["done", "done", "done"]);
});

test("the verdict counts who works and says ready when nobody does", () => {
  assert.deepEqual(browserVerdict(state(), []), { lead: { text: "Ready", tone: "ok" }, parts: [] });
  assert.deepEqual(browserVerdict(state(), [task({ running: true }), task()]), { lead: { text: "1 agent working in it", tone: "ok" }, parts: [{ text: "2 open tasks", tone: "muted" }] });
  assert.equal(browserVerdict(state({ enabled: false }), []).lead.text, "Off for agents");
});

test("rows say state, owner and site in words", () => {
  assert.deepEqual(taskState(task({ running: true })), { dot: "working", words: "Working" });
  assert.deepEqual(taskState(task({ tabs: [] })), { dot: "off", words: "No open tab" });
  assert.deepEqual(taskState(task({ status: "closed" })), { dot: "off", words: "Closed" });
  assert.equal(taskOwner(task()), "Anna on web01");
  assert.equal(taskOwner(task({ agent: null, host: null })), "Unknown agent");
  assert.equal(siteOf("https://shop.example/cart"), "shop.example");
  assert.equal(siteOf("about:blank"), null);
  assert.equal(browserReason("something new"), "It does not answer");
});
