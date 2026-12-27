import assert from "node:assert/strict";
import { describe, it } from "node:test";

const mod: string = "./engine-anchors.ts";
const { tabEngineForHash, movedAnchorTarget } = (await import(mod)) as typeof import("./engine-anchors");

describe("tabEngineForHash", () => {
  it("selects the engine that owns the row or group", () => {
    for (const engine of ["codex", "claude", "grok", "kimi"] as const) {
      for (const part of ["defaults", "model-policy", "version", "advanced", "native-settings", "danger"]) assert.equal(tabEngineForHash(`#${engine}-${part}`), engine, `${engine}-${part}`);
    }
    assert.equal(tabEngineForHash("grok-defaults"), "grok");
    for (const id of ["claude-client", "claude-auto-compact", "claude-account-dialog", "claude-hooks"]) assert.equal(tabEngineForHash(`#${id}`), "claude", id);
    for (const id of ["codex-profile-settings", "codex-async-compaction", "cdx-silent"]) assert.equal(tabEngineForHash(`#${id}`), "codex", id);
  });
  it("keeps the current tab for page-level and unknown anchors", () => {
    for (const hash of ["#engine-state", "#defaults", "#quota-enforcement", "#cxx-rollout", "#nope", ""]) assert.equal(tabEngineForHash(hash), null, hash);
  });
});

describe("movedAnchorTarget", () => {
  it("points moved sections at their new page", () => {
    assert.equal(movedAnchorTarget("#quota-enforcement"), "/limits#quota-enforcement");
    assert.equal(movedAnchorTarget("cxx-rollout"), "/settings#cxx-rollout");
    assert.equal(movedAnchorTarget("#chatty"), "/settings#chatty");
  });
  it("ignores anchors that still live on /engines", () => {
    for (const hash of ["#engine-state", "#codex-defaults", "#codex-danger", ""]) assert.equal(movedAnchorTarget(hash), null, hash);
  });
});
