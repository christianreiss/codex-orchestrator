import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { describe, it } from "node:test";

registerHooks({ resolve(specifier, context, nextResolve) { return nextResolve(/^\.\.?\//.test(specifier) && !/\.[a-z]+$/.test(specifier) ? `${specifier}.ts` : specifier, context); } });
const modulePath: string = "./advisor-words.ts";
const textModule: string = "../../verdict/verdict.ts";
const { advisorVerdict, answerWords, kindWords, sessionState, unansweredWords } = (await import(modulePath)) as typeof import("./advisor-words");
const { verdictText } = (await import(textModule)) as typeof import("../../verdict/verdict");

const health = (over: Record<string, unknown> = {}, daemon: Record<string, unknown> = {}) => ({
  host: null, daemon: { enabled: true, connected: true, version: "1.1.20", engines: [], effort_version: 1, connected_at: null, error: null, max_parallel: 8, idle_minutes: 60, busy: 1, open: 3, ...daemon },
  availability: { enabled: true, reason: "ok", default: null, models: [] }, guidance: { enabled: true, reason: "ok" }, last_24h: { opened: 8, failed: 2, turns: 11 }, ...over,
}) as never;
const down = (reason: string) => ({ availability: { enabled: false, reason, default: null, models: [] } });

describe("advisor verdict", () => {
  it("says that agents can ask, how busy it is and what failed, with a link to the failures", () => {
    const verdict = advisorVerdict(health());
    assert.equal(verdictText(verdict), "Agents can ask · 1 session answering · 2 of 8 sessions failed in 24 hours");
    assert.equal(verdict.lead.tone, "ok");
    assert.equal(verdict.parts.at(-1)?.href, "/advisor?status=failed");
    assert.deepEqual(verdict.parts.map((part) => part.tone), ["muted", "muted"]);
    assert.equal(verdictText(advisorVerdict(health({ last_24h: { opened: 1, failed: 0, turns: 1 } }, { busy: 0 }))), "Agents can ask · 1 session in 24 hours");
    // Only a full advisor turns the next question away: then the limit is worth its words.
    assert.match(verdictText(advisorVerdict(health({}, { busy: 8 }))), / · 8 sessions answering, no room for more · /);
  });
  it("raises a fault, but not a choice", () => {
    assert.deepEqual(advisorVerdict(health(down("advisor_daemon_offline"))).lead, { text: "The advisor has been offline for more than 6 hours", tone: "warning" });
    assert.deepEqual(advisorVerdict(health(down("agent_messaging_disabled"))).lead, { text: "Messaging is off", tone: "muted" });
    // Within the grace period the server still calls it available.
    assert.deepEqual(advisorVerdict(health({}, { connected: false })).lead, { text: "Not connected right now", tone: "warning" });
  });
  it("keeps an unknown reason readable instead of hiding it", () => {
    assert.equal(advisorVerdict(health(down("something_new"))).lead.text, "something_new");
  });
});

describe("advisor sessions", () => {
  it("says why a question got no answer, and leaves an unknown code to the technical details", () => {
    assert.equal(unansweredWords("timeout"), "No answer in time.");
    assert.equal(unansweredWords("native_exit"), "The advisor's CLI stopped with an error.");
    assert.equal(unansweredWords("something_new"), null);
    assert.equal(unansweredWords(undefined), null);
  });
  it("says what an advisor is doing", () => {
    assert.equal(sessionState({ status: "open", busy: true, close_reason: null }).words, "Answering");
    assert.deepEqual(sessionState({ status: "open", busy: false, close_reason: null }), { dot: "on", words: "Open", note: "can be asked again" });
  });
  it("gives a reason only when a session did not simply finish", () => {
    for (const usual of ["done", "idle"]) assert.deepEqual(sessionState({ status: "closed", busy: false, close_reason: usual }), { dot: null, words: "Closed", note: null });
    assert.equal(sessionState({ status: "closed", busy: false, close_reason: "stopped" }).note, "stopped by an operator");
    assert.deepEqual(sessionState({ status: "failed", busy: false, close_reason: "offer_expired" }), { dot: "failed", words: "Failed", note: "did not start in time" });
    assert.equal(sessionState({ status: "failed", busy: false, close_reason: "new_code" }).note, "new_code");
  });
  it("puts kinds and answers in plain words and keeps unknown ones", () => {
    assert.equal(kindWords("verify"), "Check a change");
    assert.equal(kindWords("later"), "later");
    assert.equal(answerWords("needs_info"), "Needs to know more");
    assert.equal(answerWords(null), null);
  });
});
