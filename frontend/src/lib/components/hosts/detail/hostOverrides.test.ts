import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { hostOverrides, keptOverrides, ownOverrides } from "./hostOverrides.ts";

describe("host overrides", () => {
  it("lists every stored override, including Claude's legacy effort pin", () => {
    const host = { model_override: "m", claude_reasoning_effort_override: "high", grok_client_version_override: "1.0.1", kimi_model_override: "" };
    assert.deepEqual(hostOverrides(host).map((o) => `${o.engine}:${o.kind}`), ["codex:model", "claude:effort", "grok:version"]);
  });

  it("gives one engine its own values, and an empty choice for what follows the fleet", () => {
    const host = { model_override: "m", claude_reasoning_effort_override: "high", grok_client_version_override: "1.0.1" };
    assert.deepEqual(ownOverrides(host, "claude"), { version: "", model: "", effort: "high" });
    assert.deepEqual(ownOverrides(host, "grok"), { version: "1.0.1", model: "", effort: "" });
    assert.deepEqual(ownOverrides(host, "kimi"), { version: "", model: "", effort: "" });
  });

  it("keeps the values of engines the host does not run", () => {
    const host = { model_override: "m", grok_model_override: "g" };
    assert.deepEqual(keptOverrides(host, ["codex"]).map((o) => o.engine), ["grok"]);
    assert.deepEqual(keptOverrides(host, ["codex", "grok"]), []);
  });
});
