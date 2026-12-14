import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { claudeEffortPin, exceptionCount, hostOverrides, keptOverrides } from "./hostOverrides.ts";

describe("host overrides", () => {
  it("lists every stored override, including Claude's legacy effort pin", () => {
    const host = { model_override: "m", claude_reasoning_effort_override: "high", grok_client_version_override: "1.0.1", kimi_model_override: "" };
    assert.deepEqual(hostOverrides(host).map((o) => `${o.engine}:${o.kind}`), ["codex:model", "claude:effort", "grok:version"]);
    assert.equal(claudeEffortPin(host), "high");
  });

  it("counts the document pin and every value it lists, nothing else", () => {
    assert.equal(exceptionCount({}), 0);
    assert.equal(exceptionCount({ model_override: "m", agents_document_id_override: 4 }), 2);
    assert.equal(exceptionCount({ claude_reasoning_effort_override: "high" }), 1);
  });

  it("separates the overrides of engines without a panel", () => {
    const host = { model_override: "m", grok_model_override: "g" };
    assert.deepEqual(keptOverrides(host, ["codex"]).map((o) => o.engine), ["grok"]);
    assert.deepEqual(keptOverrides(host, ["codex", "grok"]), []);
  });
});
